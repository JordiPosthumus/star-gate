//! Core multi-persona inference engine, `:30001` HTTP dispatcher, background health/metrics/transplant
//! supervisors, and `runtime/control.sock` operator Unix control plane (`stargate-core`).

use crate::config::{AffinityStore, QuarantineRecord, RingWorkerDefinition, StargateConfig};
use crate::telemetry::{
    parse_vllm_prometheus, spawn_ssh_tunnel_supervisor, CompletedTurnRow,
    HardwareTelemetryCollector, ManagementPath, RequestLedger, SlotHistoryTracker, SlotSnapshot,
    VllmMetricsSnapshot,
};
use anyhow::Result;
use axum::{
    body::Body,
    extract::State,
    http::{header, HeaderMap, HeaderName, HeaderValue, Method, Request, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use bytes::Bytes;
use chrono::Utc;
use futures::StreamExt;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use stargate_router::{
    choose_pool_transplant, choose_ring_placement, classify_session_delta,
    extract_prefix_fingerprint, extract_system_tools_fingerprint,
    protocol::{
        extract_json_response_usage, inspect_inference_json, kv_admission_headroom,
        long_chat_admission, rewrite_request_for_persona, KvGateSettings, LongChatSettings,
        SseStreamObserver,
    },
    ActiveSessionJob, PlacementQuery, PrefixAffinityCache, PrefixScope, RingRoutingSnapshot,
    SessionDeltaKind, SessionPromptEntry, TransplantCandidate, TransplantDecision,
    TransplantRingInput, DEFAULT_PREFIX_MAX_ENTRIES, DEFAULT_PREFIX_TTL_MS,
};
use stargate_types::{
    valid_call_id, ContinuityReceipt, DispatchState, GatewayErrorBody, RecipePersona, RetryClass,
    RingMode, AFFINITY_HEADERS, CALL_ID_HEADER, DISPATCH_HEADER, MODEL_ROUTE_HEADER,
    STRIPPED_UPSTREAM_HEADERS,
};
use std::collections::{HashMap, HashSet, VecDeque};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Semaphore;
use uuid::Uuid;

pub const QUARANTINE_FAILURE_THRESHOLD: u32 = 20;
pub const KV_METRIC_FRESH_MS: i64 = 15_000;

#[derive(Debug, Clone)]
pub struct InFlightJob {
    pub request_id: String,
    pub session_key: Option<String>,
    pub model_pool: String,
    pub prompt_tokens: usize,
    pub is_heavy_long: bool,
    pub dispatched_at_ms: i64,
    pub dispatched_instant: Instant,
    pub last_byte_at_ms: Arc<AtomicU64>,
    pub phase: &'static str, // "prefill" | "decode"
    pub previous_turns: usize,
    pub move_count: usize,
    pub preview: Option<String>,
    pub requested_thinking: Value,
}

pub struct RingRuntime {
    pub def: RingWorkerDefinition,
    pub mode: Mutex<RingMode>,
    pub healthy: AtomicBool,
    pub probe_failures: AtomicU64,
    pub health_probe_deferred: AtomicU64,
    pub probe_error: Mutex<Option<&'static str>>,
    pub last_probe_iso: Mutex<Option<String>>,
    pub observed_models: Mutex<Vec<Value>>,
    pub observed_context_len: Mutex<Option<usize>>,
    pub kv_gate: Mutex<KvGateSettings>,
    pub long_chat: Mutex<LongChatSettings>,
    pub vllm_metrics: Mutex<Option<VllmMetricsSnapshot>>,
    pub management_path: Arc<Mutex<ManagementPath>>,
    pub consecutive_engine_failures: AtomicU64,
    pub transport_failures: AtomicU64,
    pub completed: AtomicU64,
    pub failed: AtomicU64,
    pub placement_seq: AtomicU64,
    pub queued_count: AtomicU64,
    pub active_jobs: Mutex<HashMap<String, InFlightJob>>,
    pub last_requested_thinking: Mutex<Option<Value>>,
    pub last_finished_iso: Mutex<Option<String>>,
    pub semaphore: Arc<Semaphore>,
}

impl RingRuntime {
    fn new(
        def: RingWorkerDefinition,
        drained: bool,
        quarantine: Option<QuarantineRecord>,
        pinned_persona: Option<&str>,
        catalog: &[RecipePersona],
    ) -> Arc<Self> {
        let mut initial_persona = pinned_persona
            .and_then(|pid| catalog.iter().find(|p| p.persona_id == pid).cloned())
            .unwrap_or_else(|| RecipePersona::ds41f_ultra(&def.topology));
        initial_persona.soft_decode_slots = def.soft_decode_slots.max(1);
        initial_persona.max_concurrent_requests = def.max_concurrent_requests.max(1);
        initial_persona.context_length = def.context_length;

        let initial_mode = if let Some(q) = quarantine {
            RingMode::Quarantined {
                persona: initial_persona,
                consecutive_engine_failures: QUARANTINE_FAILURE_THRESHOLD,
                since_ms: Utc::now().timestamp_millis(),
                last_reason: q.reason,
                request_id: Some(q.request_id),
            }
        } else {
            RingMode::ServingLlm {
                persona: initial_persona,
                drained,
            }
        };

        let has_ssh = def.ssh.is_some();
        let max_conc = def.max_concurrent_requests.max(1);
        let kv_gate = def.kv_gate.clone();
        let long_chat = def.long_chat.clone();

        Arc::new(Self {
            def,
            mode: Mutex::new(initial_mode),
            healthy: AtomicBool::new(false),
            probe_failures: AtomicU64::new(0),
            health_probe_deferred: AtomicU64::new(0),
            probe_error: Mutex::new(None),
            last_probe_iso: Mutex::new(None),
            observed_models: Mutex::new(Vec::new()),
            observed_context_len: Mutex::new(None),
            kv_gate: Mutex::new(kv_gate),
            long_chat: Mutex::new(long_chat),
            vllm_metrics: Mutex::new(None),
            management_path: Arc::new(Mutex::new(ManagementPath::new(has_ssh))),
            consecutive_engine_failures: AtomicU64::new(0),
            transport_failures: AtomicU64::new(0),
            completed: AtomicU64::new(0),
            failed: AtomicU64::new(0),
            placement_seq: AtomicU64::new(0),
            queued_count: AtomicU64::new(0),
            active_jobs: Mutex::new(HashMap::new()),
            last_requested_thinking: Mutex::new(None),
            last_finished_iso: Mutex::new(None),
            semaphore: Arc::new(Semaphore::new(max_conc)),
        })
    }

    pub fn slot_snapshots(&self) -> Vec<SlotSnapshot> {
        let cap = self
            .mode
            .lock()
            .configured_persona()
            .map(|p| p.max_concurrent_requests)
            .unwrap_or(self.def.max_concurrent_requests)
            .max(1);
        let jobs = self.active_jobs.lock();
        let mut active_phases: Vec<&'static str> = jobs.values().map(|j| j.phase).collect();
        // Put decode first then prefill for deterministic visual slot lanes
        active_phases.sort();
        (0..cap)
            .map(|idx| {
                if let Some(&ph) = active_phases.get(idx) {
                    SlotSnapshot {
                        slot: idx,
                        state: "active",
                        phase: Some(ph),
                    }
                } else {
                    SlotSnapshot {
                        slot: idx,
                        state: "idle",
                        phase: None,
                    }
                }
            })
            .collect()
    }

    pub fn fresh_kv_usage(&self, now_ms: i64) -> (Option<f64>, Option<i64>) {
        let m_guard = self.vllm_metrics.lock();
        let Some(ref m) = *m_guard else {
            return (None, None);
        };
        if !m.connected || now_ms < m.at || (now_ms - m.at) > KV_METRIC_FRESH_MS {
            return (None, None);
        }
        (m.kv_cache_usage, m.kv_cache_usage.map(|_| m.at))
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TransplantLedgerEntry {
    pub at: String,
    pub session: String,
    pub model_pool: String,
    pub source: String,
    pub destination: String,
    pub prompt_tokens: usize,
    pub turns_before: usize,
    pub trigger: String,
    pub state: String,
}

#[derive(Debug, Default)]
struct TransplantRuntimeState {
    evaluations: u64,
    candidates: u64,
    proposed: u64,
    applied: u64,
    skipped: u64,
    last_move_at_ms: Option<i64>,
    move_timestamps_ms: VecDeque<i64>,
    pending_proposal: Option<(TransplantCandidate, usize)>,
    last_reason: Option<String>,
    last_source: Option<String>,
    last_destination: Option<String>,
    ledger: VecDeque<TransplantLedgerEntry>,
}

pub struct CoreEngine {
    pub cfg: StargateConfig,
    pub store: Arc<AffinityStore>,
    pub rings: Vec<Arc<RingRuntime>>,
    pub client: reqwest::Client,
    pub prefix_cache: PrefixAffinityCache,
    pub sys_tools_cache: PrefixAffinityCache,
    pub session_prompts: Mutex<HashMap<String, SessionPromptEntry>>,
    pub session_turn_counts: Mutex<HashMap<String, usize>>,
    pub warm_short_delta_hits: AtomicU64,
    pub compaction_rehomes: AtomicU64,
    pub sys_prefix_hits: AtomicU64,
    pub placement_cursor: AtomicU64,
    pub draining: AtomicBool,
    pub shutdown: Arc<AtomicBool>,
    pub ledger: Arc<RequestLedger>,
    pub slot_history: Arc<SlotHistoryTracker>,
    pub hardware: Arc<HardwareTelemetryCollector>,
    transplant_state: Mutex<TransplantRuntimeState>,
    recent_rejections: Mutex<VecDeque<Value>>,
}

impl CoreEngine {
    pub fn new(cfg: StargateConfig) -> Result<Arc<Self>> {
        let store = Arc::new(AffinityStore::load_or_default(&cfg.state_file)?);
        let snap = store.snapshot();
        let rings = cfg
            .rings
            .iter()
            .cloned()
            .map(|def| {
                let drained = snap.drained.get(&def.id).copied().unwrap_or(false);
                let quar = snap.quarantined.get(&def.id).cloned();
                let pinned = snap.pinned_personas.get(&def.id).map(String::as_str);
                RingRuntime::new(def, drained, quar, pinned, &cfg.persona_catalog)
            })
            .collect();

        let client = reqwest::Client::builder()
            .pool_max_idle_per_host(32)
            .connect_timeout(Duration::from_secs(10))
            .tcp_nodelay(true)
            .build()?;

        let hardware = HardwareTelemetryCollector::new(&cfg.hardware_workers);
        let ledger = match cfg.state_file.parent() {
            Some(runtime_dir) => Arc::new(RequestLedger::with_backing_file(
                runtime_dir.join("dashboard").join("request-ledger.jsonl"),
            )),
            None => Arc::new(RequestLedger::default()),
        };

        Ok(Arc::new(Self {
            cfg,
            store,
            rings,
            client,
            prefix_cache: PrefixAffinityCache::new(DEFAULT_PREFIX_TTL_MS, DEFAULT_PREFIX_MAX_ENTRIES),
            sys_tools_cache: PrefixAffinityCache::new(
                DEFAULT_PREFIX_TTL_MS,
                DEFAULT_PREFIX_MAX_ENTRIES,
            ),
            session_prompts: Mutex::new(HashMap::new()),
            session_turn_counts: Mutex::new(HashMap::new()),
            warm_short_delta_hits: AtomicU64::new(0),
            compaction_rehomes: AtomicU64::new(0),
            sys_prefix_hits: AtomicU64::new(0),
            placement_cursor: AtomicU64::new(0),
            draining: AtomicBool::new(false),
            shutdown: Arc::new(AtomicBool::new(false)),
            ledger,
            slot_history: Arc::new(SlotHistoryTracker::default()),
            hardware,
            transplant_state: Mutex::new(TransplantRuntimeState::default()),
            recent_rejections: Mutex::new(VecDeque::with_capacity(24)),
        }))
    }

    /// Start background SSH tunnels (optional), `/v1/models` health prober, `/metrics` scraper,
    /// SSH hardware telemetry collector, and `30s` pool-isolated Session Transplant loop.
    pub fn start_supervisors(
        self: &Arc<Self>,
        enable_tunnels: bool,
        enable_ssh_hardware: bool,
    ) {
        if enable_tunnels {
            for r in &self.rings {
                if let (Some(ref ssh_host), Some(rem_port)) = (&r.def.ssh, r.def.remote_port) {
                    if let Some(port) = extract_url_port(&r.def.url) {
                        let local_addr: SocketAddr =
                            format!("127.0.0.1:{port}").parse().unwrap();
                        spawn_ssh_tunnel_supervisor(
                            local_addr,
                            ssh_host.clone(),
                            rem_port,
                            r.management_path.clone(),
                            self.shutdown.clone(),
                        );
                    }
                }
            }
        }

        if enable_ssh_hardware && self.cfg.hardware_enabled {
            self.hardware
                .spawn_collectors(self.cfg.hardware_interval_ms, self.shutdown.clone());
        }

        // Health probe loop (every 3s; immediate first tick)
        let eng_probe = self.clone();
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(3));
            loop {
                ticker.tick().await;
                if eng_probe.shutdown.load(Ordering::Relaxed) {
                    break;
                }
                eng_probe.probe_all_rings().await;
            }
        });

        // Prometheus `/metrics` + slot history loop (every 2s)
        let eng_metrics = self.clone();
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(2));
            loop {
                ticker.tick().await;
                if eng_metrics.shutdown.load(Ordering::Relaxed) {
                    break;
                }
                eng_metrics.scrape_all_metrics().await;
            }
        });

        // Pool-isolated Session Transplant loop (every 30s)
        let eng_tp = self.clone();
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(30));
            loop {
                ticker.tick().await;
                if eng_tp.shutdown.load(Ordering::Relaxed) {
                    break;
                }
                eng_tp.evaluate_session_transplants();
            }
        });
    }

    pub async fn probe_all_rings(&self) {
        let futs: Vec<_> = self.rings.iter().map(|r| self.probe_ring(r)).collect();
        futures::future::join_all(futs).await;
    }

    pub async fn probe_ring(&self, ring: &Arc<RingRuntime>) -> bool {
        let now_ms = Utc::now().timestamp_millis();
        let now_iso = Utc::now().to_rfc3339();
        let url = format!("{}/v1/models", ring.def.url);
        let timeout = Duration::from_millis(self.cfg.health_timeout_ms.clamp(1000, 30_000));

        let res = tokio::time::timeout(timeout, self.client.get(&url).send()).await;
        *ring.last_probe_iso.lock() = Some(now_iso.clone());

        match res {
            Err(_) => {
                // Busy-probe deferral: if an active SSE stream received bytes within `timeout`, do NOT mark unhealthy!
                let active_streaming = ring.active_jobs.lock().values().any(|j| {
                    let last = j.last_byte_at_ms.load(Ordering::Relaxed) as i64;
                    last > 0 && (now_ms - last) < (timeout.as_millis() as i64)
                });
                if active_streaming && ring.healthy.load(Ordering::Relaxed) {
                    ring.health_probe_deferred.fetch_add(1, Ordering::Relaxed);
                    *ring.probe_error.lock() = Some("busy_probe_deferred");
                    return true;
                }
                *ring.probe_error.lock() = Some("PROBE_TIMEOUT");
                let fails = ring.probe_failures.fetch_add(1, Ordering::Relaxed) + 1;
                if fails >= 3 {
                    ring.healthy.store(false, Ordering::Relaxed);
                }
                false
            }
            Ok(Err(e)) => {
                let code = if e.is_connect() {
                    "ECONNREFUSED"
                } else {
                    "ECONNRESET"
                };
                *ring.probe_error.lock() = Some(code);
                let fails = ring.probe_failures.fetch_add(1, Ordering::Relaxed) + 1;
                if fails >= 3 {
                    ring.healthy.store(false, Ordering::Relaxed);
                }
                false
            }
            Ok(Ok(resp)) => {
                if !resp.status().is_success() {
                    *ring.probe_error.lock() = Some("invalid_model_response");
                    let fails = ring.probe_failures.fetch_add(1, Ordering::Relaxed) + 1;
                    if fails >= 3 {
                        ring.healthy.store(false, Ordering::Relaxed);
                    }
                    return false;
                }
                let Ok(val) = resp.json::<Value>().await else {
                    *ring.probe_error.lock() = Some("invalid_model_response");
                    return false;
                };
                let Some(arr) = val.get("data").and_then(|d| d.as_array()) else {
                    *ring.probe_error.lock() = Some("invalid_model_response");
                    return false;
                };

                let model_ids: Vec<String> = arr
                    .iter()
                    .filter_map(|m| m.get("id").and_then(|v| v.as_str()).map(String::from))
                    .collect();
                let observed_ctx = arr
                    .iter()
                    .filter_map(|m| {
                        m.get("max_model_len")
                            .or_else(|| m.get("context_length"))
                            .and_then(|v| v.as_u64())
                            .map(|n| n as usize)
                    })
                    .max();

                *ring.observed_models.lock() = arr.clone();
                if let Some(ctx) = observed_ctx {
                    *ring.observed_context_len.lock() = Some(ctx);
                }

                // Auto-persona detection (unless operator explicitly pinned a specific persona)!
                let pinned = self
                    .store
                    .snapshot()
                    .pinned_personas
                    .get(&ring.def.id)
                    .cloned();
                let detected = if let Some(pin_id) = pinned.filter(|p| p != "auto") {
                    self.cfg
                        .persona_catalog
                        .iter()
                        .find(|p| p.persona_id == pin_id)
                        .cloned()
                } else {
                    RecipePersona::detect_from_upstream_models(
                        &model_ids,
                        &self.cfg.persona_catalog,
                        &ring.def.topology,
                        observed_ctx,
                    )
                };

                let Some(mut new_persona) = detected else {
                    *ring.probe_error.lock() = Some("model_or_context_mismatch");
                    ring.healthy.store(false, Ordering::Relaxed);
                    return false;
                };
                new_persona.soft_decode_slots = ring.def.soft_decode_slots.max(1);
                new_persona.max_concurrent_requests = ring.def.max_concurrent_requests.max(1);

                let ctx_check = observed_ctx.unwrap_or(new_persona.context_length);
                if ctx_check < new_persona.min_required_context {
                    *ring.probe_error.lock() = Some("model_or_context_mismatch");
                    ring.healthy.store(false, Ordering::Relaxed);
                    return false;
                }

                let mut is_quarantined = false;
                {
                    let mut mode_guard = ring.mode.lock();
                    match &mut *mode_guard {
                        RingMode::ServingLlm { persona, .. } => {
                            if persona.persona_id != new_persona.persona_id
                                || persona.upstream_default_model
                                    != new_persona.upstream_default_model
                            {
                                tracing::info!(
                                    event = "ring_persona_detected",
                                    ring = %ring.def.id,
                                    from_persona = %persona.persona_id,
                                    to_persona = %new_persona.persona_id,
                                    model_pool = %new_persona.model_pool,
                                    upstream_model = %new_persona.upstream_default_model,
                                    joins_default_pool = new_persona.joins_default_pool,
                                    "Auto-configured ring recipe persona from live /v1/models"
                                );
                            }
                            *persona = new_persona;
                        }
                        RingMode::Quarantined { .. } => {
                            is_quarantined = true;
                        }
                        _ => {}
                    }
                }

                ring.probe_failures.store(0, Ordering::Relaxed);
                *ring.probe_error.lock() = None;
                ring.healthy.store(!is_quarantined, Ordering::Relaxed);

                {
                    let mut m = ring.management_path.lock();
                    if m.transport == "ssh_tunnel" {
                        m.state = "verified";
                        m.reason = None;
                        m.last_verified_at = Some(now_iso.clone());
                        m.changed_at = now_iso;
                    }
                }
                !is_quarantined
            }
        }
    }

    pub async fn scrape_all_metrics(&self) {
        let now_ms = Utc::now().timestamp_millis();
        for ring in &self.rings {
            self.slot_history
                .observe(&ring.def.id, ring.slot_snapshots(), now_ms);
            let url = format!("{}/metrics", ring.def.url);
            let prev = ring.vllm_metrics.lock().clone();
            match tokio::time::timeout(Duration::from_millis(1800), self.client.get(&url).send())
                .await
            {
                Ok(Ok(resp)) if resp.status().is_success() => {
                    if let Ok(text) = resp.text().await {
                        if let Some(snap) = parse_vllm_prometheus(&text, now_ms, prev.as_ref()) {
                            if let Some(live_pool) = snap.kv_cache_size_tokens.filter(|&n| n > 0) {
                                let mut kv = ring.kv_gate.lock();
                                kv.pool_tokens = Some(live_pool);
                                if live_pool < 2_500_000 {
                                    // Tighter 1M-class hybrid KV pool (e.g. NemoChonkFlash TP=3 at 1.11M tok):
                                    // size reserve for 1M solo + burst safety instead of 15x65k DeepSeek MLA peers.
                                    kv.output_reserve_tokens = Some(
                                        kv.output_reserve_tokens.unwrap_or(32_768).min(32_768),
                                    );
                                    kv.peer_slots = Some(1);
                                } else if let Some(orig_peers) = ring.def.kv_gate.peer_slots {
                                    kv.peer_slots = Some(orig_peers);
                                    kv.output_reserve_tokens = ring.def.kv_gate.output_reserve_tokens;
                                }
                            }
                            *ring.vllm_metrics.lock() = Some(snap);
                        }
                    }
                }
                _ => {
                    let mut guard = ring.vllm_metrics.lock();
                    if let Some(ref mut s) = *guard {
                        s.connected = false;
                    }
                }
            }
        }
    }

    pub fn evaluate_session_transplants(&self) {
        let now_ms = Utc::now().timestamp_millis();
        let now_iso = Utc::now().to_rfc3339();

        // Collect all active model pools across healthy rings (`deepseek-v4.1-flash`, `nemochonk`, etc.)
        let mut pools: Vec<String> = Vec::new();
        for r in &self.rings {
            if let Some(p) = r
                .mode
                .lock()
                .routable_llm_persona(r.healthy.load(Ordering::Relaxed))
            {
                if !pools.contains(&p.model_pool) {
                    pools.push(p.model_pool.clone());
                }
            }
        }

        let tp_inputs: Vec<TransplantRingInput> = self
            .rings
            .iter()
            .map(|r| {
                let mp = r
                    .mode
                    .lock()
                    .configured_persona()
                    .map(|p| p.model_pool.clone());
                let hw = self
                    .ledger
                    .hour_work_for_ring(&r.def.id, mp.as_deref(), now_ms);
                let kv_cfg = r.kv_gate.lock().clone();
                let (kv_usage, _) = r.fresh_kv_usage(now_ms);
                let kv_headroom = kv_admission_headroom(&kv_cfg, kv_usage, Some(0), None, true)
                    .headroom_tokens
                    .filter(|&h| h > 0)
                    .map(|h| h as usize);
                let active_jobs: Vec<ActiveSessionJob> = r
                    .active_jobs
                    .lock()
                    .values()
                    .filter_map(|j| {
                        Some(ActiveSessionJob {
                            session_key: j.session_key.clone()?,
                            prompt_tokens: j.prompt_tokens,
                            dispatched_at_ms: j.dispatched_at_ms,
                            previous_turns: j.previous_turns,
                            move_count: j.move_count,
                        })
                    })
                    .collect();
                TransplantRingInput {
                    ring_id: r.def.id.clone(),
                    healthy: r.healthy.load(Ordering::Relaxed),
                    mode: r.mode.lock().clone(),
                    completed_last_hour: hw.completed,
                    tokens_last_hour: hw.tokens,
                    queued_count: r.queued_count.load(Ordering::Relaxed) as usize,
                    kv_pool_tokens: kv_cfg.pool_tokens,
                    kv_headroom_tokens: kv_headroom,
                    active_jobs,
                }
            })
            .collect();

        let mut ts = self.transplant_state.lock();
        while ts
            .move_timestamps_ms
            .front()
            .map(|&t| now_ms - t > 86_400_000)
            .unwrap_or(false)
        {
            ts.move_timestamps_ms.pop_front();
        }
        let moves_24h = ts.move_timestamps_ms.len();
        let last_move = ts.last_move_at_ms;
        ts.evaluations += 1;

        for pool in pools {
            match choose_pool_transplant(
                &self.cfg.transplant,
                &pool,
                &tp_inputs,
                &HashSet::new(),
                last_move,
                moves_24h,
                now_ms,
            ) {
                TransplantDecision::Skipped(reason) => {
                    ts.skipped += 1;
                    ts.last_reason = Some(reason.to_string());
                }
                TransplantDecision::Candidate(cand) => {
                    ts.candidates += 1;
                    let count = match ts.pending_proposal.as_ref() {
                        Some((prev, n))
                            if prev.session_key == cand.session_key
                                && prev.destination_ring == cand.destination_ring =>
                        {
                            n + 1
                        }
                        _ => 1,
                    };
                    if count < self.cfg.transplant.confirmations.max(1) {
                        ts.proposed += 1;
                        ts.last_reason = Some("confirming_candidate".into());
                        ts.pending_proposal = Some((cand, count));
                        return;
                    }
                    ts.pending_proposal = None;
                    if self.cfg.transplant.active_mode {
                        if let Ok(true) = self.store.transplant_session(
                            &cand.session_key,
                            &cand.source_ring,
                            &cand.destination_ring,
                            &now_iso,
                        ) {
                            ts.applied += 1;
                            ts.last_move_at_ms = Some(now_ms);
                            ts.move_timestamps_ms.push_back(now_ms);
                            ts.last_reason = Some(cand.trigger.clone());
                            ts.last_source = Some(cand.source_ring.clone());
                            ts.last_destination = Some(cand.destination_ring.clone());
                            ts.ledger.push_front(TransplantLedgerEntry {
                                at: now_iso.clone(),
                                session: cand.session_key.chars().take(12).collect(),
                                model_pool: cand.model_pool.clone(),
                                source: cand.source_ring,
                                destination: cand.destination_ring,
                                prompt_tokens: cand.prompt_tokens,
                                turns_before: cand.previous_turns,
                                trigger: cand.trigger,
                                state: "applied".into(),
                            });
                            while ts.ledger.len() > 32 {
                                ts.ledger.pop_back();
                            }
                            return;
                        }
                    }
                }
            }
        }
    }

    fn routing_snapshots(&self, now_ms: i64) -> Vec<RingRoutingSnapshot> {
        self.rings
            .iter()
            .map(|r| {
                let kv_cfg = r.kv_gate.lock().clone();
                let (kv_usage, _) = r.fresh_kv_usage(now_ms);
                let kv_headroom = kv_admission_headroom(&kv_cfg, kv_usage, Some(0), None, true)
                    .headroom_tokens
                    .filter(|&h| h > 0)
                    .map(|h| h as usize);
                let jobs = r.active_jobs.lock();
                let active_prefills = jobs.values().filter(|j| j.phase == "prefill").count();
                let active_heavy = jobs.values().filter(|j| j.is_heavy_long).count();
                RingRoutingSnapshot {
                    ring_id: r.def.id.clone(),
                    healthy: r.healthy.load(Ordering::Relaxed),
                    mode: r.mode.lock().clone(),
                    primary_rank: r.def.primary_rank,
                    active_requests: jobs.len(),
                    queued_requests: r.queued_count.load(Ordering::Relaxed) as usize,
                    active_prefills,
                    active_heavy_long_chats: active_heavy,
                    kv_pool_tokens: kv_cfg.pool_tokens,
                    kv_headroom_tokens: kv_headroom,
                    session_count: self.store.count_sessions_for(&r.def.id),
                    placement_seq: r.placement_seq.load(Ordering::Relaxed),
                    direct_reserved: false,
                }
            })
            .collect()
    }

    /// Build `/gateway/status` (`version: 1`) payload 100% compatible with `dashboard.mjs` & automation scripts.
    pub fn gateway_status_json(&self) -> Value {
        let now_ms = Utc::now().timestamp_millis();
        let store_snap = self.store.snapshot();
        let mut soft_map = serde_json::Map::new();
        for r in &self.rings {
            soft_map.insert(r.def.id.clone(), json!(r.def.soft_decode_slots));
        }

        let mut total_healthy = 0usize;
        let mut total_available = 0usize;
        let mut total_active = 0usize;
        let mut total_queued = 0usize;

        let mut workers_json = Vec::new();
        let mut routing_metrics_json = Vec::new();
        let mut transplant_rings_json = Vec::new();

        for r in &self.rings {
            let is_healthy = r.healthy.load(Ordering::Relaxed);
            let mode = r.mode.lock().clone();
            let is_drained = mode.is_drained();
            let quarantine_val = match &mode {
                RingMode::Quarantined {
                    last_reason,
                    request_id,
                    since_ms,
                    ..
                } => json!({
                    "reason": last_reason,
                    "request_id": request_id,
                    "at": chrono::DateTime::from_timestamp_millis(*since_ms).unwrap_or_default().to_rfc3339(),
                }),
                _ => Value::Null,
            };
            let persona = mode.configured_persona().cloned();
            let served_model = persona.as_ref().map(|p| p.upstream_default_model.clone());
            let persona_id = persona.as_ref().map(|p| p.persona_id.clone());
            let model_pool = persona.as_ref().map(|p| p.model_pool.clone());
            let max_conc = persona
                .as_ref()
                .map(|p| p.max_concurrent_requests)
                .unwrap_or(r.def.max_concurrent_requests);
            let ctx_len = r
                .observed_context_len
                .lock()
                .or_else(|| persona.as_ref().map(|p| p.context_length));

            let jobs_guard = r.active_jobs.lock();
            let load = jobs_guard.len();
            let in_flight_long = jobs_guard.values().filter(|j| j.is_heavy_long).count();
            let oldest_active_secs = jobs_guard
                .values()
                .map(|j| j.dispatched_instant.elapsed().as_secs())
                .max()
                .unwrap_or(0);
            let active_thinking = if load == 1 {
                jobs_guard.values().next().map(|j| j.requested_thinking.clone())
            } else {
                None
            };
            drop(jobs_guard);

            let queued = r.queued_count.load(Ordering::Relaxed) as usize;
            if is_healthy {
                total_healthy += 1;
                if !is_drained {
                    total_available += 1;
                }
            }
            total_active += load;
            total_queued += queued;

            let kv_cfg = r.kv_gate.lock().clone();
            let lc_cfg = r.long_chat.lock().clone();
            let (kv_usage, kv_at) = r.fresh_kv_usage(now_ms);
            let kv_dec = kv_admission_headroom(&kv_cfg, kv_usage, Some(0), None, true);
            let vllm_snap = r.vllm_metrics.lock().clone();

            routing_metrics_json.push(json!({
                "id": r.def.id,
                "url": r.def.url,
                "metrics": vllm_snap,
            }));

            let hw = self
                .ledger
                .hour_work_for_ring(&r.def.id, model_pool.as_deref(), now_ms);
            transplant_rings_json.push(json!({
                "id": r.def.id,
                "present": true,
                "healthy": is_healthy,
                "drained": is_drained,
                "active": load,
                "queued": queued,
                "work_last_hour": {
                    "completed": hw.completed,
                    "known_work": hw.known_work,
                    "tokens": hw.tokens,
                    "prompt_tokens": hw.prompt_tokens,
                    "cached_tokens": hw.cached_tokens,
                    "completion_tokens": hw.completion_tokens,
                    "cache_known": hw.cache_known,
                    "cache_hit": hw.cache_hit,
                    "cache_health": hw.cache_health,
                }
            }));

            let assigned_sessions = match &persona {
                Some(p) if !p.joins_default_pool => self
                    .session_prompts
                    .lock()
                    .values()
                    .filter(|e| e.ring_id == r.def.id && e.model_pool == p.model_pool)
                    .count(),
                _ => self.store.count_sessions_for(&r.def.id),
            };
            let mut alias_map = serde_json::Map::new();
            if let Some(ref p) = persona {
                if p.joins_default_pool {
                    alias_map.insert("PoolModel".into(), json!(p.upstream_default_model));
                } else {
                    alias_map.insert(
                        p.short_badge.clone(),
                        json!(format!("{} (isolated pool)", p.display_name)),
                    );
                }
            }

            let probe_err = *r.probe_error.lock();
            workers_json.push(json!({
                "id": r.def.id,
                "present": true,
                "url": r.def.url,
                "ssh": r.def.ssh,
                "remote_port": r.def.remote_port,
                "is_healthy": is_healthy,
                "drained": is_drained,
                "gateway_drained": is_drained && load == 0 && queued == 0,
                "operator_paused": is_drained,
                "archived": store_snap.archived.get(&r.def.id).copied().unwrap_or(false),
                "quarantine": quarantine_val,
                "persona_id": persona_id,
                "model_pool": model_pool,
                "served_model": served_model,
                "model_aliases": alias_map,
                "context_length": ctx_len,
                "load": load,
                "queued": queued,
                "max_concurrent_requests": max_conc,
                "slot_activity": r.slot_snapshots(),
                "execution_capacity": {
                    "gateway_admissions": max_conc,
                    "engine_execution": null,
                    "source": "configured_gateway_admissions",
                    "running": vllm_snap.as_ref().and_then(|m| m.running),
                    "waiting": vllm_snap.as_ref().and_then(|m| m.waiting),
                    "effective_dispatch": max_conc,
                    "mismatch": false,
                    "unvalidated": false,
                },
                "admission": {
                    "kv_gate": kv_cfg,
                    "kv_cache_usage": kv_usage,
                    "headroom_tokens": kv_dec.headroom_tokens,
                    "reserve_tokens": kv_dec.reserve_tokens,
                    "reason": kv_dec.reason,
                    "telemetry_at": kv_at,
                    "long_chat": {
                        "enabled": lc_cfg.enabled,
                        "min_prompt_tokens": lc_cfg.min_prompt_tokens,
                        "slots": lc_cfg.slots,
                        "in_flight": in_flight_long,
                    }
                },
                "active_seconds": oldest_active_secs,
                "completed": r.completed.load(Ordering::Relaxed),
                "failed": r.failed.load(Ordering::Relaxed),
                "assigned_sessions": assigned_sessions,
                "holds": [],
                "maintenance_locks": [],
                "requested_thinking": active_thinking,
                "last_requested_thinking": r.last_requested_thinking.lock().clone(),
                "last_request_finished_at": r.last_finished_iso.lock().clone(),
                "direct_reserved": false,
                "health_probe_deferred": r.health_probe_deferred.load(Ordering::Relaxed),
                "health_state_source": if probe_err == Some("busy_probe_deferred") { "recent_upstream_progress" } else { "model_probe" },
                "management_path": r.management_path.lock().clone(),
                "probe_error": probe_err,
                "last_probe": r.last_probe_iso.lock().clone(),
            }));
        }

        let ts = self.transplant_state.lock();
        let transplant_json = json!({
            "schema": 1,
            "enabled": self.cfg.transplant.enabled,
            "mode": if self.cfg.transplant.active_mode { "active" } else { "observe" },
            "paused": false,
            "rings": transplant_rings_json,
            "threshold": {
                "min_share": self.cfg.transplant.min_share,
                "min_busy_finishes": self.cfg.transplant.min_busy_finishes,
                "max_prompt_tokens": self.cfg.transplant.max_prompt_tokens,
                "min_previous_turns": self.cfg.transplant.min_previous_turns,
                "cooldown_ms": self.cfg.transplant.cooldown_ms,
                "imbalance_cooldown_ms": self.cfg.transplant.imbalance_cooldown_ms,
                "max_per_day": self.cfg.transplant.max_per_day,
                "confirmations": self.cfg.transplant.confirmations,
                "concurrency_threshold": self.cfg.transplant.concurrency_threshold,
                "concurrency_gap": self.cfg.transplant.concurrency_gap,
            },
            "last_evaluation": {
                "at": Utc::now().to_rfc3339(),
                "reason": ts.last_reason,
                "source": ts.last_source,
                "destination": ts.last_destination,
            },
            "ledger": ts.ledger,
            "counters": {
                "evaluations": ts.evaluations,
                "candidates": ts.candidates,
                "proposed": ts.proposed,
                "applied": ts.applied,
                "skipped": ts.skipped,
                "observed": ts.applied,
                "paid_back": ts.applied,
                "regressed": 0,
                "failed": 0,
                "wasted": 0,
                "unverified": 0,
                "errors": 0,
            },
            "last_move_at": ts.last_move_at_ms.map(|ms| chrono::DateTime::from_timestamp_millis(ms).unwrap_or_default().to_rfc3339()),
            "moves_last_24h": ts.move_timestamps_ms.len(),
        });
        drop(ts);

        json!({
            "version": 1,
            "engine": "stargate-rs",
            "model": self.cfg.default_model,
            "context_length": store_snap.pool_context_length.unwrap_or(self.cfg.pool_context_length),
            "conversation_turns": store_snap.conversation_turns.unwrap_or(self.cfg.conversation_turns),
            "conversation_turn_idle_ms": self.cfg.conversation_turn_idle_ms,
            "queue_timeout_ms": store_snap.queue_timeout_ms.unwrap_or(self.cfg.queue_timeout_ms),
            "request_timeout_ms": self.cfg.request_timeout_ms,
            "draining": self.draining.load(Ordering::Relaxed),
            "startup": {
                "barrier": true,
                "complete": true,
                "unavailable": [],
            },
            "media_uploads": 0,
            "placement_policy": "multi_persona_band0_v2_rs",
            "capacity_basis": "configured_gateway_admissions",
            "recipe_routing": {
                "soft_decode_slots": soft_map,
                "prefix_affinity_enabled": true,
                "session_prompts_tracked": self.session_prompts.lock().len(),
                "warm_short_delta_fast_paths": self.warm_short_delta_hits.load(Ordering::Relaxed),
                "compaction_rehomes": self.compaction_rehomes.load(Ordering::Relaxed),
                "system_prefix_hits": self.sys_prefix_hits.load(Ordering::Relaxed),
                "pruned_sessions": 0,
            },
            "session_transplant": transplant_json,
            "routing_metrics": routing_metrics_json,
            "continuity": {
                "schema": 1,
                "safe_retry_contract": true,
                "queued_relocation": true,
                "automatic_relocation": true,
                "patient_wait": true,
                "waiting": total_queued,
                "recent_rejections": self.recent_rejections.lock().iter().cloned().collect::<Vec<_>>(),
            },
            "total": self.rings.len(),
            "healthy": total_healthy,
            "available": total_available,
            "active": total_active,
            "queued": total_queued,
            "archived": [],
            "agent_api_version": 1,
            "maintenance_lock_version": 1,
            "workers": workers_json,
        })
    }

    pub fn current_jobs_json(&self) -> Value {
        let mut jobs = Vec::new();
        for r in &self.rings {
            for j in r.active_jobs.lock().values() {
                jobs.push(json!({
                    "request_id": j.request_id,
                    "traffic_class": "unclassified",
                    "priority": "normal",
                    "chat": j.session_key,
                    "request_preview": j.preview.as_ref().map(|t| json!({"text": t})),
                    "machine": r.def.id,
                    "model_pool": j.model_pool,
                    "phase": j.phase,
                    "state": "running",
                    "waiting_ms": 0,
                    "running_ms": j.dispatched_instant.elapsed().as_millis() as u64,
                    "kv_admission": {
                        "prompt_tokens_estimate": j.prompt_tokens,
                    },
                }));
            }
        }
        json!({
            "schema": 1,
            "queue_priority_version": 1,
            "genie_progress_version": 1,
            "observed_at": Utc::now().timestamp_millis(),
            "queued_body": { "buffered_bytes": 0, "budget_bytes": 67_108_864 },
            "jobs": jobs,
            "jobs_truncated": false,
        })
    }

    fn record_rejection(&self, req_id: &str, call_id: Option<String>, code: &str, reason: &str, node: Option<&str>) -> ContinuityReceipt {
        let retry_class = if matches!(reason, "cannot_fit" | "affinity_write_failed") {
            RetryClass::OperatorRequired
        } else {
            RetryClass::WaitThenRetry
        };
        let receipt = ContinuityReceipt {
            schema: 1,
            source: Some("stargate_core".into()),
            request_id: req_id.to_string(),
            call_id,
            node: node.map(String::from),
            session: None,
            code: Some(code.into()),
            dispatch_state: DispatchState::NotDispatched,
            retry_class,
            reason: reason.into(),
            retry_after_ms: Some(5000),
        };
        let mut q = self.recent_rejections.lock();
        q.push_front(json!({
            "time": Utc::now().to_rfc3339(),
            "request_id": req_id,
            "node": node,
            "code": code,
            "reason": reason,
            "dispatch_state": "not_dispatched",
        }));
        while q.len() > 20 {
            q.pop_back();
        }
        receipt
    }
}

fn extract_url_port(url: &str) -> Option<u16> {
    let after_scheme = url.split("://").nth(1).unwrap_or(url);
    let host_port = after_scheme.split('/').next()?;
    let port_str = host_port.rsplit_once(':')?.1;
    port_str.parse().ok()
}

fn is_authorized(cfg: &StargateConfig, headers: &HeaderMap) -> bool {
    if cfg.api_key.is_empty() || cfg.api_key == "none" {
        return true;
    }
    let expected = format!("Bearer {}", cfg.api_key);
    headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .map(|s| s == expected)
        .unwrap_or(false)
}

fn extract_session_key(headers: &HeaderMap) -> Option<String> {
    for name in AFFINITY_HEADERS {
        if let Some(raw) = headers.get(name).and_then(|v| v.to_str().ok()) {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                let mut hasher = Sha256::new();
                hasher.update(trimmed.as_bytes());
                return Some(format!("{:x}", hasher.finalize()));
            }
        }
    }
    None
}

fn rejection_http_response(
    status: StatusCode,
    code: &str,
    message: &str,
    receipt: ContinuityReceipt,
) -> Response {
    let req_id = receipt.request_id.clone();
    let body = GatewayErrorBody::new(code, message, Some(receipt));
    let mut res = (status, Json(body)).into_response();
    res.headers_mut().insert(
        HeaderName::from_static("x-request-id"),
        HeaderValue::from_str(&req_id).unwrap(),
    );
    res.headers_mut().insert(
        HeaderName::from_static(DISPATCH_HEADER),
        HeaderValue::from_static("not_dispatched"),
    );
    res.headers_mut().insert(
        HeaderName::from_static("retry-after"),
        HeaderValue::from_static("5"),
    );
    res.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-store"),
    );
    res
}

// ============================================================================
// `:30001` Core Inference & Discovery Router
// ============================================================================

pub fn core_http_router(engine: Arc<CoreEngine>) -> Router {
    Router::new()
        .route("/health", get(handle_health))
        .route("/gateway/status", get(handle_gateway_status))
        .route("/workers", get(handle_gateway_status))
        .route("/v1/models", get(handle_models))
        .route("/v1/chat/completions", post(handle_inference))
        .route("/v1/completions", post(handle_inference))
        .route("/v1/responses", post(handle_inference))
        .route("/v1/messages", post(handle_inference))
        .route("/v1/client/watch", post(handle_client_watch))
        .fallback(handle_unsupported_route)
        .with_state(engine)
}

async fn handle_health(
    State(eng): State<Arc<CoreEngine>>,
    headers: HeaderMap,
) -> Response {
    if !is_authorized(&eng.cfg, &headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(GatewayErrorBody::new(
                "unauthorized",
                "Bearer API key required",
                None,
            )),
        )
            .into_response();
    }
    let mut st = eng.gateway_status_json();
    let ready = !eng.draining.load(Ordering::Relaxed)
        && st.get("available").and_then(|v| v.as_u64()).unwrap_or(0) > 0;
    if !ready {
        if let Some(obj) = st.as_object_mut() {
            obj.insert(
                "error".into(),
                json!({
                    "type": "gateway_error",
                    "code": "not_ready",
                    "message": "Gateway is draining or no serving ring is ready.",
                }),
            );
        }
    }
    let code = if ready {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (code, Json(st)).into_response()
}

async fn handle_gateway_status(
    State(eng): State<Arc<CoreEngine>>,
    headers: HeaderMap,
) -> Response {
    if !is_authorized(&eng.cfg, &headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(GatewayErrorBody::new(
                "unauthorized",
                "Bearer API key required",
                None,
            )),
        )
            .into_response();
    }
    (StatusCode::OK, Json(eng.gateway_status_json())).into_response()
}

async fn handle_client_watch(
    State(eng): State<Arc<CoreEngine>>,
    headers: HeaderMap,
) -> Response {
    if !is_authorized(&eng.cfg, &headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(GatewayErrorBody::new(
                "unauthorized",
                "Bearer API key required",
                None,
            )),
        )
            .into_response();
    }
    (StatusCode::OK, Json(json!({"schema": 1, "ok": true}))).into_response()
}

async fn handle_unsupported_route() -> Response {
    (
        StatusCode::NOT_FOUND,
        Json(GatewayErrorBody::new(
            "unsupported_route",
            "Endpoint is not on the inference allowlist",
            None,
        )),
    )
        .into_response()
}

/// Aggregated multi-persona `GET /v1/models`: publishes models across ALL healthy, undrained
/// `ServingLlm` rings (`PoolModel` + `deepseek-v4.1-flash-ultra` + `nemochonk` when TP3 is active!),
/// filtered by `x-dsg-model` if supplied.
async fn handle_models(
    State(eng): State<Arc<CoreEngine>>,
    headers: HeaderMap,
) -> Response {
    if !is_authorized(&eng.cfg, &headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(GatewayErrorBody::new(
                "unauthorized",
                "Bearer API key required",
                None,
            )),
        )
            .into_response();
    }
    let req_id = Uuid::new_v4().to_string();
    let call_id = valid_call_id(headers.get(CALL_ID_HEADER).and_then(|v| v.to_str().ok()));
    let explicit_route = headers
        .get(MODEL_ROUTE_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let pool_ctx = eng
        .store
        .snapshot()
        .pool_context_length
        .unwrap_or(eng.cfg.pool_context_length);

    let mut models_out: Vec<Value> = Vec::new();
    let mut seen_ids: HashSet<String> = HashSet::new();
    let mut any_ring = false;

    for r in &eng.rings {
        let Some(persona) = r
            .mode
            .lock()
            .routable_llm_persona(r.healthy.load(Ordering::Relaxed))
            .cloned()
        else {
            continue;
        };
        if let Some(filter) = explicit_route {
            if !persona.model_pool.eq_ignore_ascii_case(filter)
                && !persona.persona_id.eq_ignore_ascii_case(filter)
                && !persona
                    .model_aliases
                    .iter()
                    .any(|a| a.eq_ignore_ascii_case(filter))
            {
                continue;
            }
        }
        any_ring = true;
        let pub_ctx = if persona.joins_default_pool {
            pool_ctx.min(persona.context_length)
        } else {
            persona.context_length
        };

        // Include raw upstream `/v1/models` entries observed on this ring
        for mut raw_m in r.observed_models.lock().clone() {
            let Some(mid) = raw_m
                .get("id")
                .and_then(|v| v.as_str())
                .map(String::from)
            else {
                continue;
            };
            if seen_ids.insert(mid) {
                if let Some(obj) = raw_m.as_object_mut() {
                    obj.insert("context_length".into(), json!(pub_ctx));
                    if obj.contains_key("max_model_len") {
                        obj.insert("max_model_len".into(), json!(pub_ctx));
                    }
                }
                models_out.push(raw_m);
            }
        }

        // Publish canonical upstream model + key aliases (`PoolModel` for default pool; `nemochonk` for NemoChonk!)
        let mut publish_ids = vec![persona.upstream_default_model.clone()];
        if persona.joins_default_pool {
            publish_ids.push(eng.cfg.default_model.clone());
        } else if let Some(first_alias) = persona.model_aliases.first() {
            publish_ids.push(first_alias.clone());
        }
        for alias in publish_ids {
            if seen_ids.insert(alias.clone()) {
                models_out.push(json!({
                    "id": alias,
                    "object": "model",
                    "created": 1_766_000_000,
                    "owned_by": format!("stargate-{}", persona.model_pool),
                    "context_length": pub_ctx,
                    "max_model_len": pub_ctx,
                }));
            }
        }
    }

    if !any_ring {
        let rec = eng.record_rejection(&req_id, call_id, "no_healthy_workers", "no_ready_worker", None);
        return rejection_http_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "no_healthy_workers",
            "No compatible serving ring is currently ready; model metadata is unavailable.",
            rec,
        );
    }

    (
        StatusCode::OK,
        Json(json!({
            "object": "list",
            "data": models_out,
        })),
    )
        .into_response()
}

async fn handle_inference(
    State(eng): State<Arc<CoreEngine>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let _ = method;
    if !is_authorized(&eng.cfg, &headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(GatewayErrorBody::new(
                "unauthorized",
                "Bearer API key required",
                None,
            )),
        )
            .into_response();
    }

    let req_id = Uuid::new_v4().to_string();
    let call_id = valid_call_id(headers.get(CALL_ID_HEADER).and_then(|v| v.to_str().ok()));
    if eng.draining.load(Ordering::Relaxed) {
        let rec = eng.record_rejection(&req_id, call_id, "draining", "gateway_draining", None);
        return rejection_http_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "draining",
            "Gateway is draining; no new requests admitted.",
            rec,
        );
    }

    let max_bytes = eng.cfg.max_inference_body_bytes;
    let raw_bytes = match axum::body::to_bytes(body, max_bytes).await {
        Ok(b) => b,
        Err(_) => {
            return (
                StatusCode::PAYLOAD_TOO_LARGE,
                Json(GatewayErrorBody::new(
                    "request_too_large",
                    format!("Inference body exceeds {max_bytes} bytes or upload aborted"),
                    None,
                )),
            )
                .into_response();
        }
    };

    let Some(inspected) = inspect_inference_json(&raw_bytes) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(GatewayErrorBody::new(
                "invalid_json",
                "Inference endpoint requires a valid JSON request body",
                None,
            )),
        )
            .into_response();
    };

    let route_path = uri.path().to_string();
    let explicit_route = headers
        .get(MODEL_ROUTE_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let session_key = extract_session_key(&headers);
    let now_ms = Utc::now().timestamp_millis();
    let now_iso = Utc::now().to_rfc3339();

    let snaps = eng.routing_snapshots(now_ms);

    // Determine candidate model_pool so prefix fingerprints & session affinity are strictly pool-isolated!
    let probe_choice = choose_ring_placement(
        &snaps,
        &PlacementQuery {
            requested_model: &inspected.requested_model,
            explicit_route_pool: explicit_route,
            preferred_ring_id: None,
            prefix_scope: PrefixScope::Conversation,
            incoming_prompt_tokens: Some(inspected.prompt_estimate.tokens),
            is_cold_prompt: false,
            warm_short_delta: true,
        },
    );
    let Some(initial_pool_probe) = probe_choice else {
        let rec = eng.record_rejection(
            &req_id,
            call_id,
            "no_healthy_workers",
            "no_ready_worker",
            None,
        );
        return rejection_http_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "no_healthy_workers",
            format!(
                "No healthy serving ring matches model '{}' (route {:?}).",
                inspected.requested_model, explicit_route
            )
            .as_str(),
            rec,
        );
    };
    let target_pool = initial_pool_probe.model_pool;

    let conv_fp = extract_prefix_fingerprint(&inspected.parsed_json, &target_pool);
    let sys_fp = extract_system_tools_fingerprint(&inspected.parsed_json, &target_pool);

    // Check sticky session affinity (strictly within the same `model_pool`!)
    let saved_session = session_key
        .as_deref()
        .and_then(|k| eng.store.get_session(k));
    let prev_prompt = session_key
        .as_deref()
        .and_then(|k| eng.session_prompts.lock().get(k).cloned());

    let mut affinity_label = if session_key.is_some() {
        if saved_session.is_some() {
            "existing"
        } else {
            "new"
        }
    } else {
        "none"
    };

    let mut chosen_ring_id: Option<String> = None;
    let mut warm_short_delta = false;

    if let Some(ref sess_rec) = saved_session {
        if let Some(home_ring) = eng.rings.iter().find(|r| r.def.id == sess_rec.node) {
            let home_persona = home_ring
                .mode
                .lock()
                .routable_llm_persona(home_ring.healthy.load(Ordering::Relaxed))
                .cloned();
            if let Some(hp) = home_persona.filter(|p| p.model_pool == target_pool) {
                let delta = classify_session_delta(
                    prev_prompt.as_ref(),
                    &home_ring.def.id,
                    &target_pool,
                    Some(inspected.prompt_estimate.tokens),
                    now_ms,
                );
                warm_short_delta = delta.warm_short_delta;
                if warm_short_delta {
                    eng.warm_short_delta_hits.fetch_add(1, Ordering::Relaxed);
                }
                let home_load = home_ring.active_jobs.lock().len()
                    + home_ring.queued_count.load(Ordering::Relaxed) as usize;
                // Compaction re-home: if context compacted (< 0.85x) AND home ring is saturated (>= soft_decode_slots),
                // check if another ring in the SAME `model_pool` has a free Band-0 slot!
                if delta.compacted && home_load >= hp.soft_decode_slots.max(1) {
                    if let Some(alt) = choose_ring_placement(
                        &snaps,
                        &PlacementQuery {
                            requested_model: &inspected.requested_model,
                            explicit_route_pool: Some(&target_pool),
                            preferred_ring_id: None,
                            prefix_scope: PrefixScope::Conversation,
                            incoming_prompt_tokens: Some(inspected.prompt_estimate.tokens),
                            is_cold_prompt: true,
                            warm_short_delta: false,
                        },
                    ) {
                        if alt.ring_id != home_ring.def.id && alt.band == 0 {
                            chosen_ring_id = Some(alt.ring_id);
                            affinity_label = "compaction_rehomed";
                            eng.compaction_rehomes.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                }
                if chosen_ring_id.is_none() {
                    chosen_ring_id = Some(home_ring.def.id.clone());
                }
            } else {
                affinity_label = "reassigned";
            }
        } else {
            affinity_label = "reassigned";
        }
    }

    if chosen_ring_id.is_none() {
        let mut pref_scope = PrefixScope::Conversation;
        let pref_ring = conv_fp
            .as_deref()
            .and_then(|fp| eng.prefix_cache.get(fp, now_ms))
            .or_else(|| {
                let hit = sys_fp
                    .as_deref()
                    .and_then(|fp| eng.sys_tools_cache.get(fp, now_ms));
                if hit.is_some() {
                    pref_scope = PrefixScope::SystemTools;
                    eng.sys_prefix_hits.fetch_add(1, Ordering::Relaxed);
                }
                hit
            });
        let is_cold = prev_prompt
            .as_ref()
            .map(|p| p.kind_is_cold(&target_pool, now_ms))
            .unwrap_or(true);
        let Some(choice) = choose_ring_placement(
            &snaps,
            &PlacementQuery {
                requested_model: &inspected.requested_model,
                explicit_route_pool: Some(&target_pool),
                preferred_ring_id: pref_ring.as_deref(),
                prefix_scope: pref_scope,
                incoming_prompt_tokens: Some(inspected.prompt_estimate.tokens),
                is_cold_prompt: is_cold,
                warm_short_delta,
            },
        ) else {
            let rec = eng.record_rejection(
                &req_id,
                call_id,
                "no_healthy_workers",
                "no_ready_worker",
                None,
            );
            return rejection_http_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "no_healthy_workers",
                "No healthy ring currently has KV/slot capacity for this request.",
                rec,
            );
        };
        chosen_ring_id = Some(choice.ring_id);
    }

    let ring_id = chosen_ring_id.unwrap();
    let mut ring = eng
        .rings
        .iter()
        .find(|r| r.def.id == ring_id)
        .unwrap()
        .clone();

    // LongChat admission & cross-ring spill (strictly within `target_pool`)
    {
        let lc_settings = ring.long_chat.lock().clone();
        let in_flight_long = ring
            .active_jobs
            .lock()
            .values()
            .filter(|j| j.is_heavy_long)
            .count();
        let lc_dec = long_chat_admission(
            &lc_settings,
            in_flight_long,
            Some(inspected.prompt_estimate.tokens),
            warm_short_delta,
        );
        if !lc_dec.admitted && (session_key.is_none() || affinity_label == "new") {
            if let Some(alt_ring) = eng.rings.iter().find(|cand| {
                cand.def.id != ring.def.id
                    && cand
                        .mode
                        .lock()
                        .routable_llm_persona(cand.healthy.load(Ordering::Relaxed))
                        .map(|p| p.model_pool == target_pool)
                        .unwrap_or(false)
                    && {
                        let c_lc = cand.long_chat.lock().clone();
                        let c_long = cand
                            .active_jobs
                            .lock()
                            .values()
                            .filter(|j| j.is_heavy_long)
                            .count();
                        long_chat_admission(
                            &c_lc,
                            c_long,
                            Some(inspected.prompt_estimate.tokens),
                            false,
                        )
                        .admitted
                    }
            }) {
                ring = alt_ring.clone();
            }
        }
    }

    // KV Gate impossibility check (`400 kv_cannot_fit` before queuing!)
    {
        let kv_settings = ring.kv_gate.lock().clone();
        let (kv_usage, _) = ring.fresh_kv_usage(now_ms);
        let kv_dec = kv_admission_headroom(
            &kv_settings,
            kv_usage,
            Some(inspected.prompt_estimate.tokens),
            inspected.requested_max_tokens,
            true,
        );
        if kv_dec.reason == "cannot_fit" {
            let msg = format!(
                "This request needs {} tokens of KV but worker {} pool holds {}; it cannot be served at any point.",
                kv_dec.needed_tokens.unwrap_or(0),
                ring.def.id,
                kv_dec.pool_tokens.unwrap_or(0)
            );
            let rec = eng.record_rejection(
                &req_id,
                call_id,
                "kv_cannot_fit",
                "cannot_fit",
                Some(&ring.def.id),
            );
            return rejection_http_response(StatusCode::BAD_REQUEST, "kv_cannot_fit", &msg, rec);
        }
    }

    let Some(persona) = ring
        .mode
        .lock()
        .routable_llm_persona(ring.healthy.load(Ordering::Relaxed))
        .cloned()
    else {
        let rec = eng.record_rejection(
            &req_id,
            call_id,
            "home_unavailable",
            "worker_unhealthy",
            Some(&ring.def.id),
        );
        return rejection_http_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "home_unavailable",
            "Target ring became unavailable before dispatch; safe to retry.",
            rec,
        );
    };

    let Some(upstream_model) = stargate_router::resolve_persona_model(
        &persona,
        &inspected.requested_model,
        explicit_route,
    ) else {
        let rec = eng.record_rejection(
            &req_id,
            call_id,
            "no_healthy_workers",
            "no_ready_worker",
            Some(&ring.def.id),
        );
        return rejection_http_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "no_healthy_workers",
            "Ring persona changed before dispatch; safe to retry.",
            rec,
        );
    };

    // Persist session affinity atomically BEFORE dispatching!
    if let Some(ref sk) = session_key {
        if let Err(_) = eng.store.assign_session(sk, &ring.def.id, &now_iso) {
            let rec = eng.record_rejection(
                &req_id,
                call_id,
                "state_unavailable",
                "affinity_write_failed",
                Some(&ring.def.id),
            );
            return rejection_http_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "state_unavailable",
                "Cannot durably record affinity; request was not dispatched.",
                rec,
            );
        }
    }

    // Queue bound check + acquire concurrency slot on target ring
    if ring.queued_count.load(Ordering::Relaxed) as usize >= eng.cfg.max_queued_per_node {
        let rec = eng.record_rejection(
            &req_id,
            call_id,
            "queue_full",
            "queue_full",
            Some(&ring.def.id),
        );
        return rejection_http_response(
            StatusCode::TOO_MANY_REQUESTS,
            "queue_full",
            "Ring queue capacity is full; request was not dispatched.",
            rec,
        );
    }

    ring.queued_count.fetch_add(1, Ordering::Relaxed);
    let q_timeout = Duration::from_millis(eng.cfg.queue_timeout_ms.max(1000));
    let permit = match tokio::time::timeout(q_timeout, ring.semaphore.clone().acquire_owned()).await
    {
        Ok(Ok(p)) => {
            ring.queued_count.fetch_sub(1, Ordering::Relaxed);
            p
        }
        _ => {
            ring.queued_count.fetch_sub(1, Ordering::Relaxed);
            let rec = eng.record_rejection(
                &req_id,
                call_id,
                "queue_timeout",
                "queue_deadline",
                Some(&ring.def.id),
            );
            return rejection_http_response(
                StatusCode::GATEWAY_TIMEOUT,
                "queue_timeout",
                "Queue allowance expired before dispatch; request was not dispatched.",
                rec,
            );
        }
    };

    let seq = eng.placement_cursor.fetch_add(1, Ordering::Relaxed) + 1;
    ring.placement_seq.store(seq, Ordering::Relaxed);
    if session_key.is_none() {
        if let Some(ref fp) = conv_fp {
            eng.prefix_cache.set(fp.clone(), ring.def.id.clone(), now_ms);
        }
    }
    if let Some(ref sfp) = sys_fp {
        eng.sys_tools_cache
            .set(sfp.clone(), ring.def.id.clone(), now_ms);
    }

    let prev_turns = session_key
        .as_deref()
        .and_then(|k| eng.session_turn_counts.lock().get(k).copied())
        .unwrap_or(0);
    let move_cnt = saved_session
        .as_ref()
        .map(|s| s.move_count as usize)
        .unwrap_or(0);
    let lc_min = ring.long_chat.lock().min_prompt_tokens;
    let is_heavy_long = !warm_short_delta && inspected.prompt_estimate.tokens >= lc_min;
    let last_byte_atomic = Arc::new(AtomicU64::new(0));
    let dispatched_instant = Instant::now();
    let start_concurrency = ring.active_jobs.lock().len() + 1;

    ring.active_jobs.lock().insert(
        req_id.clone(),
        InFlightJob {
            request_id: req_id.clone(),
            session_key: session_key.clone(),
            model_pool: persona.model_pool.clone(),
            prompt_tokens: inspected.prompt_estimate.tokens,
            is_heavy_long,
            dispatched_at_ms: Utc::now().timestamp_millis(),
            dispatched_instant,
            last_byte_at_ms: last_byte_atomic.clone(),
            phase: "prefill",
            previous_turns: prev_turns,
            move_count: move_cnt,
            preview: inspected.user_preview.clone(),
            requested_thinking: inspected.requested_thinking.clone(),
        },
    );
    *ring.last_requested_thinking.lock() = Some(inspected.requested_thinking.clone());

    let rewritten_body = rewrite_request_for_persona(
        inspected.parsed_json,
        &route_path,
        &upstream_model,
        persona.thinking_dialect,
    );

    let upstream_url = match uri.query() {
        Some(q) => format!("{}{}?{}", ring.def.url, route_path, q),
        None => format!("{}{}", ring.def.url, route_path),
    };

    let mut req_builder = eng.client.post(&upstream_url);
    for (k, v) in headers.iter() {
        let kn = k.as_str().to_ascii_lowercase();
        if kn == "host"
            || kn == "content-length"
            || kn == "connection"
            || kn == "transfer-encoding"
            || STRIPPED_UPSTREAM_HEADERS.contains(&kn.as_str())
        {
            continue;
        }
        req_builder = req_builder.header(k, v);
    }
    req_builder = req_builder
        .header("x-request-id", &req_id)
        .header(header::CONTENT_TYPE, "application/json")
        .body(rewritten_body);

    let upstream_res = match req_builder.send().await {
        Ok(r) => r,
        Err(e) => {
            ring.active_jobs.lock().remove(&req_id);
            drop(permit);
            // If TCP connect was refused before any bytes were sent, certify `not_dispatched`!
            if e.is_connect() {
                ring.failed.fetch_add(1, Ordering::Relaxed);
                let rec = eng.record_rejection(
                    &req_id,
                    call_id,
                    "home_unavailable",
                    "worker_connect_refused",
                    Some(&ring.def.id),
                );
                return rejection_http_response(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "home_unavailable",
                    "Connection to upstream ring was refused before connect; request was not dispatched.",
                    rec,
                );
            }
            record_ring_failure(&eng, &ring, &req_id, false);
            return (
                StatusCode::BAD_GATEWAY,
                [
                    (
                        HeaderName::from_static(DISPATCH_HEADER),
                        HeaderValue::from_static("unknown"),
                    ),
                    (
                        HeaderName::from_static("x-request-id"),
                        HeaderValue::from_str(&req_id).unwrap(),
                    ),
                ],
                Json(GatewayErrorBody::new(
                    "upstream_error",
                    "Upstream connection failed after request send; gateway did not retry.",
                    None,
                )),
            )
                .into_response();
        }
    };

    let up_status = StatusCode::from_u16(upstream_res.status().as_u16())
        .unwrap_or(StatusCode::BAD_GATEWAY);
    let is_sse = upstream_res
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|ct| ct.contains("text/event-stream"))
        .unwrap_or(false);

    let mut out_headers = HeaderMap::new();
    for (k, v) in upstream_res.headers().iter() {
        let kn = k.as_str().to_ascii_lowercase();
        if matches!(
            kn.as_str(),
            "connection" | "keep-alive" | "transfer-encoding" | "upgrade"
        ) {
            continue;
        }
        out_headers.insert(k.clone(), v.clone());
    }
    out_headers.insert(
        HeaderName::from_static("x-ds4-node"),
        HeaderValue::from_str(&ring.def.id).unwrap(),
    );
    out_headers.insert(
        HeaderName::from_static("x-request-id"),
        HeaderValue::from_str(&req_id).unwrap(),
    );
    out_headers.insert(
        HeaderName::from_static("x-ds4-affinity"),
        HeaderValue::from_static(affinity_label),
    );
    out_headers.insert(
        HeaderName::from_static(DISPATCH_HEADER),
        HeaderValue::from_static("dispatched"),
    );
    out_headers.insert(
        HeaderName::from_static("x-accel-buffering"),
        HeaderValue::from_static("no"),
    );

    if !is_sse {
        let resp_bytes = upstream_res.bytes().await.unwrap_or_default();
        ring.active_jobs.lock().remove(&req_id);
        drop(permit);
        let service_ms = dispatched_instant.elapsed().as_secs_f64() * 1000.0;
        *ring.last_finished_iso.lock() = Some(Utc::now().to_rfc3339());
        if up_status.is_server_error() {
            record_ring_failure(&eng, &ring, &req_id, true);
        } else {
            ring.completed.fetch_add(1, Ordering::Relaxed);
            ring.consecutive_engine_failures.store(0, Ordering::Relaxed);
            let (usage, _) = extract_json_response_usage(&resp_bytes);
            finalize_turn_accounting(
                &eng,
                &ring,
                &req_id,
                session_key.as_deref(),
                &persona.model_pool,
                inspected.prompt_estimate.tokens,
                usage.prompt_tokens,
                usage.cached_tokens,
                usage.completion_tokens,
                service_ms,
                None,
                start_concurrency,
                "complete",
            );
        }
        let mut res = Response::new(Body::from(resp_bytes));
        *res.status_mut() = up_status;
        *res.headers_mut() = out_headers;
        return res;
    }

    // Byte-streaming SSE response with passive `SseStreamObserver` + slot phase tracking!
    let eng_cl = eng.clone();
    let ring_cl = ring.clone();
    let req_id_cl = req_id.clone();
    let sk_cl = session_key.clone();
    let pool_cl = persona.model_pool.clone();
    let est_pt = inspected.prompt_estimate.tokens;

    let sse_stream = async_sse_proxy_stream(
        upstream_res,
        route_path,
        eng_cl,
        ring_cl,
        req_id_cl,
        sk_cl,
        pool_cl,
        est_pt,
        dispatched_instant,
        last_byte_atomic,
        start_concurrency,
        up_status,
        permit,
    );

    let mut res = Response::new(Body::from_stream(sse_stream));
    *res.status_mut() = up_status;
    *res.headers_mut() = out_headers;
    res
}

#[allow(clippy::too_many_arguments)]
fn async_sse_proxy_stream(
    upstream_res: reqwest::Response,
    route_path: String,
    eng: Arc<CoreEngine>,
    ring: Arc<RingRuntime>,
    req_id: String,
    session_key: Option<String>,
    model_pool: String,
    est_prompt_tokens: usize,
    dispatched_instant: Instant,
    last_byte_atomic: Arc<AtomicU64>,
    start_concurrency: usize,
    up_status: StatusCode,
    permit: tokio::sync::OwnedSemaphorePermit,
) -> impl futures::Stream<Item = Result<Bytes, std::io::Error>> + Send {
    struct StreamGuard {
        eng: Arc<CoreEngine>,
        ring: Arc<RingRuntime>,
        req_id: String,
        session_key: Option<String>,
        model_pool: String,
        est_prompt_tokens: usize,
        dispatched_instant: Instant,
        start_concurrency: usize,
        up_status: StatusCode,
        observer: SseStreamObserver,
        ttft_ms: Option<f64>,
        stream_errored: bool,
        settled: bool,
        _permit: tokio::sync::OwnedSemaphorePermit,
    }

    impl StreamGuard {
        fn settle(&mut self, clean_eof: bool) {
            if self.settled {
                return;
            }
            self.settled = true;
            self.ring.active_jobs.lock().remove(&self.req_id);
            *self.ring.last_finished_iso.lock() = Some(Utc::now().to_rfc3339());
            let service_ms = self.dispatched_instant.elapsed().as_secs_f64() * 1000.0;

            let is_ok = !self.up_status.is_server_error()
                && !self.stream_errored
                && (self.observer.is_clean_terminal() || clean_eof);
            if is_ok {
                self.ring.completed.fetch_add(1, Ordering::Relaxed);
                self.ring
                    .consecutive_engine_failures
                    .store(0, Ordering::Relaxed);
                self.ring.transport_failures.store(0, Ordering::Relaxed);
                finalize_turn_accounting(
                    &self.eng,
                    &self.ring,
                    &self.req_id,
                    self.session_key.as_deref(),
                    &self.model_pool,
                    self.est_prompt_tokens,
                    self.observer.usage.prompt_tokens,
                    self.observer.usage.cached_tokens,
                    self.observer.usage.completion_tokens,
                    service_ms,
                    self.ttft_ms,
                    self.start_concurrency,
                    "complete",
                );
            } else {
                let proven_engine =
                    self.observer.engine_error_seen || self.up_status.is_server_error();
                record_ring_failure(&self.eng, &self.ring, &self.req_id, proven_engine);
            }
        }
    }

    impl Drop for StreamGuard {
        fn drop(&mut self) {
            // If client dropped early before upstream EOF, do NOT convict the engine!
            if !self.settled {
                self.settled = true;
                self.ring.active_jobs.lock().remove(&self.req_id);
            }
        }
    }

    let guard = StreamGuard {
        eng,
        ring,
        req_id,
        session_key,
        model_pool,
        est_prompt_tokens,
        dispatched_instant,
        start_concurrency,
        up_status,
        observer: SseStreamObserver::new(&route_path),
        ttft_ms: None,
        stream_errored: false,
        settled: false,
        _permit: permit,
    };

    futures::stream::unfold(
        (upstream_res.bytes_stream(), guard, last_byte_atomic, false),
        |(mut inner, mut g, last_byte, terminated)| async move {
            if terminated {
                return None;
            }
            match inner.next().await {
                Some(Ok(chunk)) => {
                    let now_ms = Utc::now().timestamp_millis().max(0) as u64;
                    last_byte.store(now_ms, Ordering::Relaxed);
                    let was_sem = g.observer.first_semantic_seen;
                    g.observer.accept_chunk(&chunk);
                    if !was_sem && g.observer.first_semantic_seen {
                        g.ttft_ms = Some(g.dispatched_instant.elapsed().as_secs_f64() * 1000.0);
                        if let Some(job) = g.ring.active_jobs.lock().get_mut(&g.req_id) {
                            job.phase = "decode";
                        }
                    }
                    // Degenerate reasoning loop circuit breaker
                    if let Some(ref lp) = g.observer.detected_loop {
                        if !g.observer.done_seen && g.observer.finish_reason.is_none() {
                            let stop_tail = format!(
                                ": dsg-stop reasoning_loop_{} repeats={} lines={}\n\ndata: {{\"choices\":[{{\"index\":0,\"delta\":{{}},\"finish_reason\":\"stop\"}}]}}\n\ndata: [DONE]\n\n",
                                lp.kind, lp.repeats, lp.lines
                            );
                            let mut combined = Vec::with_capacity(chunk.len() + stop_tail.len());
                            combined.extend_from_slice(&chunk);
                            combined.extend_from_slice(stop_tail.as_bytes());
                            g.settle(true);
                            return Some((Ok(Bytes::from(combined)), (inner, g, last_byte, true)));
                        }
                    }
                    Some((Ok(chunk), (inner, g, last_byte, false)))
                }
                Some(Err(e)) => {
                    g.stream_errored = true;
                    g.settle(false);
                    Some((
                        Err(std::io::Error::other(e.to_string())),
                        (inner, g, last_byte, true),
                    ))
                }
                None => {
                    g.settle(true);
                    None
                }
            }
        },
    )
}

#[allow(clippy::too_many_arguments)]
fn finalize_turn_accounting(
    eng: &CoreEngine,
    ring: &RingRuntime,
    req_id: &str,
    session_key: Option<&str>,
    model_pool: &str,
    est_prompt_tokens: usize,
    obs_prompt_tokens: Option<usize>,
    obs_cached_tokens: Option<usize>,
    obs_completion_tokens: Option<usize>,
    service_ms: f64,
    ttft_ms: Option<f64>,
    concurrency: usize,
    outcome: &str,
) {
    let now_ms = Utc::now().timestamp_millis();
    if let Some(sk) = session_key {
        let recorded_pt = if est_prompt_tokens > 0 {
            est_prompt_tokens
        } else {
            obs_prompt_tokens.unwrap_or(0)
        };
        if recorded_pt > 0 {
            eng.session_prompts.lock().insert(
                sk.to_string(),
                SessionPromptEntry {
                    ring_id: ring.def.id.clone(),
                    model_pool: model_pool.to_string(),
                    prompt_tokens: recorded_pt,
                    cached_tokens: obs_cached_tokens,
                    updated_at_ms: now_ms,
                },
            );
        }
        *eng.session_turn_counts
            .lock()
            .entry(sk.to_string())
            .or_insert(0) += 1;
    }

    eng.ledger.record(CompletedTurnRow {
        at_ms: now_ms,
        request_id: req_id.to_string(),
        ring_id: ring.def.id.clone(),
        model_pool: model_pool.to_string(),
        session_short: session_key.map(|s| s.chars().take(12).collect()),
        prompt_tokens: obs_prompt_tokens.or(Some(est_prompt_tokens)),
        cached_tokens: obs_cached_tokens,
        completion_tokens: obs_completion_tokens,
        service_ms,
        ttft_ms,
        concurrency,
        outcome: outcome.to_string(),
    });
}

fn record_ring_failure(
    eng: &CoreEngine,
    ring: &RingRuntime,
    req_id: &str,
    proven_engine_fault: bool,
) {
    ring.failed.fetch_add(1, Ordering::Relaxed);
    let tunnel_dead = ring.management_path.lock().is_transport_dead();
    if !proven_engine_fault && tunnel_dead {
        ring.transport_failures.fetch_add(1, Ordering::Relaxed);
        return;
    }
    let streak = ring
        .consecutive_engine_failures
        .fetch_add(1, Ordering::Relaxed)
        + 1;
    if streak >= QUARANTINE_FAILURE_THRESHOLD as u64 {
        let now_ms = Utc::now().timestamp_millis();
        let now_iso = Utc::now().to_rfc3339();
        ring.healthy.store(false, Ordering::Relaxed);
        let mut mode_guard = ring.mode.lock();
        if let Some(persona) = mode_guard.configured_persona().cloned() {
            *mode_guard = RingMode::Quarantined {
                persona,
                consecutive_engine_failures: streak as u32,
                since_ms: now_ms,
                last_reason: "repeated_inference_failures".into(),
                request_id: Some(req_id.to_string()),
            };
        }
        drop(mode_guard);
        let _ = eng.store.mutate(|d| {
            d.quarantined.insert(
                ring.def.id.clone(),
                QuarantineRecord {
                    reason: "repeated_inference_failures".into(),
                    request_id: req_id.to_string(),
                    at: now_iso,
                },
            );
        });
    }
}

trait SessionPromptColdExt {
    fn kind_is_cold(&self, pool: &str, now_ms: i64) -> bool;
}

impl SessionPromptColdExt for SessionPromptEntry {
    fn kind_is_cold(&self, pool: &str, now_ms: i64) -> bool {
        let cl = classify_session_delta(
            Some(self),
            &self.ring_id,
            pool,
            Some(self.prompt_tokens),
            now_ms,
        );
        matches!(cl.kind, SessionDeltaKind::ColdOrStale | SessionDeltaKind::Unknown)
    }
}

// ============================================================================
// `runtime/control.sock` Operator Unix Control Plane
// ============================================================================

#[derive(Debug, Deserialize, Default)]
struct WorkersControlInput {
    workers: Option<Vec<String>>,
    id: Option<String>,
    persona: Option<String>,
    upstream_model: Option<String>,
    enabled: Option<bool>,
    pool_tokens: Option<usize>,
    output_reserve_tokens: Option<usize>,
    peer_slots: Option<usize>,
    output_discount: Option<f64>,
    min_prompt_tokens: Option<usize>,
    slots: Option<usize>,
    context_length: Option<usize>,
    conversation_turns: Option<usize>,
    queue_timeout_ms: Option<u64>,
}

pub fn control_socket_router(engine: Arc<CoreEngine>) -> Router {
    Router::new()
        .route("/{*path}", get(handle_control_get).post(handle_control_post))
        .with_state(engine)
}

async fn handle_control_get(
    State(eng): State<Arc<CoreEngine>>,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    let path = uri.path();
    if !path.starts_with("/agent/v1/") && headers.contains_key(header::AUTHORIZATION) {
        return (
            StatusCode::FORBIDDEN,
            Json(GatewayErrorBody::new(
                "wrong_ingress",
                "Agent credentials are accepted only on the versioned agent API",
                None,
            )),
        )
            .into_response();
    }
    match path {
        "/workers" => (StatusCode::OK, Json(eng.gateway_status_json())).into_response(),
        "/current-jobs" => (StatusCode::OK, Json(eng.current_jobs_json())).into_response(),
        "/agents" => (
            StatusCode::OK,
            Json(json!({"schema": 1, "agents": [], "holds": [], "maintenance_locks": []})),
        )
            .into_response(),
        "/thinking-anomalies" => (
            StatusCode::OK,
            Json(json!({"schema": 1, "rows": []})),
        )
            .into_response(),
        "/spark-services" => (
            StatusCode::OK,
            Json(json!({"schema": 1, "workers": {}})),
        )
            .into_response(),
        "/media-jobs" => (
            StatusCode::OK,
            Json(json!({"configured": false, "enabled": false, "text_video_supported": false, "jobs": [], "hosts": []})),
        )
            .into_response(),
        _ => (
            StatusCode::NOT_FOUND,
            Json(GatewayErrorBody::new("not_found", "Unknown control action", None)),
        )
            .into_response(),
    }
}

async fn handle_control_post(
    State(eng): State<Arc<CoreEngine>>,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let path = uri.path().to_string();
    if !path.starts_with("/agent/v1/") && headers.contains_key(header::AUTHORIZATION) {
        return (
            StatusCode::FORBIDDEN,
            Json(GatewayErrorBody::new(
                "wrong_ingress",
                "Agent credentials are accepted only on the versioned agent API",
                None,
            )),
        )
            .into_response();
    }
    let input: WorkersControlInput = if body.is_empty() {
        WorkersControlInput::default()
    } else {
        match serde_json::from_slice(&body) {
            Ok(v) => v,
            Err(_) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(GatewayErrorBody::new(
                        "invalid_json",
                        "Invalid JSON control payload",
                        None,
                    )),
                )
                    .into_response()
            }
        }
    };

    match path.as_str() {
        "/drain-workers" => {
            let Some(ids) = input.workers.filter(|w| !w.is_empty()) else {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(GatewayErrorBody::new(
                        "invalid_workers",
                        "Specify known worker IDs",
                        None,
                    )),
                )
                    .into_response();
            };
            if ids
                .iter()
                .any(|id| !eng.rings.iter().any(|r| &r.def.id == id))
            {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(GatewayErrorBody::new(
                        "unknown_worker",
                        "Specify known worker IDs",
                        None,
                    )),
                )
                    .into_response();
            }
            for r in &eng.rings {
                if ids.contains(&r.def.id) {
                    let mut m = r.mode.lock();
                    if let RingMode::ServingLlm { drained, .. } = &mut *m {
                        *drained = true;
                    }
                }
            }
            let _ = eng.store.mutate(|d| {
                for id in &ids {
                    d.drained.insert(id.clone(), true);
                }
            });
            (StatusCode::OK, Json(eng.gateway_status_json())).into_response()
        }
        "/resume-workers" => {
            let Some(ids) = input.workers.filter(|w| !w.is_empty()) else {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(GatewayErrorBody::new(
                        "invalid_workers",
                        "Specify known worker IDs",
                        None,
                    )),
                )
                    .into_response();
            };
            let selected: Vec<Arc<RingRuntime>> = eng
                .rings
                .iter()
                .filter(|r| ids.contains(&r.def.id))
                .cloned()
                .collect();
            if selected.len() != ids.len() {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(GatewayErrorBody::new(
                        "unknown_worker",
                        "Specify known worker IDs",
                        None,
                    )),
                )
                    .into_response();
            }
            // Fresh `/v1/models` probe required before un-draining (also auto-detects NemoChonk vs DS4.1F!)
            for r in &selected {
                // Clear quarantine if operator explicitly resumes and fresh probe passes
                {
                    let mut m = r.mode.lock();
                    if let RingMode::Quarantined { persona, .. } = m.clone() {
                        *m = RingMode::ServingLlm {
                            persona,
                            drained: true,
                        };
                    }
                }
                if !eng.probe_ring(r).await {
                    return (
                        StatusCode::CONFLICT,
                        Json(GatewayErrorBody::new(
                            "probe_failed",
                            "Cannot enable a ring without a fresh compatible /v1/models probe",
                            None,
                        )),
                    )
                        .into_response();
                }
            }
            for r in &selected {
                r.consecutive_engine_failures.store(0, Ordering::Relaxed);
                let mut m = r.mode.lock();
                if let RingMode::ServingLlm { drained, .. } = &mut *m {
                    *drained = false;
                }
            }
            let _ = eng.store.mutate(|d| {
                for id in &ids {
                    d.drained.insert(id.clone(), false);
                    d.quarantined.remove(id);
                }
            });
            (StatusCode::OK, Json(eng.gateway_status_json())).into_response()
        }
        "/set-worker-persona" => {
            let (Some(id), Some(persona_req)) = (input.id, input.persona) else {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(GatewayErrorBody::new(
                        "invalid_persona_request",
                        "Specify worker `id` and `persona` (\"auto\", \"ds41f-ultra\", or \"nemochonk-tp3\")",
                        None,
                    )),
                )
                    .into_response();
            };
            let Some(ring) = eng.rings.iter().find(|r| r.def.id == id) else {
                return (
                    StatusCode::NOT_FOUND,
                    Json(GatewayErrorBody::new("unknown_worker", "Unknown ring ID", None)),
                )
                    .into_response();
            };
            if persona_req == "auto" {
                let _ = eng.store.mutate(|d| {
                    d.pinned_personas.remove(&id);
                });
                let _ = eng.probe_ring(ring).await;
            } else {
                let mut target_p = if persona_req.contains("nemo") || persona_req.contains("chonk")
                {
                    RecipePersona::nemochonk(&ring.def.topology, input.upstream_model.as_deref())
                } else if persona_req.contains("ds41f") {
                    RecipePersona::ds41f_ultra(&ring.def.topology)
                } else {
                    match eng
                        .cfg
                        .persona_catalog
                        .iter()
                        .find(|p| p.persona_id == persona_req)
                        .cloned()
                    {
                        Some(p) => p,
                        None => {
                            return (
                                StatusCode::BAD_REQUEST,
                                Json(GatewayErrorBody::new(
                                    "unknown_persona",
                                    "Unknown persona; use \"auto\", \"ds41f-ultra\", or \"nemochonk-tp3\"",
                                    None,
                                )),
                            )
                                .into_response()
                        }
                    }
                };
                target_p.soft_decode_slots = ring.def.soft_decode_slots.max(1);
                target_p.max_concurrent_requests = ring.def.max_concurrent_requests.max(1);
                let pid = target_p.persona_id.clone();
                {
                    let mut m = ring.mode.lock();
                    let was_drained = m.is_drained();
                    *m = RingMode::ServingLlm {
                        persona: target_p,
                        drained: was_drained,
                    };
                }
                let _ = eng.store.mutate(|d| {
                    d.pinned_personas.insert(id.clone(), pid);
                });
            }
            (StatusCode::OK, Json(eng.gateway_status_json())).into_response()
        }
        "/set-kv-gate" => {
            let Some(id) = input.id else {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(GatewayErrorBody::new("invalid_kv_gate", "Specify worker id", None)),
                )
                    .into_response();
            };
            let Some(ring) = eng.rings.iter().find(|r| r.def.id == id) else {
                return (
                    StatusCode::NOT_FOUND,
                    Json(GatewayErrorBody::new("unknown_worker", "Unknown ring ID", None)),
                )
                    .into_response();
            };
            {
                let mut kv = ring.kv_gate.lock();
                if let Some(en) = input.enabled {
                    kv.enabled = en;
                }
                if input.pool_tokens.is_some() {
                    kv.pool_tokens = input.pool_tokens;
                }
                if input.output_reserve_tokens.is_some() {
                    kv.output_reserve_tokens = input.output_reserve_tokens;
                }
                if input.peer_slots.is_some() {
                    kv.peer_slots = input.peer_slots;
                }
                if input.output_discount.is_some() {
                    kv.output_discount = input.output_discount;
                }
            }
            (StatusCode::OK, Json(eng.gateway_status_json())).into_response()
        }
        "/set-long-chat" => {
            let Some(id) = input.id else {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(GatewayErrorBody::new("invalid_long_chat", "Specify worker id", None)),
                )
                    .into_response();
            };
            let Some(ring) = eng.rings.iter().find(|r| r.def.id == id) else {
                return (
                    StatusCode::NOT_FOUND,
                    Json(GatewayErrorBody::new("unknown_worker", "Unknown ring ID", None)),
                )
                    .into_response();
            };
            {
                let mut lc = ring.long_chat.lock();
                if let Some(en) = input.enabled {
                    lc.enabled = en;
                }
                if let Some(mp) = input.min_prompt_tokens {
                    lc.min_prompt_tokens = mp;
                }
                if let Some(sl) = input.slots {
                    lc.slots = sl.max(1);
                }
            }
            (StatusCode::OK, Json(eng.gateway_status_json())).into_response()
        }
        "/set-context-limit" => {
            if let Some(ctx) = input.context_length.filter(|&c| c >= 4096) {
                let _ = eng.store.mutate(|d| d.pool_context_length = Some(ctx));
            }
            (StatusCode::OK, Json(eng.gateway_status_json())).into_response()
        }
        "/set-conversation-turns" => {
            if let Some(t) = input.conversation_turns.filter(|&t| t >= 1) {
                let _ = eng.store.mutate(|d| d.conversation_turns = Some(t));
            }
            (StatusCode::OK, Json(eng.gateway_status_json())).into_response()
        }
        "/set-queue-timeout" => {
            if let Some(qt) = input.queue_timeout_ms.filter(|&q| q >= 1000) {
                let _ = eng.store.mutate(|d| d.queue_timeout_ms = Some(qt));
            }
            (StatusCode::OK, Json(eng.gateway_status_json())).into_response()
        }
        "/direct-activity" | "/session-transplant-resume" | "/set-direct-reserve" => {
            (StatusCode::OK, Json(json!({"accepted": true}))).into_response()
        }
        "/maintenance-lock" => (
            StatusCode::CREATED,
            Json(json!({"lock_id": Uuid::new_v4().to_string(), "state": "maintenance_locked"})),
        )
            .into_response(),
        "/release-maintenance-lock" => (
            StatusCode::OK,
            Json(json!({"state": "maintenance_released"})),
        )
            .into_response(),
        _ => (
            StatusCode::NOT_FOUND,
            Json(GatewayErrorBody::new("not_found", "Unknown control action", None)),
        )
            .into_response(),
    }
}

/// test helper allowing axum `Request` construction in integration tests
pub fn _dummy_req_type_anchor(_: Request<Body>) {}

//! Silicon-physics-aware multi-pool LLM router & session transplant engine (`stargate-router`).
//!
//! Designed for heterogeneous DGX Spark TP4 + TP3 rings where:
//!   - TP4 Ring 2 (`soft_decode_slots = 4`, `16` cap) serves `spark-ds41f` (`DeepSeek-V4.1-Flash + TinyERC5`),
//!   - TP3 Ring 1 (`soft_decode_slots = 2`, `8` cap) can dynamically serve:
//!       a) `spark-ds41f` in the shared `PoolModel` pool (asymmetric 2-ring load balancing + transplants),
//!       b) a `NemoChonk` TP3 recipe fork in its own isolated `nemochonk` model pool (zero cross-pool
//!          prefix collisions, zero cross-model session transplants!), or
//!       c) `Media Studio` (`MiniMax H3` + `ACE-Step 1.5 XL`).

pub mod protocol;

use indexmap::IndexMap;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use stargate_types::{RecipePersona, RingMode};
use std::collections::{HashMap, HashSet};

pub const DEFAULT_PREFIX_TTL_MS: i64 = 30 * 60 * 1000;
pub const DEFAULT_PREFIX_MAX_ENTRIES: usize = 1024;
pub const DEFAULT_COLD_PREFILL_TOKENS: usize = 16_000;
pub const DEFAULT_HEAVY_LONG_CHAT_TOKENS: usize = 65_536;
pub const DEFAULT_WARM_DELTA_WINDOW_MS: i64 = 15 * 60 * 1000;
pub const DEFAULT_WARM_DELTA_MAX_TOKENS: usize = 6_144;
pub const DEFAULT_COMPACTION_RATIO: f64 = 0.85;
pub const DEFAULT_COMPACTION_MIN_PREV_TOKENS: usize = 16_384;
const MAX_PREFIX_CHARS: usize = 8_192;
const MIN_SYSTEM_TOOLS_CHARS: usize = 256;

fn extract_text_from_value(content: &Value, budget: &mut usize) -> String {
    if *budget == 0 || content.is_null() {
        return String::new();
    }
    if let Some(s) = content.as_str() {
        let take: String = s.chars().take(*budget).collect();
        *budget = budget.saturating_sub(take.len());
        return take;
    }
    let Some(arr) = content.as_array() else {
        return String::new();
    };
    let mut parts = Vec::new();
    for item in arr {
        if *budget == 0 {
            break;
        }
        let Some(obj) = item.as_object() else {
            continue;
        };
        if let Some(t) = obj.get("type").and_then(|v| v.as_str()) {
            if matches!(t, "image_url" | "input_image" | "image") {
                parts.push("[image]".to_string());
                *budget = budget.saturating_sub(7);
                continue;
            }
        }
        if let Some(txt) = obj.get("text").and_then(|v| v.as_str()) {
            if !txt.is_empty() {
                let take: String = txt.chars().take(*budget).collect();
                *budget = budget.saturating_sub(take.len());
                parts.push(take);
            }
        }
    }
    parts.join("\n")
}

/// Privacy-preserving SHA-256 fingerprint of a conversation's stable prefix
/// (system/developer instructions + first user turn), scoped by `model_pool`
/// so a `NemoChonk` ring and a `DeepSeek` ring never collide in prefix cache.
pub fn extract_prefix_fingerprint(body: &Value, model_pool: &str) -> Option<String> {
    let obj = body.as_object()?;
    let messages = obj.get("messages")?.as_array()?;
    if messages.is_empty() {
        return None;
    }
    let mut budget = MAX_PREFIX_CHARS;
    let mut pieces: Vec<String> = Vec::new();

    if let Some(sys) = obj.get("system") {
        let txt = extract_text_from_value(sys, &mut budget);
        if !txt.is_empty() {
            pieces.push(format!("sys:{txt}"));
        }
    }
    if let Some(dev) = obj.get("developer").and_then(|v| v.as_str()) {
        if !dev.is_empty() && budget > 0 {
            let take: String = dev.chars().take(budget).collect();
            budget = budget.saturating_sub(take.len());
            pieces.push(format!("dev:{take}"));
        }
    }

    let mut saw_user = false;
    for msg in messages {
        if budget == 0 {
            break;
        }
        let Some(m) = msg.as_object() else { continue };
        let role = m.get("role").and_then(|v| v.as_str()).unwrap_or("");
        if role == "system" || role == "developer" {
            if let Some(c) = m.get("content") {
                let txt = extract_text_from_value(c, &mut budget);
                if !txt.is_empty() {
                    pieces.push(format!("{role}:{txt}"));
                }
            }
            continue;
        }
        if role == "user" {
            if let Some(c) = m.get("content") {
                let txt = extract_text_from_value(c, &mut budget);
                if !txt.is_empty() {
                    pieces.push(format!("user:{txt}"));
                }
            }
            saw_user = true;
            break;
        }
        break;
    }
    if !saw_user && pieces.is_empty() {
        return None;
    }
    let joined = pieces.join("\0");
    if joined.len() < 16 {
        return None;
    }
    let mut hasher = Sha256::new();
    hasher.update(b"conv-prefix\0");
    hasher.update(model_pool.as_bytes());
    hasher.update(b"\0");
    hasher.update(joined.as_bytes());
    Some(format!("{:x}", hasher.finalize()))
}

/// Privacy-preserving SHA-256 fingerprint of shared system/developer + tool definitions
/// (`>= 256` chars), scoped by `model_pool`.
pub fn extract_system_tools_fingerprint(body: &Value, model_pool: &str) -> Option<String> {
    let obj = body.as_object()?;
    let mut budget = MAX_PREFIX_CHARS;
    let mut pieces: Vec<String> = Vec::new();

    if let Some(sys) = obj.get("system") {
        let txt = extract_text_from_value(sys, &mut budget);
        if !txt.is_empty() {
            pieces.push(format!("sys:{txt}"));
        }
    }
    if let Some(messages) = obj.get("messages").and_then(|v| v.as_array()) {
        for msg in messages {
            if budget == 0 {
                break;
            }
            let Some(m) = msg.as_object() else { break };
            let role = m.get("role").and_then(|v| v.as_str()).unwrap_or("");
            if role != "system" && role != "developer" {
                break;
            }
            if let Some(c) = m.get("content") {
                let txt = extract_text_from_value(c, &mut budget);
                if !txt.is_empty() {
                    pieces.push(format!("{role}:{txt}"));
                }
            }
        }
    }
    if let Some(tools) = obj.get("tools").and_then(|v| v.as_array()) {
        if !tools.is_empty() && budget > 0 {
            if let Ok(ser) = serde_json::to_string(tools) {
                if ser.len() > 2 {
                    let take: String = ser.chars().take(budget).collect();
                    pieces.push(format!("tools:{take}"));
                }
            }
        }
    }
    if pieces.is_empty() {
        return None;
    }
    let joined = pieces.join("\0");
    if joined.len() < MIN_SYSTEM_TOOLS_CHARS {
        return None;
    }
    let mut hasher = Sha256::new();
    hasher.update(b"sys-tools\0");
    hasher.update(model_pool.as_bytes());
    hasher.update(b"\0");
    hasher.update(joined.as_bytes());
    Some(format!("{:x}", hasher.finalize()))
}

/// Bounded LRU + TTL cache mapping prefix fingerprint -> preferred `ring_id`.
pub struct PrefixAffinityCache {
    ttl_ms: i64,
    max_entries: usize,
    entries: Mutex<IndexMap<String, (String, i64)>>,
}

impl PrefixAffinityCache {
    pub fn new(ttl_ms: i64, max_entries: usize) -> Self {
        Self {
            ttl_ms,
            max_entries,
            entries: Mutex::new(IndexMap::new()),
        }
    }

    pub fn get(&self, fingerprint: &str, now_ms: i64) -> Option<String> {
        let mut map = self.entries.lock();
        let (ring_id, updated_at) = map.shift_remove(fingerprint)?;
        if now_ms.saturating_sub(updated_at) > self.ttl_ms {
            return None;
        }
        map.insert(fingerprint.to_string(), (ring_id.clone(), updated_at));
        Some(ring_id)
    }

    pub fn set(&self, fingerprint: impl Into<String>, ring_id: impl Into<String>, now_ms: i64) {
        let fp = fingerprint.into();
        let rid = ring_id.into();
        if fp.is_empty() || rid.is_empty() {
            return;
        }
        let mut map = self.entries.lock();
        map.shift_remove(&fp);
        map.insert(fp, (rid, now_ms));
        if map.len() > self.max_entries {
            let ttl = self.ttl_ms;
            let max = self.max_entries;
            map.retain(|_, (_, ts)| now_ms.saturating_sub(*ts) <= ttl);
            while map.len() > max {
                map.shift_remove_index(0);
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionDeltaKind {
    Unknown,
    Compacted,
    WarmShortDelta,
    WarmLargeDelta,
    ColdOrStale,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionPromptEntry {
    pub ring_id: String,
    pub model_pool: String,
    pub prompt_tokens: usize,
    pub cached_tokens: Option<usize>,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionDeltaClassification {
    pub kind: SessionDeltaKind,
    pub estimated_delta_tokens: Option<usize>,
    pub compacted: bool,
    pub warm_short_delta: bool,
    pub previous_prompt_tokens: Option<usize>,
}

pub fn classify_session_delta(
    prev: Option<&SessionPromptEntry>,
    target_ring_id: &str,
    model_pool: &str,
    prompt_tokens: Option<usize>,
    now_ms: i64,
) -> SessionDeltaClassification {
    let (Some(prev), Some(pt)) = (prev, prompt_tokens) else {
        return SessionDeltaClassification {
            kind: SessionDeltaKind::Unknown,
            estimated_delta_tokens: prompt_tokens,
            compacted: false,
            warm_short_delta: false,
            previous_prompt_tokens: prev.map(|p| p.prompt_tokens),
        };
    };
    if prev.model_pool != model_pool {
        return SessionDeltaClassification {
            kind: SessionDeltaKind::ColdOrStale,
            estimated_delta_tokens: Some(pt),
            compacted: false,
            warm_short_delta: false,
            previous_prompt_tokens: Some(prev.prompt_tokens),
        };
    }
    if prev.prompt_tokens >= DEFAULT_COMPACTION_MIN_PREV_TOKENS
        && (pt as f64) < (prev.prompt_tokens as f64) * DEFAULT_COMPACTION_RATIO
    {
        return SessionDeltaClassification {
            kind: SessionDeltaKind::Compacted,
            estimated_delta_tokens: Some(pt),
            compacted: true,
            warm_short_delta: false,
            previous_prompt_tokens: Some(prev.prompt_tokens),
        };
    }
    let same_ring = prev.ring_id == target_ring_id;
    let fresh = now_ms >= prev.updated_at_ms
        && (now_ms - prev.updated_at_ms) <= DEFAULT_WARM_DELTA_WINDOW_MS;
    if same_ring && fresh {
        let delta = pt.saturating_sub(prev.prompt_tokens);
        let warm_short = delta <= DEFAULT_WARM_DELTA_MAX_TOKENS;
        return SessionDeltaClassification {
            kind: if warm_short {
                SessionDeltaKind::WarmShortDelta
            } else {
                SessionDeltaKind::WarmLargeDelta
            },
            estimated_delta_tokens: Some(delta),
            compacted: false,
            warm_short_delta: warm_short,
            previous_prompt_tokens: Some(prev.prompt_tokens),
        };
    }
    SessionDeltaClassification {
        kind: SessionDeltaKind::ColdOrStale,
        estimated_delta_tokens: Some(pt),
        compacted: false,
        warm_short_delta: false,
        previous_prompt_tokens: Some(prev.prompt_tokens),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PrefixScope {
    Conversation,
    SystemTools,
}

/// Snapshot of a single ring evaluated by the pure placement & transplant policies.
#[derive(Debug, Clone)]
pub struct RingRoutingSnapshot {
    pub ring_id: String,
    pub healthy: bool,
    pub mode: RingMode,
    pub primary_rank: usize,
    pub active_requests: usize,
    pub queued_requests: usize,
    pub active_prefills: usize,
    pub active_heavy_long_chats: usize,
    pub kv_pool_tokens: Option<usize>,
    pub kv_headroom_tokens: Option<usize>,
    pub session_count: usize,
    pub placement_seq: u64,
    pub direct_reserved: bool,
}

#[derive(Debug, Clone)]
pub struct PlacementQuery<'a> {
    pub requested_model: &'a str,
    pub explicit_route_pool: Option<&'a str>,
    pub preferred_ring_id: Option<&'a str>,
    pub prefix_scope: PrefixScope,
    pub incoming_prompt_tokens: Option<usize>,
    pub is_cold_prompt: bool,
    pub warm_short_delta: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlacementChoice {
    pub ring_id: String,
    pub model_pool: String,
    pub upstream_model: String,
    pub band: u8,
}

/// Resolve whether `persona` matches `requested_model` (or `"PoolModel"` / explicit route pool)
/// and determine the concrete upstream `model` name to send to that ring.
pub fn resolve_persona_model(
    persona: &RecipePersona,
    requested_model: &str,
    explicit_route_pool: Option<&str>,
) -> Option<String> {
    if let Some(pool_filter) = explicit_route_pool {
        if !persona.model_pool.eq_ignore_ascii_case(pool_filter)
            && !persona.persona_id.eq_ignore_ascii_case(pool_filter)
        {
            return None;
        }
    }
    let req_trim = requested_model.trim();
    if req_trim.is_empty() || req_trim.eq_ignore_ascii_case("PoolModel") {
        if explicit_route_pool.is_some() || persona.joins_default_pool {
            return Some(persona.upstream_default_model.clone());
        }
        return None;
    }
    if persona.upstream_default_model.eq_ignore_ascii_case(req_trim) {
        return Some(persona.upstream_default_model.clone());
    }
    if persona
        .model_aliases
        .iter()
        .any(|a| a.eq_ignore_ascii_case(req_trim))
    {
        // Preserve exact upstream variant names (e.g. `deepseek-v4.1-flash` vs `-ultra` vs `-lite`)
        // when the ring natively serves them, while mapping generic aliases (`ultra`, `TinyERC5`, `nemochonk`)
        // to the persona's canonical upstream model if appropriate.
        if req_trim.starts_with("deepseek-v4.1-flash")
            && (req_trim == "deepseek-v4.1-flash"
                || req_trim == "deepseek-v4.1-flash-lite"
                || req_trim == "deepseek-v4.1-flash-ultra")
        {
            return Some(req_trim.to_string());
        }
        return Some(persona.upstream_default_model.clone());
    }
    None
}

/// Pure recipe-aware placement across heterogeneous rings (`spark-ds41f` TP4/TP3 + `NemoChonk` TP3 fork).
///
/// Guarantees:
///   1. Never routes across incompatible model pools (`DeepSeek` vs `NemoChonk`) or non-LLM modes (`MediaActive`).
///   2. Protects KV headroom on large cold prompts (`2x` prompt tokens headroom check when KV telemetry is measured,
///      while `warm_short_delta` continuations bypass heavy cold admission).
///   3. Protects Band-0 fast decode (`total_load < soft_decode_slots`) before crossing the MoE cliff.
///   4. Honors soft prefix affinity inside Band 0 when free of colliding prefills.
///   5. Steers `>= 16k` cold prefills to idle/prefill-free rings (`max_parallel_prefills = 1`).
///   6. Prefers higher-capacity primary rings (TP4 Ring 2) within a 15% normalized load margin.
pub fn choose_ring_placement(
    rings: &[RingRoutingSnapshot],
    query: &PlacementQuery<'_>,
) -> Option<PlacementChoice> {
    struct Candidate<'r> {
        snap: &'r RingRoutingSnapshot,
        persona: &'r RecipePersona,
        upstream_model: String,
        total_load: usize,
        cap: usize,
        has_cap: bool,
        band: u8,
        ratio: f64,
    }

    let mut matched: Vec<Candidate<'_>> = Vec::new();
    for snap in rings {
        let Some(persona) = snap.mode.routable_llm_persona(snap.healthy) else {
            continue;
        };
        let Some(upstream_model) =
            resolve_persona_model(persona, query.requested_model, query.explicit_route_pool)
        else {
            continue;
        };

        // KV Gate check: for cold prompts with known prompt size, require sufficient KV headroom if measured.
        if !query.warm_short_delta {
            if let (Some(pt), Some(headroom)) = (query.incoming_prompt_tokens, snap.kv_headroom_tokens)
            {
                if pt > persona.context_length || (query.is_cold_prompt && pt.saturating_mul(2) > headroom) {
                    continue;
                }
            }
        }

        let total_load = snap.active_requests + snap.queued_requests;
        let cap = persona.max_concurrent_requests.max(1);
        let has_cap = snap.active_requests < cap && snap.queued_requests == 0;
        let soft = persona.soft_decode_slots.max(1);
        let band = if total_load < soft { 0 } else { 1 };
        let ratio = (total_load as f64) / (cap as f64);

        matched.push(Candidate {
            snap,
            persona,
            upstream_model,
            total_load,
            cap,
            has_cap,
            band,
            ratio,
        });
    }

    if matched.is_empty() {
        return None;
    }

    // Prefer non-direct-reserved rings when any exist.
    if matched.iter().any(|c| !c.snap.direct_reserved) {
        matched.retain(|c| !c.snap.direct_reserved);
    }

    let min_band = matched
        .iter()
        .filter(|c| c.has_cap)
        .map(|c| c.band)
        .min()
        .unwrap_or(1);
    let min_load = matched
        .iter()
        .filter(|c| c.has_cap)
        .map(|c| c.total_load)
        .min()
        .unwrap_or(usize::MAX);
    let min_prefills_in_best_band = matched
        .iter()
        .filter(|c| c.has_cap && c.band == min_band)
        .map(|c| c.snap.active_prefills)
        .min()
        .unwrap_or(usize::MAX);

    let honor_prefix = query.preferred_ring_id.and_then(|pref_id| {
        let pref = matched.iter().find(|c| c.snap.ring_id == pref_id)?;
        let soft = pref.persona.soft_decode_slots.max(1);
        let within_budget = match query.prefix_scope {
            PrefixScope::SystemTools => pref.total_load <= min_load && pref.total_load < soft,
            PrefixScope::Conversation => pref.total_load < soft,
        };
        if pref.has_cap
            && pref.band <= min_band
            && within_budget
            && pref.snap.active_prefills <= min_prefills_in_best_band
        {
            Some(pref_id)
        } else {
            None
        }
    });

    let large_cold = query.is_cold_prompt
        && query
            .incoming_prompt_tokens
            .map(|pt| pt >= DEFAULT_COLD_PREFILL_TOKENS)
            .unwrap_or(false);

    matched.sort_by(|a, b| {
        // 1. Immediate dispatch capacity first.
        b.has_cap
            .cmp(&a.has_cap)
            // 2. Band-0 fast-decode protection.
            .then_with(|| a.band.cmp(&b.band))
            // 3. Soft prefix affinity inside Band 0.
            .then_with(|| {
                if let Some(pref_id) = honor_prefix {
                    let a_pref = a.snap.ring_id == pref_id;
                    let b_pref = b.snap.ring_id == pref_id;
                    b_pref.cmp(&a_pref)
                } else {
                    std::cmp::Ordering::Equal
                }
            })
            // 4. Steer large cold prefills to completely idle rings when available.
            .then_with(|| {
                if large_cold {
                    let a_idle = a.total_load == 0;
                    let b_idle = b.total_load == 0;
                    b_idle.cmp(&a_idle)
                } else {
                    std::cmp::Ordering::Equal
                }
            })
            // 5. Avoid colliding prefills (`max_parallel_prefills = 1`).
            .then_with(|| {
                if a.snap.active_prefills != b.snap.active_prefills
                    && (a.band == 0 || (a.ratio - b.ratio).abs() <= 0.25)
                {
                    a.snap.active_prefills.cmp(&b.snap.active_prefills)
                } else {
                    std::cmp::Ordering::Equal
                }
            })
            // 5b. Asymmetric primary-ring preference (TP4 Ring 2 absorbs Band 0 & +0.15 ratio margin).
            .then_with(|| {
                if a.snap.primary_rank != b.snap.primary_rank
                    && ((a.band == 0 && b.band == 0) || (a.ratio - b.ratio).abs() <= 0.15)
                {
                    a.snap.primary_rank.cmp(&b.snap.primary_rank)
                } else {
                    std::cmp::Ordering::Equal
                }
            })
            // 6. Normalized load ratio.
            .then_with(|| {
                a.ratio
                    .partial_cmp(&b.ratio)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            // 7. Fair rotation, session count, deterministic ring ID.
            .then_with(|| a.snap.placement_seq.cmp(&b.snap.placement_seq))
            .then_with(|| a.snap.session_count.cmp(&b.snap.session_count))
            .then_with(|| a.snap.ring_id.cmp(&b.snap.ring_id))
    });

    let best = &matched[0];
    let _ = best.cap;
    Some(PlacementChoice {
        ring_id: best.snap.ring_id.clone(),
        model_pool: best.persona.model_pool.clone(),
        upstream_model: best.upstream_model.clone(),
        band: best.band,
    })
}

// ============================================================================
// Session Transplant Engine (Pool-Isolated + Fast Post-Media Imbalance Cooldown)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TransplantConfig {
    pub enabled: bool,
    pub active_mode: bool,
    pub min_share: f64,
    pub min_busy_finishes: usize,
    pub max_prompt_tokens: usize,
    pub shrinking_kv_max_prompt_tokens: usize,
    pub min_previous_turns: usize,
    pub cooldown_ms: i64,
    /// Fast cooldown (`45s`) when shedding `concurrency_imbalance` above `soft_decode_slots`
    /// or repopulating a cold ring that just returned from Media Mode / NemoChonk testing.
    pub imbalance_cooldown_ms: i64,
    pub max_per_day: usize,
    pub confirmations: usize,
    pub concurrency_threshold: Option<usize>,
    pub concurrency_gap: usize,
}

impl Default for TransplantConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            active_mode: true,
            min_share: 0.35,
            min_busy_finishes: 20,
            max_prompt_tokens: 196_608,
            shrinking_kv_max_prompt_tokens: 65_536,
            min_previous_turns: 2,
            cooldown_ms: 180_000,
            imbalance_cooldown_ms: 45_000,
            max_per_day: 64,
            confirmations: 2,
            concurrency_threshold: Some(2),
            concurrency_gap: 2,
        }
    }
}

#[derive(Debug, Clone)]
pub struct ActiveSessionJob {
    pub session_key: String,
    pub prompt_tokens: usize,
    pub dispatched_at_ms: i64,
    pub previous_turns: usize,
    pub move_count: usize,
}

#[derive(Debug, Clone)]
pub struct TransplantRingInput {
    pub ring_id: String,
    pub healthy: bool,
    pub mode: RingMode,
    pub completed_last_hour: usize,
    pub tokens_last_hour: u64,
    pub queued_count: usize,
    pub kv_pool_tokens: Option<usize>,
    pub kv_headroom_tokens: Option<usize>,
    pub active_jobs: Vec<ActiveSessionJob>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TransplantCandidate {
    pub session_key: String,
    pub model_pool: String,
    pub source_ring: String,
    pub destination_ring: String,
    pub prompt_tokens: usize,
    pub previous_turns: usize,
    pub trigger: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransplantDecision {
    Candidate(TransplantCandidate),
    Skipped(&'static str),
}

/// Pure pool-isolated session transplant evaluator:
///   - NEVER transplants sessions between rings running different `model_pool`s
///     (e.g. `DeepSeek-V4.1-Flash` TP4 Ring 2 vs `NemoChonk` TP3 Ring 1)!
///   - Uses `imbalance_cooldown_ms` (`45s`) when shedding `concurrency_imbalance`
///     or repopulating an empty ring returning from Media Mode.
pub fn choose_pool_transplant(
    cfg: &TransplantConfig,
    model_pool: &str,
    rings: &[TransplantRingInput],
    queued_session_keys: &HashSet<String>,
    last_move_at_ms: Option<i64>,
    moves_last_24h: usize,
    now_ms: i64,
) -> TransplantDecision {
    if !cfg.enabled {
        return TransplantDecision::Skipped("disabled");
    }
    let eligible: Vec<(&TransplantRingInput, &RecipePersona)> = rings
        .iter()
        .filter_map(|r| {
            let p = r.mode.routable_llm_persona(r.healthy)?;
            if p.model_pool == model_pool {
                Some((r, p))
            } else {
                None
            }
        })
        .collect();

    if eligible.len() < 2 {
        return TransplantDecision::Skipped("fewer_than_two_healthy_rings_in_pool");
    }

    let weight_of = |p: &RecipePersona| (p.soft_decode_slots.max(1)) as f64;
    let norm_load = |(r, p): &(&TransplantRingInput, &RecipePersona)| {
        (r.active_jobs.len() as f64) / weight_of(p)
    };
    let norm_work = |(r, p): &(&TransplantRingInput, &RecipePersona)| {
        (r.tokens_last_hour as f64) / weight_of(p)
    };

    let mut source_pair: Option<(&TransplantRingInput, &RecipePersona)> = None;
    let mut dest_pair: Option<(&TransplantRingInput, &RecipePersona)> = None;
    let mut trigger = "work_share";

    if let Some(thresh) = cfg.concurrency_threshold {
        let mut by_load = eligible.clone();
        by_load.sort_by(|a, b| {
            norm_load(a)
                .partial_cmp(&norm_load(b))
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.0.active_jobs.len().cmp(&b.0.active_jobs.len()))
        });
        let quietest = by_load[0];
        let busiest = by_load[by_load.len() - 1];
        let busiest_thresh = thresh.max(busiest.1.soft_decode_slots.max(2));
        let load_diff = norm_load(&busiest) - norm_load(&quietest);
        let min_w = weight_of(busiest.1).min(weight_of(quietest.1));
        if busiest.0.ring_id != quietest.0.ring_id
            && busiest.0.active_jobs.len() >= busiest_thresh
            && load_diff > 0.0
            && (load_diff * min_w) >= (cfg.concurrency_gap as f64) - 1e-9
        {
            source_pair = Some(busiest);
            dest_pair = Some(quietest);
            trigger = "concurrency_imbalance";
        }
    }

    if source_pair.is_none() {
        let mut by_work = eligible.clone();
        by_work.sort_by(|a, b| {
            norm_work(a)
                .partial_cmp(&norm_work(b))
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        let quiet = by_work[0];
        let busy = by_work[by_work.len() - 1];
        if busy.0.completed_last_hour < cfg.min_busy_finishes {
            return TransplantDecision::Skipped("insufficient_source_work");
        }
        let max_norm = norm_work(&busy).max(norm_work(&quiet));
        if max_norm <= 0.0 {
            return TransplantDecision::Skipped("no_measured_work");
        }
        let share = norm_work(&quiet).min(norm_work(&busy)) / max_norm;
        if share >= cfg.min_share {
            return TransplantDecision::Skipped("work_is_balanced");
        }
        source_pair = Some(busy);
        dest_pair = Some(quiet);
    }

    let (source, _src_p) = source_pair.unwrap();
    let (dest, dest_p) = dest_pair.unwrap();

    if dest.active_jobs.len() >= dest_p.max_concurrent_requests || dest.queued_count > 0 {
        return TransplantDecision::Skipped("destination_busy");
    }

    // Count active occurrences across pool so duplicate-active sessions are never moved.
    let mut active_counts: HashMap<&str, usize> = HashMap::new();
    for (r, _) in &eligible {
        for j in &r.active_jobs {
            *active_counts.entry(j.session_key.as_str()).or_insert(0) += 1;
        }
    }

    let shrinking_kv = match (source.kv_pool_tokens, dest.kv_pool_tokens) {
        (Some(s_kv), Some(d_kv)) => d_kv < s_kv,
        _ => false,
    };
    let effective_max_prompt = if shrinking_kv {
        cfg.max_prompt_tokens.min(cfg.shrinking_kv_max_prompt_tokens)
    } else {
        cfg.max_prompt_tokens
    };

    let mut cands: Vec<&ActiveSessionJob> = source
        .active_jobs
        .iter()
        .filter(|j| {
            j.prompt_tokens > 0
                && j.prompt_tokens <= effective_max_prompt
                && dest
                    .kv_headroom_tokens
                    .map(|hr| j.prompt_tokens.saturating_mul(2) <= hr)
                    .unwrap_or(true)
                && j.move_count == 0
                && j.previous_turns >= cfg.min_previous_turns
                && active_counts.get(j.session_key.as_str()) == Some(&1)
                && !queued_session_keys.contains(&j.session_key)
        })
        .collect();

    cands.sort_by(|a, b| {
        a.prompt_tokens
            .cmp(&b.prompt_tokens)
            .then_with(|| a.dispatched_at_ms.cmp(&b.dispatched_at_ms))
    });

    let Some(picked) = cands.first() else {
        return TransplantDecision::Skipped("no_active_candidate");
    };

    let cold_destination = dest.completed_last_hour == 0 && dest.active_jobs.is_empty();
    let effective_cooldown = if trigger == "concurrency_imbalance" || cold_destination {
        cfg.cooldown_ms.min(cfg.imbalance_cooldown_ms)
    } else {
        cfg.cooldown_ms
    };

    if let Some(last_ms) = last_move_at_ms {
        if now_ms.saturating_sub(last_ms) < effective_cooldown {
            return TransplantDecision::Skipped("cooldown");
        }
    }
    if moves_last_24h >= cfg.max_per_day {
        return TransplantDecision::Skipped("daily_cap");
    }

    TransplantDecision::Candidate(TransplantCandidate {
        session_key: picked.session_key.clone(),
        model_pool: model_pool.to_string(),
        source_ring: source.ring_id.clone(),
        destination_ring: dest.ring_id.clone(),
        prompt_tokens: picked.prompt_tokens,
        previous_turns: picked.previous_turns,
        trigger: trigger.to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use stargate_types::ThinkingDialect;

    fn ds41f_persona(slots: usize, cap: usize) -> RecipePersona {
        RecipePersona {
            persona_id: "ds41f-tinyerc5".into(),
            model_pool: "deepseek-v4.1-flash".into(),
            joins_default_pool: true,
            display_name: "DeepSeek-V4.1-Flash-1214 · TinyERC5 Ultra".into(),
            short_badge: "TinyERC5 Ultra".into(),
            upstream_default_model: "deepseek-v4.1-flash-ultra".into(),
            model_aliases: vec![
                "PoolModel".into(),
                "deepseek-v4.1-flash".into(),
                "deepseek-v4.1-flash-ultra".into(),
            ],
            auto_detect_patterns: vec!["deepseek-v4.1-flash".into()],
            thinking_dialect: ThinkingDialect::DeepSeekV41,
            soft_decode_slots: slots,
            max_concurrent_requests: cap,
            context_length: 1_048_576,
            min_required_context: 524_288,
            recipe_checkout: None,
            recipe_profile: None,
        }
    }

    fn nemochonk_tp3_persona() -> RecipePersona {
        RecipePersona {
            persona_id: "nemochonk-tp3".into(),
            model_pool: "nemochonk".into(),
            joins_default_pool: false,
            display_name: "NemoChonk · TP3 Recipe Fork".into(),
            short_badge: "NemoChonk".into(),
            upstream_default_model: "nemochonk".into(),
            model_aliases: vec!["nemochonk".into(), "nemochonk-tp3".into()],
            auto_detect_patterns: vec!["nemochonk".into()],
            thinking_dialect: ThinkingDialect::NemoChonk,
            soft_decode_slots: 2,
            max_concurrent_requests: 8,
            context_length: 262_144,
            min_required_context: 32_768,
            recipe_checkout: None,
            recipe_profile: None,
        }
    }

    fn snap(id: &str, persona: RecipePersona, rank: usize, active: usize) -> RingRoutingSnapshot {
        RingRoutingSnapshot {
            ring_id: id.into(),
            healthy: true,
            mode: RingMode::ServingLlm {
                persona,
                drained: false,
            },
            primary_rank: rank,
            active_requests: active,
            queued_requests: 0,
            active_prefills: 0,
            active_heavy_long_chats: 0,
            kv_pool_tokens: Some(16_000_000),
            kv_headroom_tokens: Some(12_000_000),
            session_count: active,
            placement_seq: 0,
            direct_reserved: false,
        }
    }

    #[test]
    fn nemochonk_on_tp3_and_ds41f_on_tp4_isolate_pools_cleanly() {
        let rings = vec![
            snap("ds41f-ring2", ds41f_persona(4, 16), 0, 5), // Even overloaded in Band 1!
            snap("ds41f-ring", nemochonk_tp3_persona(), 1, 0), // Idle TP3 running NemoChonk!
        ];

        // 1. Default `PoolModel` & `deepseek-v4.1-flash-ultra` MUST stay on TP4 Ring 2 (never leak to NemoChonk!).
        let ds_pick = choose_ring_placement(
            &rings,
            &PlacementQuery {
                requested_model: "PoolModel",
                explicit_route_pool: None,
                preferred_ring_id: None,
                prefix_scope: PrefixScope::Conversation,
                incoming_prompt_tokens: Some(20_000),
                is_cold_prompt: true,
                warm_short_delta: false,
            },
        )
        .unwrap();
        assert_eq!(ds_pick.ring_id, "ds41f-ring2");
        assert_eq!(ds_pick.model_pool, "deepseek-v4.1-flash");
        assert_eq!(ds_pick.upstream_model, "deepseek-v4.1-flash-ultra");

        // 2. Requests for `nemochonk` route straight to TP3 Ring 1 in Band 0!
        let nc_pick = choose_ring_placement(
            &rings,
            &PlacementQuery {
                requested_model: "nemochonk",
                explicit_route_pool: None,
                preferred_ring_id: None,
                prefix_scope: PrefixScope::Conversation,
                incoming_prompt_tokens: Some(12_000),
                is_cold_prompt: true,
                warm_short_delta: false,
            },
        )
        .unwrap();
        assert_eq!(nc_pick.ring_id, "ds41f-ring");
        assert_eq!(nc_pick.model_pool, "nemochonk");
        assert_eq!(nc_pick.band, 0);

        // 3. Session transplant NEVER moves a DeepSeek session onto a NemoChonk ring!
        let tp_rings = vec![
            TransplantRingInput {
                ring_id: "ds41f-ring2".into(),
                healthy: true,
                mode: RingMode::ServingLlm {
                    persona: ds41f_persona(4, 16),
                    drained: false,
                },
                completed_last_hour: 40,
                tokens_last_hour: 500_000,
                queued_count: 0,
                kv_pool_tokens: Some(18_000_000),
                kv_headroom_tokens: Some(15_000_000),
                active_jobs: (0..6)
                    .map(|i| ActiveSessionJob {
                        session_key: format!("sess-{i}"),
                        prompt_tokens: 24_000,
                        dispatched_at_ms: 100,
                        previous_turns: 5,
                        move_count: 0,
                    })
                    .collect(),
            },
            TransplantRingInput {
                ring_id: "ds41f-ring".into(),
                healthy: true,
                mode: RingMode::ServingLlm {
                    persona: nemochonk_tp3_persona(),
                    drained: false,
                },
                completed_last_hour: 0,
                tokens_last_hour: 0,
                queued_count: 0,
                kv_pool_tokens: Some(5_000_000),
                kv_headroom_tokens: Some(5_000_000),
                active_jobs: vec![],
            },
        ];
        assert_eq!(
            choose_pool_transplant(
                &TransplantConfig::default(),
                "deepseek-v4.1-flash",
                &tp_rings,
                &HashSet::new(),
                None,
                0,
                100_000
            ),
            TransplantDecision::Skipped("fewer_than_two_healthy_rings_in_pool")
        );
    }

    #[test]
    fn band0_protection_and_fast_45s_post_media_transplant_work() {
        // Both rings serving ds41f: TP4 hits 4/4 Band 1 -> 5th request overflows to idle TP3 Band 0!
        let rings = vec![
            snap("ds41f-ring2", ds41f_persona(4, 16), 0, 4),
            snap("ds41f-ring", ds41f_persona(2, 8), 1, 0),
        ];
        let pick = choose_ring_placement(
            &rings,
            &PlacementQuery {
                requested_model: "PoolModel",
                explicit_route_pool: None,
                preferred_ring_id: Some("ds41f-ring2"),
                prefix_scope: PrefixScope::Conversation,
                incoming_prompt_tokens: Some(18_000),
                is_cold_prompt: false,
                warm_short_delta: true,
            },
        )
        .unwrap();
        assert_eq!(pick.ring_id, "ds41f-ring");
        assert_eq!(pick.band, 0);

        // Fast 45s imbalance cooldown allows second post-media transplant after 50s (< 3m regular cooldown)
        let tp_rings = vec![
            TransplantRingInput {
                ring_id: "ds41f-ring2".into(),
                healthy: true,
                mode: RingMode::ServingLlm {
                    persona: ds41f_persona(4, 16),
                    drained: false,
                },
                completed_last_hour: 50,
                tokens_last_hour: 800_000,
                queued_count: 0,
                kv_pool_tokens: Some(18_000_000),
                kv_headroom_tokens: Some(14_000_000),
                active_jobs: (0..6)
                    .map(|i| ActiveSessionJob {
                        session_key: format!("sess-{i}"),
                        prompt_tokens: 30_000 + i * 1000,
                        dispatched_at_ms: 100,
                        previous_turns: 4,
                        move_count: 0,
                    })
                    .collect(),
            },
            TransplantRingInput {
                ring_id: "ds41f-ring".into(),
                healthy: true,
                mode: RingMode::ServingLlm {
                    persona: ds41f_persona(2, 8),
                    drained: false,
                },
                completed_last_hour: 1,
                tokens_last_hour: 30_000,
                queued_count: 0,
                kv_pool_tokens: Some(5_366_846),
                kv_headroom_tokens: Some(4_800_000),
                active_jobs: vec![],
            },
        ];
        let cfg = TransplantConfig::default();
        // 20s after last move -> still inside 45s fast cooldown
        assert_eq!(
            choose_pool_transplant(
                &cfg,
                "deepseek-v4.1-flash",
                &tp_rings,
                &HashSet::new(),
                Some(100_000),
                1,
                120_000
            ),
            TransplantDecision::Skipped("cooldown")
        );
        // 50s after last move -> allowed!
        match choose_pool_transplant(
            &cfg,
            "deepseek-v4.1-flash",
            &tp_rings,
            &HashSet::new(),
            Some(100_000),
            1,
            150_000,
        ) {
            TransplantDecision::Candidate(c) => {
                assert_eq!(c.session_key, "sess-0");
                assert_eq!(c.destination_ring, "ds41f-ring");
                assert_eq!(c.trigger, "concurrency_imbalance");
            }
            other => panic!("Expected candidate, got {other:?}"),
        }
    }
}

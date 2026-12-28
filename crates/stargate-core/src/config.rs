//! Configuration loader & atomic durable state store for `stargate-core`.
//!
//! Seamlessly loads existing `~/DSG/config.local.json`, `~/DSG/runtime/rings.json`,
//! and `~/DSG/runtime/affinity.json` (plus optional clean `stargate.toml`), automatically:
//!   - Stripping dead legacy `GLM-5.3` / `oMLX` / `m3-studio` ghost workers while preserving
//!     active Spark rings (`ds41f-ring2` TP4 + `ds41f-ring` TP3) and all active session affinities!
//!   - Pre-wiring first-class `RecipePersona` definitions for BOTH `spark-ds41f` (`TinyERC5 Ultra`,
//!     `joins_default_pool = true`) AND `NemoChonk` (`nemochonk-tp3`, `joins_default_pool = false`)!
//!   - Persisting `affinity.json` atomically (`temp + fsync + rename`, `0600`) without `.bak` bloat.

use anyhow::{Context, Result};
use indexmap::IndexMap;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use stargate_router::{
    protocol::{KvGateSettings, LongChatSettings},
    TransplantConfig,
};
use stargate_types::{RecipePersona, RingTopology};
use std::collections::HashMap;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HardwareWorkerConfig {
    pub id: String,
    pub adapter: String,
    pub ssh: Option<String>,
    pub max_mhz: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RingWorkerDefinition {
    pub id: String,
    pub label: String,
    pub shape: String,
    pub topology: RingTopology,
    pub url: String,
    pub ssh: Option<String>,
    pub remote_port: Option<u16>,
    pub primary_rank: usize,
    pub soft_decode_slots: usize,
    pub max_concurrent_requests: usize,
    pub context_length: usize,
    pub kv_gate: KvGateSettings,
    pub long_chat: LongChatSettings,
    pub physical_machines: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StargateConfig {
    pub door_host: String,
    pub door_port: u16,
    pub core_port: u16,
    pub dashboard_port: u16,
    pub studio_port: u16,
    pub api_key: String,
    pub default_model: String,
    pub pool_context_length: usize,
    pub state_file: PathBuf,
    pub rings_file: PathBuf,
    pub control_socket: PathBuf,
    pub door_control_socket: PathBuf,
    pub ui_assets_dir: PathBuf,
    pub genie_priority_key: Option<String>,
    pub conversation_turns: usize,
    pub conversation_turn_idle_ms: u64,
    pub request_timeout_ms: u64,
    pub queue_timeout_ms: u64,
    pub first_byte_timeout_ms: u64,
    pub stream_idle_timeout_ms: u64,
    pub max_inference_body_bytes: usize,
    pub max_queued_per_node: usize,
    pub health_timeout_ms: u64,
    pub clock_ceiling_mhz: Option<u32>,
    pub hardware_interval_ms: u64,
    pub hardware_enabled: bool,
    pub hardware_workers: Vec<HardwareWorkerConfig>,
    pub transplant: TransplantConfig,
    pub rings: Vec<RingWorkerDefinition>,
    pub persona_catalog: Vec<RecipePersona>,
    pub raw_rings_metadata: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AffinitySessionRecord {
    pub node: String,
    pub assigned_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub moved_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub moved_from: Option<String>,
    #[serde(default, skip_serializing_if = "is_zero_u32")]
    pub move_count: u32,
}

fn is_zero_u32(v: &u32) -> bool {
    *v == 0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuarantineRecord {
    pub reason: String,
    pub request_id: String,
    pub at: String,
}

/// Clean durable state compatible with `runtime/affinity.json` (`version: 1`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DurableAffinityData {
    pub version: u32,
    #[serde(default)]
    pub sessions: IndexMap<String, AffinitySessionRecord>,
    #[serde(default)]
    pub workers: Vec<Value>,
    #[serde(default)]
    pub drained: HashMap<String, bool>,
    #[serde(default)]
    pub archived: HashMap<String, bool>,
    #[serde(default)]
    pub quarantined: HashMap<String, QuarantineRecord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pool_context_length: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_turns: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queue_timeout_ms: Option<u64>,
    #[serde(default)]
    pub direct_reserve_enabled: bool,
    /// Optional explicit per-ring persona pin (`"ds41f-ultra"`, `"nemochonk-tp3"`, or omitted for `"auto"`).
    #[serde(default)]
    pub pinned_personas: HashMap<String, String>,
    /// Preserved opaque fields (`agent_control`, `operator_actions`, `operator_action_heads`) for CLI compatibility.
    #[serde(flatten)]
    pub extra: IndexMap<String, Value>,
}

impl Default for DurableAffinityData {
    fn default() -> Self {
        Self {
            version: 1,
            sessions: IndexMap::new(),
            workers: Vec::new(),
            drained: HashMap::new(),
            archived: HashMap::new(),
            quarantined: HashMap::new(),
            pool_context_length: Some(524_288),
            conversation_turns: None,
            queue_timeout_ms: None,
            direct_reserve_enabled: false,
            pinned_personas: HashMap::new(),
            extra: IndexMap::new(),
        }
    }
}

pub struct AffinityStore {
    path: PathBuf,
    data: Mutex<DurableAffinityData>,
}

impl AffinityStore {
    pub fn load_or_default(path: impl Into<PathBuf>) -> Result<Self> {
        let path = path.into();
        let mut data: DurableAffinityData = if path.exists() {
            let bytes = std::fs::read(&path)
                .with_context(|| format!("Failed to read state file {}", path.display()))?;
            serde_json::from_slice(&bytes)
                .with_context(|| format!("Invalid JSON in state file {}", path.display()))?
        } else {
            DurableAffinityData::default()
        };
        // Purge dead legacy September `recovery` / `mia-sparks34` quarantine ghosts from memory
        // so `stargate-rs` starts lean and clean without stale `GLM`/`oMLX` baggage!
        data.extra.shift_remove("recovery");
        data.extra.shift_remove("pair_recovery_enrollments");
        data.extra.shift_remove("omlx_recovery_enrollments");
        data.quarantined
            .retain(|k, _| k.starts_with("ds41f-ring") || k.starts_with("nemochonk"));

        Ok(Self {
            path,
            data: Mutex::new(data),
        })
    }

    pub fn snapshot(&self) -> DurableAffinityData {
        self.data.lock().clone()
    }

    pub fn get_session(&self, key: &str) -> Option<AffinitySessionRecord> {
        self.data.lock().sessions.get(key).cloned()
    }

    pub fn count_sessions_for(&self, ring_id: &str) -> usize {
        self.data
            .lock()
            .sessions
            .values()
            .filter(|s| s.node == ring_id)
            .count()
    }

    pub fn assign_session(&self, key: &str, ring_id: &str, now_iso: &str) -> Result<()> {
        let mut guard = self.data.lock();
        if let Some(existing) = guard.sessions.get(key) {
            if existing.node == ring_id {
                return Ok(());
            }
        }
        let prev = guard.sessions.get(key).cloned();
        let rec = AffinitySessionRecord {
            node: ring_id.to_string(),
            assigned_at: now_iso.to_string(),
            moved_at: prev.as_ref().and_then(|p| p.moved_at.clone()),
            moved_from: prev.as_ref().and_then(|p| p.moved_from.clone()),
            move_count: prev.as_ref().map(|p| p.move_count).unwrap_or(0),
        };
        guard.sessions.insert(key.to_string(), rec);
        Self::write_atomic(&self.path, &guard)
    }

    pub fn transplant_session(
        &self,
        key: &str,
        from_ring: &str,
        to_ring: &str,
        now_iso: &str,
    ) -> Result<bool> {
        let mut guard = self.data.lock();
        let Some(cur) = guard.sessions.get(key).cloned() else {
            return Ok(false);
        };
        if cur.node != from_ring {
            return Ok(false);
        }
        guard.sessions.insert(
            key.to_string(),
            AffinitySessionRecord {
                node: to_ring.to_string(),
                assigned_at: now_iso.to_string(),
                moved_at: Some(now_iso.to_string()),
                moved_from: Some(from_ring.to_string()),
                move_count: cur.move_count.saturating_add(1),
            },
        );
        Self::write_atomic(&self.path, &guard)?;
        Ok(true)
    }

    pub fn mutate<F>(&self, f: F) -> Result<DurableAffinityData>
    where
        F: FnOnce(&mut DurableAffinityData),
    {
        let mut guard = self.data.lock();
        f(&mut guard);
        Self::write_atomic(&self.path, &guard)?;
        Ok(guard.clone())
    }

    fn write_atomic(path: &Path, data: &DurableAffinityData) -> Result<()> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let parent = path.parent().unwrap_or_else(|| Path::new("."));
        let tmp_path = parent.join(format!(".affinity.{}.tmp", Uuid::new_v4()));
        let bytes = serde_json::to_vec(data)?;
        {
            let mut opts = OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut file = opts.open(&tmp_path)?;
            file.write_all(&bytes)?;
            file.write_all(b"\n")?;
            file.sync_all()?;
        }
        std::fs::rename(&tmp_path, path)?;
        Ok(())
    }
}

fn is_legacy_dead_worker(id: &str) -> bool {
    let l = id.to_ascii_lowercase();
    l.starts_with("glm") || l.contains("omlx") || l == "m3-studio" || l.starts_with("mia-")
}

impl StargateConfig {
    /// Load directly from a DSG `config.local.json` file (plus sibling `runtime/rings.json`
    /// and `runtime/affinity.json`), producing a clean, zero-cruft `StargateConfig`.
    pub fn load_from_dsg_json(config_path: &Path) -> Result<Self> {
        let base_dir = config_path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."));
        let raw_bytes = std::fs::read(config_path)
            .with_context(|| format!("Failed to read {}", config_path.display()))?;
        let cfg: Value = serde_json::from_slice(&raw_bytes)?;

        let resolve_path = |raw: Option<&str>, fallback: &str| -> PathBuf {
            let p = PathBuf::from(raw.unwrap_or(fallback));
            if p.is_absolute() {
                p
            } else {
                base_dir.join(p)
            }
        };

        let state_file = resolve_path(
            cfg.get("state_file").and_then(|v| v.as_str()),
            "runtime/affinity.json",
        );
        let runtime_dir = state_file
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| base_dir.join("runtime"));
        let rings_file = cfg
            .get("rings_file")
            .and_then(|v| v.as_str())
            .map(|s| resolve_path(Some(s), "runtime/rings.json"))
            .unwrap_or_else(|| runtime_dir.join("rings.json"));
        let control_socket = resolve_path(
            cfg.get("control_socket").and_then(|v| v.as_str()),
            "runtime/control.sock",
        );
        let door_control_socket = resolve_path(
            cfg.get("continuity_door")
                .and_then(|d| d.get("control_socket"))
                .and_then(|v| v.as_str()),
            "runtime/continuity-door.sock",
        );
        let top_ui = base_dir.join("ui");
        let ui_assets_dir = if top_ui.exists() {
            top_ui
        } else {
            base_dir.join("ds4-gateway").join("ui")
        };

        let raw_rings_metadata: Value = if rings_file.exists() {
            serde_json::from_slice(&std::fs::read(&rings_file)?).unwrap_or_else(|_| json!({}))
        } else {
            json!({})
        };

        let affinity_raw: Value = if state_file.exists() {
            serde_json::from_slice(&std::fs::read(&state_file)?).unwrap_or_else(|_| json!({}))
        } else {
            json!({})
        };

        let soft_by_worker = cfg
            .get("recipe_soft_decode_slots_by_worker")
            .and_then(|v| v.as_object());
        let default_soft = cfg
            .get("recipe_soft_decode_slots")
            .and_then(|v| v.as_u64())
            .unwrap_or(2) as usize;
        let primary_workers: Vec<String> = cfg
            .get("recipe_primary_workers")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_else(|| vec!["ds41f-ring2".into()]);

        let machine_groups = cfg.get("machine_groups").and_then(|v| v.as_object());

        // Merge saved `affinity.json` workers with `rings.json` metadata, dropping dead `glm`/`omlx` nodes!
        let worker_sources: Vec<Value> = affinity_raw
            .get("workers")
            .and_then(|v| v.as_array())
            .filter(|a| !a.is_empty())
            .cloned()
            .unwrap_or_else(|| {
                cfg.get("nodes")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default()
            });

        let ring_meta_map: HashMap<String, &Value> = raw_rings_metadata
            .get("rings")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|r| Some((r.get("id")?.as_str()?.to_string(), r)))
                    .collect()
            })
            .unwrap_or_default();

        let mut rings = Vec::new();
        for w in &worker_sources {
            let Some(id) = w.get("id").and_then(|v| v.as_str()) else {
                continue;
            };
            if is_legacy_dead_worker(id) {
                continue;
            }
            let rmeta = ring_meta_map.get(id).copied();
            let label = rmeta
                .and_then(|r| r.get("label"))
                .and_then(|v| v.as_str())
                .unwrap_or(id)
                .to_string();
            let shape = rmeta
                .and_then(|r| r.get("shape"))
                .and_then(|v| v.as_str())
                .unwrap_or(if id.contains("ring2") {
                    "tp4-ring"
                } else {
                    "tp3-triangle"
                })
                .to_string();
            let topology = RingTopology::from_shape(&shape);
            let soft_slots = soft_by_worker
                .and_then(|m| m.get(id))
                .and_then(|v| v.as_u64())
                .map(|n| n as usize)
                .unwrap_or_else(|| topology.default_soft_decode_slots().max(default_soft));
            let max_conc = w
                .get("max_concurrent_requests")
                .and_then(|v| v.as_u64())
                .map(|n| n as usize)
                .unwrap_or_else(|| topology.default_max_concurrent_requests());
            let ctx = w
                .get("context_length")
                .and_then(|v| v.as_u64())
                .unwrap_or(1_048_576) as usize;
            let primary_rank = primary_workers
                .iter()
                .position(|p| p == id)
                .unwrap_or(primary_workers.len());

            let adm = w.get("admission");
            let kv_raw = adm.and_then(|a| a.get("kv_gate"));
            let kv_gate = KvGateSettings {
                enabled: kv_raw
                    .and_then(|k| k.get("enabled"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false),
                pool_tokens: kv_raw
                    .and_then(|k| k.get("pool_tokens"))
                    .and_then(|v| v.as_u64())
                    .map(|n| n as usize),
                output_reserve_tokens: kv_raw
                    .and_then(|k| k.get("output_reserve_tokens"))
                    .and_then(|v| v.as_u64())
                    .map(|n| n as usize),
                peer_slots: kv_raw
                    .and_then(|k| k.get("peer_slots"))
                    .and_then(|v| v.as_u64())
                    .map(|n| n as usize),
                output_discount: kv_raw
                    .and_then(|k| k.get("output_discount"))
                    .and_then(|v| v.as_f64()),
            };
            let lc_raw = adm.and_then(|a| a.get("long_chat"));
            let long_chat = LongChatSettings {
                enabled: lc_raw
                    .and_then(|l| l.get("enabled"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false),
                min_prompt_tokens: lc_raw
                    .and_then(|l| l.get("min_prompt_tokens"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(64_000) as usize,
                slots: lc_raw
                    .and_then(|l| l.get("slots"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(4) as usize,
            };

            let physical_machines = machine_groups
                .and_then(|mg| mg.get(id))
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(String::from))
                        .collect()
                })
                .or_else(|| {
                    rmeta
                        .and_then(|r| r.get("nodes"))
                        .and_then(|v| v.as_array())
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|n| {
                                    n.get("hardware").and_then(|h| h.as_str()).map(String::from)
                                })
                                .collect()
                        })
                })
                .unwrap_or_default();

            rings.push(RingWorkerDefinition {
                id: id.to_string(),
                label,
                shape,
                topology,
                url: w
                    .get("url")
                    .and_then(|v| v.as_str())
                    .unwrap_or("http://127.0.0.1:18091")
                    .trim_end_matches("/v1")
                    .trim_end_matches('/')
                    .to_string(),
                ssh: w.get("ssh").and_then(|v| v.as_str()).map(String::from),
                remote_port: w
                    .get("remote_port")
                    .and_then(|v| v.as_u64())
                    .map(|n| n as u16),
                primary_rank,
                soft_decode_slots: soft_slots,
                max_concurrent_requests: max_conc,
                context_length: ctx,
                kv_gate,
                long_chat,
                physical_machines,
            });
        }

        // Hardware workers (`spark1..spark7`, `m3-ultra`)
        let hw_cfg = cfg.get("hardware_telemetry");
        let clock_cfg = cfg
            .get("clock_control")
            .and_then(|c| c.get("workers"))
            .and_then(|w| w.as_object());
        let mut hardware_workers = Vec::new();
        if let Some(hw_map) = hw_cfg
            .and_then(|h| h.get("workers"))
            .and_then(|w| w.as_object())
        {
            for (id, entry) in hw_map {
                hardware_workers.push(HardwareWorkerConfig {
                    id: id.clone(),
                    adapter: entry
                        .get("adapter")
                        .and_then(|v| v.as_str())
                        .unwrap_or("nvidia-linux")
                        .to_string(),
                    ssh: entry.get("ssh").and_then(|v| v.as_str()).map(String::from),
                    max_mhz: clock_cfg
                        .and_then(|cm| cm.get(id))
                        .and_then(|ce| ce.get("max_mhz"))
                        .and_then(|v| v.as_u64())
                        .map(|n| n as u32),
                });
            }
        }

        let transplant = TransplantConfig {
            enabled: cfg
                .get("session_transplant_enabled")
                .and_then(|v| v.as_bool())
                .unwrap_or(true),
            active_mode: cfg
                .get("session_transplant_mode")
                .and_then(|v| v.as_str())
                .unwrap_or("active")
                == "active",
            min_share: cfg
                .get("session_transplant_min_share")
                .and_then(|v| v.as_f64())
                .unwrap_or(0.35),
            min_busy_finishes: cfg
                .get("session_transplant_min_busy_finishes")
                .and_then(|v| v.as_u64())
                .unwrap_or(20) as usize,
            max_prompt_tokens: cfg
                .get("session_transplant_max_prompt_tokens")
                .and_then(|v| v.as_u64())
                .unwrap_or(196_608) as usize,
            shrinking_kv_max_prompt_tokens: 65_536,
            min_previous_turns: cfg
                .get("session_transplant_min_previous_turns")
                .and_then(|v| v.as_u64())
                .unwrap_or(2) as usize,
            cooldown_ms: cfg
                .get("session_transplant_cooldown_ms")
                .and_then(|v| v.as_i64())
                .unwrap_or(180_000),
            imbalance_cooldown_ms: cfg
                .get("session_transplant_imbalance_cooldown_ms")
                .and_then(|v| v.as_i64())
                .unwrap_or(45_000),
            max_per_day: cfg
                .get("session_transplant_max_per_day")
                .and_then(|v| v.as_u64())
                .unwrap_or(64) as usize,
            confirmations: cfg
                .get("session_transplant_confirmations")
                .and_then(|v| v.as_u64())
                .unwrap_or(2) as usize,
            concurrency_threshold: cfg
                .get("session_transplant_concurrency_threshold")
                .and_then(|v| v.as_u64())
                .map(|n| n as usize),
            concurrency_gap: 2,
        };

        // Pre-populate catalog with NemoChonk first (so explicit NemoChonk patterns match immediately)
        // followed by spark-ds41f TinyERC5 Ultra!
        let persona_catalog = vec![
            RecipePersona::nemochonk(&RingTopology::Tp3Triangle, None),
            RecipePersona::ds41f_ultra(&RingTopology::Tp4Ring),
        ];

        let pool_ctx = affinity_raw
            .get("pool_context_length")
            .and_then(|v| v.as_u64())
            .or_else(|| cfg.get("context_length").and_then(|v| v.as_u64()))
            .unwrap_or(524_288) as usize;

        Ok(Self {
            door_host: cfg
                .get("host")
                .and_then(|v| v.as_str())
                .unwrap_or("0.0.0.0")
                .to_string(),
            door_port: cfg.get("port").and_then(|v| v.as_u64()).unwrap_or(30000) as u16,
            core_port: cfg
                .get("continuity_door")
                .and_then(|d| d.get("core_port"))
                .and_then(|v| v.as_u64())
                .unwrap_or(30001) as u16,
            dashboard_port: cfg
                .get("dashboard_port")
                .and_then(|v| v.as_u64())
                .unwrap_or(30010) as u16,
            studio_port: 30020,
            api_key: cfg
                .get("api_key")
                .and_then(|v| v.as_str())
                .unwrap_or("none")
                .to_string(),
            default_model: cfg
                .get("model")
                .and_then(|v| v.as_str())
                .unwrap_or("PoolModel")
                .to_string(),
            pool_context_length: pool_ctx,
            state_file,
            rings_file,
            control_socket,
            door_control_socket,
            ui_assets_dir,
            genie_priority_key: cfg
                .get("genie_priority_key")
                .and_then(|v| v.as_str())
                .map(String::from),
            conversation_turns: cfg
                .get("conversation_turns")
                .and_then(|v| v.as_u64())
                .unwrap_or(5) as usize,
            conversation_turn_idle_ms: cfg
                .get("conversation_turn_idle_ms")
                .and_then(|v| v.as_u64())
                .unwrap_or(2000),
            request_timeout_ms: cfg
                .get("request_timeout_ms")
                .and_then(|v| v.as_u64())
                .unwrap_or(14_400_000),
            queue_timeout_ms: cfg
                .get("queue_timeout_ms")
                .and_then(|v| v.as_u64())
                .unwrap_or(604_800_000),
            first_byte_timeout_ms: cfg
                .get("first_byte_timeout_ms")
                .and_then(|v| v.as_u64())
                .unwrap_or(900_000),
            stream_idle_timeout_ms: cfg
                .get("stream_idle_timeout_ms")
                .and_then(|v| v.as_u64())
                .unwrap_or(1_800_000),
            max_inference_body_bytes: cfg
                .get("max_inference_body_bytes")
                .and_then(|v| v.as_u64())
                .unwrap_or(67_108_864) as usize,
            max_queued_per_node: cfg
                .get("max_queued_per_node")
                .and_then(|v| v.as_u64())
                .unwrap_or(128) as usize,
            health_timeout_ms: cfg
                .get("health_timeout_ms")
                .and_then(|v| v.as_u64())
                .unwrap_or(15_000),
            clock_ceiling_mhz: hw_cfg
                .and_then(|h| h.get("clock_ceiling_mhz"))
                .and_then(|v| v.as_u64())
                .map(|n| n as u32),
            hardware_interval_ms: hw_cfg
                .and_then(|h| h.get("interval_ms"))
                .and_then(|v| v.as_u64())
                .unwrap_or(15_000)
                .clamp(10_000, 60_000),
            hardware_enabled: hw_cfg
                .and_then(|h| h.get("enabled"))
                .and_then(|v| v.as_bool())
                .unwrap_or(true),
            hardware_workers,
            transplant,
            rings,
            persona_catalog,
            raw_rings_metadata,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loads_dsg_config_purging_glm_ghosts_and_wiring_ds41f_plus_nemochonk() {
        let tmp = tempfile::tempdir().unwrap();
        let runtime = tmp.path().join("runtime");
        std::fs::create_dir_all(&runtime).unwrap();
        std::fs::write(
            runtime.join("rings.json"),
            serde_json::to_vec(&json!({
                "schema": 1,
                "rings": [
                    {"id": "ds41f-ring", "label": "Ring 1", "shape": "tp3-triangle", "nodes": [{"name": "node-a", "hardware": "spark-a"}]},
                    {"id": "ds41f-ring2", "label": "Ring 2", "shape": "tp4-ring", "nodes": [{"name": "node-b", "hardware": "spark-b"}]}
                ]
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(
            runtime.join("affinity.json"),
            serde_json::to_vec(&json!({
                "version": 1,
                "pool_context_length": 524288,
                "workers": [
                    {"id": "glm53f-m3", "url": "http://127.0.0.1:8013/v1", "max_concurrent_requests": 4},
                    {"id": "ds41f-ring2", "url": "http://127.0.0.1:18092", "max_concurrent_requests": 16, "context_length": 1048576},
                    {"id": "ds41f-ring", "url": "http://127.0.0.1:18091", "max_concurrent_requests": 8, "context_length": 1048576}
                ]
            }))
            .unwrap(),
        )
        .unwrap();
        let cfg_path = tmp.path().join("config.local.json");
        std::fs::write(
            &cfg_path,
            serde_json::to_vec(&json!({
                "port": 30000,
                "continuity_door": {"enabled": true, "core_port": 30001},
                "recipe_soft_decode_slots_by_worker": {"ds41f-ring2": 4, "ds41f-ring": 2},
                "recipe_primary_workers": ["ds41f-ring2"],
                "session_transplant_imbalance_cooldown_ms": 45000,
                "hardware_telemetry": {
                    "enabled": true,
                    "workers": {
                        "spark-a": {"adapter": "nvidia-linux", "ssh": "spark-host-a"},
                        "spark-b": {"adapter": "nvidia-linux", "ssh": "spark-host-b"}
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let loaded = StargateConfig::load_from_dsg_json(&cfg_path).unwrap();
        // Only active Spark rings remain; dead glm53f-m3 is purged!
        let ring_ids: Vec<&str> = loaded.rings.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ring_ids, vec!["ds41f-ring2", "ds41f-ring"]);
        assert_eq!(loaded.rings[0].soft_decode_slots, 4);
        assert_eq!(loaded.rings[0].max_concurrent_requests, 16);
        assert_eq!(loaded.rings[1].soft_decode_slots, 2);
        assert_eq!(loaded.rings[1].max_concurrent_requests, 8);
        assert_eq!(loaded.transplant.imbalance_cooldown_ms, 45_000);
        assert_eq!(loaded.pool_context_length, 524_288);
        assert_eq!(loaded.hardware_workers.len(), 2);
    }

    #[test]
    fn atomic_affinity_store_persists_sessions_and_transplants_without_bak_files() {
        let tmp = tempfile::tempdir().unwrap();
        let state_path = tmp.path().join("affinity.json");
        let store = AffinityStore::load_or_default(&state_path).unwrap();
        store
            .assign_session("sess-hash-1", "ds41f-ring2", "2026-12-28T15:00:00Z")
            .unwrap();
        assert_eq!(store.count_sessions_for("ds41f-ring2"), 1);

        let moved = store
            .transplant_session(
                "sess-hash-1",
                "ds41f-ring2",
                "ds41f-ring",
                "2026-12-28T15:01:00Z",
            )
            .unwrap();
        assert!(moved);
        let rec = store.get_session("sess-hash-1").unwrap();
        assert_eq!(rec.node, "ds41f-ring");
        assert_eq!(rec.move_count, 1);
        assert_eq!(rec.moved_from.as_deref(), Some("ds41f-ring2"));

        // Zero .bak or leftover .tmp files in directory!
        let files: Vec<_> = std::fs::read_dir(tmp.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .collect();
        assert_eq!(files.len(), 1);
    }
}

//! Core type-safe domain primitives for `stargate-rs`.
//!
//! Encodes StarGate's invariants directly in the Rust type system:
//!   1. Epistemic honesty (`Evidence<T>`: `Measured`, `Stale`, `Cold`, `Unknown` — never invented zeros).
//!   2. Continuity certificates (`DispatchState`: `NotDispatched`, `Dispatched`, `Unknown` — zero silent replay).
//!   3. Multi-persona ring state machine (`RingMode`: `ServingLlm`, `Transitioning`, `MediaActive`, `Quarantined`),
//!      supporting heterogeneous concurrent model pools (e.g. `spark-ds41f` TinyERC5 on TP4 Ring 2 alongside
//!      a `NemoChonk` TP3 recipe fork or leased `Media Studio` rack on TP3 Ring 1).

use serde::{Deserialize, Serialize};

/// Exact wire headers shared with `spark-ds41f`, `dsh`, `hermes`, and Pi clients.
pub const CALL_ID_HEADER: &str = "x-dsg-call-id";
pub const DISPATCH_HEADER: &str = "x-dsg-dispatch-state";
pub const PRIORITY_HEADER: &str = "x-dsg-priority";
pub const GENIE_KEY_HEADER: &str = "x-stargate-genie-key";
pub const CLIENT_HEADER: &str = "x-dsg-client";
pub const CLIENT_METADATA_HEADER: &str = "x-dsg-client-metadata";
pub const CLIENT_WATCH_HEADER: &str = "x-dsg-client-watch";
pub const MODEL_ROUTE_HEADER: &str = "x-dsg-model";

/// Precedence-ordered session affinity headers inspected on `POST` inference requests.
pub const AFFINITY_HEADERS: [&str; 4] = [
    "x-session-affinity",
    "x-ds4-conversation-id",
    "x-session-id",
    "session_id",
];

/// Internal DSG headers stripped before forwarding to any upstream vLLM ring.
pub const STRIPPED_UPSTREAM_HEADERS: [&str; 12] = [
    "authorization",
    "x-api-key",
    "expect",
    CALL_ID_HEADER,
    PRIORITY_HEADER,
    "x-dsg-priority-intent",
    GENIE_KEY_HEADER,
    MODEL_ROUTE_HEADER,
    CLIENT_METADATA_HEADER,
    CLIENT_WATCH_HEADER,
    "x-dsg-review-flexible",
    "x-dsg-review-no-wait",
];

/// Epistemically labeled measurement: prevents conflating missing telemetry with `0`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "evidence", rename_all = "snake_case")]
pub enum Evidence<T> {
    Measured {
        value: T,
        observed_at_ms: i64,
    },
    Stale {
        last_value: T,
        observed_at_ms: i64,
    },
    Cold,
    Unknown {
        reason: String,
    },
}

impl<T: Clone> Evidence<T> {
    pub fn measured(value: T, now_ms: i64) -> Self {
        Self::Measured {
            value,
            observed_at_ms: now_ms,
        }
    }

    pub fn fresh_value(&self, now_ms: i64, max_age_ms: i64) -> Option<&T> {
        match self {
            Self::Measured {
                value,
                observed_at_ms,
            } if now_ms >= *observed_at_ms && now_ms.saturating_sub(*observed_at_ms) <= max_age_ms => {
                Some(value)
            }
            _ => None,
        }
    }
}

/// Honest upstream dispatch certificate returned on every response.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DispatchState {
    /// Guaranteed never forwarded to any backend worker; safe for caller to retry automatically.
    NotDispatched,
    /// Forwarded to an upstream worker.
    Dispatched,
    /// Connection to core or upstream broke after forwarding began; caller must inspect before retry.
    Unknown,
}

impl DispatchState {
    pub fn as_header_str(self) -> &'static str {
        match self {
            Self::NotDispatched => "not_dispatched",
            Self::Dispatched => "dispatched",
            Self::Unknown => "unknown",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RetryClass {
    WaitThenRetry,
    InspectBeforeRetry,
    OperatorRequired,
    DoNotRetry,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContinuityReceipt {
    pub schema: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    pub request_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    pub dispatch_state: DispatchState,
    pub retry_class: RetryClass,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GatewayErrorBody {
    pub error: GatewayErrorDetail,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GatewayErrorDetail {
    #[serde(rename = "type")]
    pub error_type: String,
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub continuity: Option<ContinuityReceipt>,
}

impl GatewayErrorBody {
    pub fn new(
        code: impl Into<String>,
        message: impl Into<String>,
        continuity: Option<ContinuityReceipt>,
    ) -> Self {
        let request_id = continuity.as_ref().map(|c| c.request_id.clone());
        Self {
            error: GatewayErrorDetail {
                error_type: "gateway_error".to_string(),
                code: code.into(),
                message: message.into(),
                request_id,
                continuity,
            },
        }
    }
}

/// Reasoning / chat-template dialect of an LLM recipe so heterogeneous recipes
/// (`spark-ds41f` DeepSeek-V4.1-Flash vs `NemoChonk` TP3 fork) never cross-pollute kwargs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThinkingDialect {
    /// DeepSeek-V4.1-Flash (`chat_template_kwargs.enable_thinking`, `reasoning_effort`, `<think>`).
    DeepSeekV41,
    /// NemoChonk TP3 recipe fork (OpenAI/vLLM compatible without DS-V4.1 template mutations).
    NemoChonk,
    /// Pass request body straight through without mutating template kwargs.
    PassThrough,
}

/// Physical ring topology.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RingTopology {
    Tp4Ring,
    Tp3Triangle,
    Tp2Pair,
    SingleNode,
}

impl RingTopology {
    pub fn from_shape(shape: &str) -> Self {
        let lower = shape.to_ascii_lowercase();
        if lower.contains("tp4") {
            Self::Tp4Ring
        } else if lower.contains("tp3") {
            Self::Tp3Triangle
        } else if lower.contains("tp2") {
            Self::Tp2Pair
        } else {
            Self::SingleNode
        }
    }

    pub fn default_soft_decode_slots(&self) -> usize {
        match self {
            Self::Tp4Ring => 4,
            Self::Tp3Triangle => 2,
            Self::Tp2Pair => 2,
            Self::SingleNode => 1,
        }
    }

    pub fn default_max_concurrent_requests(&self) -> usize {
        match self {
            Self::Tp4Ring => 16,
            Self::Tp3Triangle => 8,
            Self::Tp2Pair => 4,
            Self::SingleNode => 4,
        }
    }
}

/// Declarative + live-verified LLM recipe persona running on a ring.
///
/// Allows TP4 Ring 2 to serve `spark-ds41f` (`DeepSeek-V4.1-Flash-1214 + TinyERC5`) in the
/// default `PoolModel` pool while TP3 Ring 1 either:
///   - serves `spark-ds41f` in the same `PoolModel` pool (2-ring asymmetric LB + transplants), OR
///   - serves a `NemoChonk` TP3 recipe fork in its own isolated `nemochonk` model pool!
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecipePersona {
    /// Recipe identifier, e.g. `"ds41f-ultra"` or `"nemochonk-tp3"`.
    pub persona_id: String,
    /// Logical routing pool ID. Rings only share `PoolModel` traffic, prefix affinity,
    /// and session transplants when their `model_pool` matches!
    pub model_pool: String,
    /// Whether this persona participates in default `"PoolModel"` requests.
    pub joins_default_pool: bool,
    /// Human-readable banner for the Rings Console card, e.g. `"NemoChonk · TP3 Fork"`.
    pub display_name: String,
    /// Compact badge appended to `ring.shape` on the Rings Console when heterogeneous.
    pub short_badge: String,
    /// Default upstream `model` field rewritten when a client requests `"PoolModel"` or an alias.
    pub upstream_default_model: String,
    /// Explicit model names & aliases routed to this persona.
    pub model_aliases: Vec<String>,
    /// Case-insensitive substring/prefix patterns matched against live `/v1/models` IDs.
    #[serde(default)]
    pub auto_detect_patterns: Vec<String>,
    /// Reasoning / template dialect.
    pub thinking_dialect: ThinkingDialect,
    /// Fast-decode concurrency ceiling (`Band 0` < `soft_decode_slots`).
    pub soft_decode_slots: usize,
    /// Hard concurrent request dispatch ceiling.
    pub max_concurrent_requests: usize,
    /// Advertised context window in tokens.
    pub context_length: usize,
    /// Minimum required upstream context window to mark probe healthy.
    pub min_required_context: usize,
    /// Optional remote checkout & site profile for supervised persona switching.
    pub recipe_checkout: Option<String>,
    pub recipe_profile: Option<String>,
}

impl RecipePersona {
    /// Standard `spark-ds41f` (`DeepSeek-V4.1-Flash-1214 · TinyERC5 Ultra`) persona.
    pub fn ds41f_ultra(topology: &RingTopology) -> Self {
        Self {
            persona_id: "ds41f-ultra".into(),
            model_pool: "deepseek-v4.1-flash".into(),
            joins_default_pool: true,
            display_name: "DeepSeek-V4.1-Flash-1214 · TinyERC5 Ultra".into(),
            short_badge: "TinyERC5 Ultra".into(),
            upstream_default_model: "deepseek-v4.1-flash-ultra".into(),
            model_aliases: vec![
                "PoolModel".into(),
                "deepseek-v4.1-flash".into(),
                "deepseek-v4.1-flash-ultra".into(),
                "deepseek-v4.1-flash-lite".into(),
                "deepseek-v4.1-flash-1214".into(),
                "deepseek-ai/DeepSeek-V4.1-Flash".into(),
                "deepseek-ai/DeepSeek-V4.1-Flash-1214".into(),
                "JordiHugging/DeepSeek-V4.1-Flash-1214-TinyERC5".into(),
                "TinyERC5".into(),
                "tiny-erc5".into(),
                "tinyerc5".into(),
                "ultra".into(),
            ],
            auto_detect_patterns: vec!["deepseek-v4.1-flash".into()],
            thinking_dialect: ThinkingDialect::DeepSeekV41,
            soft_decode_slots: topology.default_soft_decode_slots(),
            max_concurrent_requests: topology.default_max_concurrent_requests(),
            context_length: 1_048_576,
            min_required_context: 524_288,
            recipe_checkout: Some("spark-c82".into()),
            recipe_profile: None,
        }
    }

    /// First-class `NemoChonkFlash` TP3 recipe fork persona (`joins_default_pool = false` so `PoolModel`
    /// traffic on TP4 Ring 2 NEVER bleeds into TP3 `NemoChonkFlash` testing!).
    pub fn nemochonk(topology: &RingTopology, upstream_model: Option<&str>) -> Self {
        let upstream = upstream_model.unwrap_or("NemoChonkFlash").to_string();
        let mut aliases = vec![
            "NemoChonkFlash".to_string(),
            "nemochonkflash".to_string(),
            "nemochonk-flash".to_string(),
            "nemochonk".to_string(),
            "nemochonk-tp3".to_string(),
            "nemo-chonk".to_string(),
            "NemoChonk".to_string(),
            "mistral-5-flash".to_string(),
            "mistralai/NemoChonk-Flash-422B-A24B-Preview".to_string(),
        ];
        if !aliases.iter().any(|a| a.eq_ignore_ascii_case(&upstream)) {
            aliases.push(upstream.clone());
        }
        Self {
            persona_id: "nemochonk-tp3".into(),
            model_pool: "nemochonk-flash".into(),
            joins_default_pool: false,
            display_name: "NemoChonkFlash · Mistral 5 Flash 422B-A24B".into(),
            short_badge: "NemoChonkFlash".into(),
            upstream_default_model: upstream,
            model_aliases: aliases,
            auto_detect_patterns: vec![
                "nemochonkflash".into(),
                "nemochonk".into(),
                "nemo-chonk".into(),
                "mistral-5-flash".into(),
                "nemotron".into(),
                "chonk".into(),
            ],
            thinking_dialect: ThinkingDialect::NemoChonk,
            soft_decode_slots: topology.default_soft_decode_slots(),
            max_concurrent_requests: topology.default_max_concurrent_requests(),
            context_length: 1_048_576,
            min_required_context: 32_768,
            recipe_checkout: Some("spark-nemochonk".into()),
            recipe_profile: Some("tp3-triangle".into()),
        }
    }

    /// Auto-detect which `RecipePersona` a ring is currently serving from its live `/v1/models` list!
    ///
    /// Eliminates the legacy `endpoint.mjs` bug where booting a single experimental model on a ring
    /// silently aliased `PoolModel -> ids[0]`. Any non-DeepSeek model either matches a configured
    /// persona (such as `nemochonk-tp3`) or synthesizes an isolated `joins_default_pool = false` persona.
    pub fn detect_from_upstream_models(
        model_ids: &[String],
        catalog: &[RecipePersona],
        topology: &RingTopology,
        observed_context: Option<usize>,
    ) -> Option<RecipePersona> {
        if model_ids.is_empty() {
            return None;
        }
        // 1. Check explicit catalog personas in priority order (non-default specialized personas first
        //    if their pattern matches, then default pool personas).
        for persona in catalog {
            for id in model_ids {
                let id_lower = id.to_ascii_lowercase();
                let pattern_hit = persona
                    .auto_detect_patterns
                    .iter()
                    .any(|pat| id_lower.contains(&pat.to_ascii_lowercase()));
                let exact_hit = persona.upstream_default_model.eq_ignore_ascii_case(id)
                    || persona
                        .model_aliases
                        .iter()
                        .any(|a| !a.eq_ignore_ascii_case("PoolModel") && a.eq_ignore_ascii_case(id));
                if pattern_hit || exact_hit {
                    let mut resolved = persona.clone();
                    resolved.soft_decode_slots = persona.soft_decode_slots.max(1);
                    // Use the actual upstream model ID served by vLLM if the persona's default isn't in `model_ids`.
                    if !model_ids
                        .iter()
                        .any(|m| m == &resolved.upstream_default_model)
                    {
                        resolved.upstream_default_model = id.clone();
                    }
                    if !resolved
                        .model_aliases
                        .iter()
                        .any(|a| a.eq_ignore_ascii_case(id))
                    {
                        resolved.model_aliases.push(id.clone());
                    }
                    if let Some(ctx) = observed_context {
                        if ctx > 0 {
                            resolved.context_length = ctx;
                        }
                    }
                    return Some(resolved);
                }
            }
        }

        // 2. Built-in NemoChonk heuristic if catalog wasn't pre-populated with it.
        if let Some(nc_id) = model_ids.iter().find(|id| {
            let l = id.to_ascii_lowercase();
            l.contains("nemochonk") || l.contains("nemo-chonk") || l.contains("chonk") || l.contains("nemotron")
        }) {
            let mut p = Self::nemochonk(topology, Some(nc_id));
            if let Some(ctx) = observed_context {
                if ctx > 0 {
                    p.context_length = ctx;
                }
            }
            return Some(p);
        }

        // 3. Built-in DeepSeek-V4.1-Flash heuristic.
        if let Some(ds_id) = model_ids
            .iter()
            .find(|id| id.to_ascii_lowercase().contains("deepseek-v4.1-flash"))
        {
            let mut p = Self::ds41f_ultra(topology);
            if !model_ids
                .iter()
                .any(|m| m == &p.upstream_default_model)
            {
                p.upstream_default_model = ds_id.clone();
            }
            if let Some(ctx) = observed_context {
                if ctx > 0 {
                    p.context_length = ctx;
                }
            }
            return Some(p);
        }

        // 4. Safe fallback for any novel experimental fork: NEVER join `PoolModel` automatically!
        let primary = model_ids[0].clone();
        let ctx = observed_context.unwrap_or(131_072).max(4096);
        Some(Self {
            persona_id: format!("isolated-{}", primary.to_ascii_lowercase()),
            model_pool: primary.to_ascii_lowercase(),
            joins_default_pool: false,
            display_name: format!("{primary} · Isolated Ring"),
            short_badge: primary.clone(),
            upstream_default_model: primary.clone(),
            model_aliases: model_ids.to_vec(),
            auto_detect_patterns: vec![primary],
            thinking_dialect: ThinkingDialect::PassThrough,
            soft_decode_slots: topology.default_soft_decode_slots(),
            max_concurrent_requests: topology.default_max_concurrent_requests(),
            context_length: ctx,
            min_required_context: 4096,
            recipe_checkout: None,
            recipe_profile: None,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MediaProfile {
    /// 2x MiniMax H3 (:8188) + 1x Classic ACE-Step 1.5 XL SFT (:8002).
    Default,
    /// 3x Classic ACE-Step 1.5 XL SFT (:8002) across all 3 Ring-1 Sparks.
    Music3x,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MediaLease {
    pub ring_id: String,
    pub owner: String,
    pub reason: String,
    pub profile: MediaProfile,
    pub acquired_at_ms: i64,
    pub ready_at_ms: Option<i64>,
    pub last_activity_at_ms: i64,
    pub idle_timeout_ms: u64,
    pub max_lease_ms: u64,
    pub pressure_reclaim_ms: u64,
    pub peer_queued_since_ms: Option<i64>,
    pub jobs_completed: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransitionTarget {
    LlmPersona(String),
    MediaRack(MediaProfile),
}

/// Compile-time ring lifecycle state machine — illegal states (e.g. dispatching LLM turns
/// to a ring in `MediaActive` or `Transitioning` mode) are structurally impossible.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum RingMode {
    ServingLlm {
        persona: RecipePersona,
        drained: bool,
    },
    Transitioning {
        from: String,
        to: TransitionTarget,
        started_at_ms: i64,
        owner: String,
    },
    MediaActive {
        lease: MediaLease,
    },
    Quarantined {
        persona: RecipePersona,
        consecutive_engine_failures: u32,
        since_ms: i64,
        last_reason: String,
        request_id: Option<String>,
    },
}

impl RingMode {
    /// Returns `Some(&RecipePersona)` if and only if this ring is actively eligible for new LLM dispatches.
    pub fn routable_llm_persona(&self, healthy: bool) -> Option<&RecipePersona> {
        match self {
            Self::ServingLlm {
                persona,
                drained: false,
            } if healthy => Some(persona),
            _ => None,
        }
    }

    pub fn configured_persona(&self) -> Option<&RecipePersona> {
        match self {
            Self::ServingLlm { persona, .. } | Self::Quarantined { persona, .. } => Some(persona),
            _ => None,
        }
    }

    pub fn is_drained(&self) -> bool {
        match self {
            Self::ServingLlm { drained, .. } => *drained,
            Self::Transitioning { .. } | Self::MediaActive { .. } => true,
            Self::Quarantined { .. } => false,
        }
    }
}

/// Validate a caller-supplied `x-dsg-call-id` matching `continuity.mjs` UUID format
/// (`xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`, normalized to lowercase).
pub fn valid_call_id(raw: Option<&str>) -> Option<String> {
    let s = raw?.trim();
    if s.len() != 36 {
        return None;
    }
    for (idx, b) in s.bytes().enumerate() {
        let is_hyphen = matches!(idx, 8 | 13 | 18 | 23);
        if is_hyphen {
            if b != b'-' {
                return None;
            }
        } else if !b.is_ascii_hexdigit() {
            return None;
        }
    }
    Some(s.to_ascii_lowercase())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_wire_headers_match_stargate_protocol() {
        assert_eq!(DISPATCH_HEADER, "x-dsg-dispatch-state");
        assert_eq!(MODEL_ROUTE_HEADER, "x-dsg-model");
        assert_eq!(GENIE_KEY_HEADER, "x-stargate-genie-key");
        assert_eq!(
            valid_call_id(Some("97A86652-F885-4397-9458-6B3CC5EAA214")),
            Some("97a86652-f885-4397-9458-6b3cc5eaa214".into())
        );
        assert_eq!(valid_call_id(Some("not-a-uuid")), None);
    }

    #[test]
    fn auto_persona_detection_isolates_nemochonk_and_unknown_forks_from_pool_model() {
        let tp3 = RingTopology::Tp3Triangle;
        let tp4 = RingTopology::Tp4Ring;
        let catalog = vec![
            RecipePersona::ds41f_ultra(&tp4),
            RecipePersona::nemochonk(&tp3, None),
        ];

        // 1. DeepSeek-V4.1-Flash joins default PoolModel pool
        let ds = RecipePersona::detect_from_upstream_models(
            &[
                "deepseek-v4.1-flash".into(),
                "deepseek-v4.1-flash-ultra".into(),
            ],
            &catalog,
            &tp4,
            Some(1_048_576),
        )
        .unwrap();
        assert!(ds.joins_default_pool);
        assert_eq!(ds.model_pool, "deepseek-v4.1-flash");
        assert_eq!(ds.soft_decode_slots, 4);

        // 2. Booting NemoChonk fork on TP3 auto-switches to isolated `nemochonk-flash` pool and serves `NemoChonkFlash`!
        let nc = RecipePersona::detect_from_upstream_models(
            &["nvidia/NemoChonk-TP3-Preview".into()],
            &catalog,
            &tp3,
            Some(262_144),
        )
        .unwrap();
        assert!(!nc.joins_default_pool);
        assert_eq!(nc.model_pool, "nemochonk-flash");
        assert_eq!(nc.upstream_default_model, "nvidia/NemoChonk-TP3-Preview");
        assert_eq!(nc.soft_decode_slots, 2);
        assert!(nc.model_aliases.iter().any(|a| a == "NemoChonkFlash"));

        // 3. Even a completely unconfigured experimental model NEVER hijacks `PoolModel`!
        let novel = RecipePersona::detect_from_upstream_models(
            &["muse-glimmer-1.5-exp".into()],
            &catalog,
            &tp3,
            Some(131_072),
        )
        .unwrap();
        assert!(!novel.joins_default_pool);
        assert_eq!(novel.model_pool, "muse-glimmer-1.5-exp");
    }

    #[test]
    fn ring_mode_never_routes_llm_when_drained_transitioning_media_or_quarantined() {
        let p = RecipePersona::ds41f_ultra(&RingTopology::Tp4Ring);
        assert!(RingMode::ServingLlm {
            persona: p.clone(),
            drained: false
        }
        .routable_llm_persona(true)
        .is_some());
        assert!(RingMode::ServingLlm {
            persona: p.clone(),
            drained: true
        }
        .routable_llm_persona(true)
        .is_none());
        assert!(RingMode::Transitioning {
            from: "ds41f".into(),
            to: TransitionTarget::LlmPersona("nemochonk-tp3".into()),
            started_at_ms: 100,
            owner: "operator".into(),
        }
        .routable_llm_persona(true)
        .is_none());
        assert!(RingMode::Quarantined {
            persona: p,
            consecutive_engine_failures: 20,
            since_ms: 100,
            last_reason: "incomplete_sse".into(),
            request_id: None,
        }
        .routable_llm_persona(true)
        .is_none());
    }
}

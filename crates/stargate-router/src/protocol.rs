//! KV admission arithmetic, LongChat gate, request inspection/rewriting, and
//! dual OpenAI + Anthropic SSE usage & reasoning-loop observers.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use stargate_types::ThinkingDialect;

pub const IMAGE_TOKENS: usize = 1600;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KvGateSettings {
    pub enabled: bool,
    pub pool_tokens: Option<usize>,
    pub output_reserve_tokens: Option<usize>,
    pub peer_slots: Option<usize>,
    pub output_discount: Option<f64>,
}

impl Default for KvGateSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            pool_tokens: None,
            output_reserve_tokens: None,
            peer_slots: None,
            output_discount: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KvAdmissionDecision {
    pub admitted: bool,
    pub reason: &'static str,
    pub kv_cache_usage: Option<f64>,
    pub pool_tokens: Option<usize>,
    pub prompt_tokens_estimate: Option<usize>,
    pub requested_max_tokens: Option<usize>,
    pub own_reserve_tokens: Option<usize>,
    pub peer_reserve_tokens: Option<f64>,
    pub reserve_tokens: Option<f64>,
    pub used_tokens: Option<f64>,
    pub headroom_tokens: Option<isize>,
    pub needed_tokens: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BodyTokenEstimate {
    pub tokens: usize,
    pub text_chars: usize,
    pub images: usize,
}

fn serialized_len(val: Option<&Value>) -> usize {
    match val {
        None | Some(Value::Null) => 0,
        Some(v) => serde_json::to_string(v).map(|s| s.len()).unwrap_or(0),
    }
}

fn count_content_parts(parts: &[Value], text_chars: &mut usize, images: &mut usize) {
    for part in parts {
        let Some(obj) = part.as_object() else { continue };
        let ptype = obj.get("type").and_then(|v| v.as_str()).unwrap_or("");
        if matches!(ptype, "image_url" | "input_image" | "image") {
            *images += 1;
            continue;
        }
        if let Some(t) = obj.get("text").and_then(|v| v.as_str()) {
            *text_chars += t.len();
        } else if ptype == "thinking" {
            if let Some(th) = obj.get("thinking").and_then(|v| v.as_str()) {
                *text_chars += th.len();
            }
        } else if ptype == "tool_use" {
            let env = serde_json::json!({
                "name": obj.get("name"),
                "input": obj.get("input"),
            });
            *text_chars += serialized_len(Some(&env));
        } else if ptype == "tool_result" {
            match obj.get("content") {
                Some(Value::String(s)) => *text_chars += s.len(),
                Some(Value::Array(arr)) => count_content_parts(arr, text_chars, images),
                other => *text_chars += serialized_len(other),
            }
        }
    }
}

/// Exact Rust equivalent of `promptTokensFromBody` in `ds4-gateway/kv-gate.mjs`.
/// Charges flat `1600` tokens per image part without counting base64 bytes!
pub fn prompt_tokens_from_body(parsed: &Value) -> BodyTokenEstimate {
    let mut text_chars = 0usize;
    let mut images = 0usize;

    if let Some(obj) = parsed.as_object() {
        if let Some(messages) = obj.get("messages").and_then(|v| v.as_array()) {
            for message in messages {
                let Some(m) = message.as_object() else { continue };
                let role = m.get("role").and_then(|v| v.as_str()).unwrap_or("");
                let system_like = role == "system" || role == "developer";
                let has_tool_calls = m.get("tool_calls").map(|v| !v.is_null()).unwrap_or(false);
                if system_like
                    && m.get("content").and_then(|v| v.as_str()).is_some()
                    && !has_tool_calls
                {
                    text_chars += serialized_len(Some(message));
                } else {
                    match m.get("content") {
                        Some(Value::String(s)) => text_chars += s.len(),
                        Some(Value::Array(arr)) => {
                            count_content_parts(arr, &mut text_chars, &mut images)
                        }
                        _ => {}
                    }
                    text_chars += serialized_len(m.get("tool_calls"));
                    if system_like {
                        let mut env = serde_json::Map::new();
                        env.insert("role".into(), Value::String(role.to_string()));
                        if let Some(name) = m.get("name").and_then(|v| v.as_str()) {
                            env.insert("name".into(), Value::String(name.to_string()));
                        }
                        text_chars += serialized_len(Some(&Value::Object(env)));
                    }
                }
            }
        }
        text_chars += serialized_len(obj.get("tools"));
        text_chars += serialized_len(obj.get("tool_choice"));
        text_chars += serialized_len(obj.get("system"));
        text_chars += serialized_len(obj.get("developer"));
        text_chars += serialized_len(obj.get("tool_calls"));
        if let Some(prompt_str) = obj.get("prompt").and_then(|v| v.as_str()) {
            text_chars += prompt_str.len();
        }
        if let Some(inp_str) = obj.get("input").and_then(|v| v.as_str()) {
            text_chars += inp_str.len();
        }
    }

    let text_tokens = ((text_chars as f64) / 4.0 * 1.1).ceil() as usize;
    BodyTokenEstimate {
        tokens: text_tokens + images * IMAGE_TOKENS,
        text_chars,
        images,
    }
}

/// Exact Rust equivalent of `kvAdmissionHeadroom` in `ds4-gateway/kv-gate.mjs`.
pub fn kv_admission_headroom(
    settings: &KvGateSettings,
    kv_usage: Option<f64>,
    prompt_tokens_estimate: Option<usize>,
    requested_max_tokens: Option<usize>,
    prompt_estimate_from_body: bool,
) -> KvAdmissionDecision {
    let mut res = KvAdmissionDecision {
        admitted: true,
        reason: "gate_disabled",
        kv_cache_usage: None,
        pool_tokens: settings.pool_tokens,
        prompt_tokens_estimate: None,
        requested_max_tokens,
        own_reserve_tokens: None,
        peer_reserve_tokens: None,
        reserve_tokens: None,
        used_tokens: None,
        headroom_tokens: None,
        needed_tokens: None,
    };
    if !settings.enabled {
        return res;
    }
    let (Some(pool), Some(out_res), Some(peer_slots), Some(discount)) = (
        settings.pool_tokens,
        settings.output_reserve_tokens,
        settings.peer_slots,
        settings.output_discount,
    ) else {
        res.reason = "settings_incomplete";
        return res;
    };
    if pool == 0 || out_res == 0 || !(0.0..=1.0).contains(&discount) {
        res.reason = "settings_incomplete";
        return res;
    }

    let usage = kv_usage.filter(|u| u.is_finite() && (0.0..=1.0).contains(u));
    let own = out_res.max(requested_max_tokens.unwrap_or(out_res));
    let peers = (out_res as f64) * (peer_slots as f64) * discount;
    let reserve = (own as f64) + peers;

    res.kv_cache_usage = usage;
    res.prompt_tokens_estimate = prompt_tokens_estimate;
    res.own_reserve_tokens = Some(own);
    res.peer_reserve_tokens = Some(peers);
    res.reserve_tokens = Some(reserve);

    if let Some(pt) = prompt_tokens_estimate {
        if (pt as f64) + reserve > (pool as f64) {
            if !prompt_estimate_from_body {
                res.reason = "prompt_unestimated";
                res.prompt_tokens_estimate = None;
                return res;
            }
            res.admitted = false;
            res.reason = "cannot_fit";
            res.needed_tokens = Some(((pt as f64) + reserve).ceil() as usize);
            res.headroom_tokens = Some(((pool as f64) - ((pt as f64) + reserve)).floor() as isize);
            return res;
        }
    }

    let Some(u) = usage else {
        res.reason = "metric_unavailable";
        return res;
    };
    let used = u * (pool as f64);
    res.used_tokens = Some(used);

    let Some(pt) = prompt_tokens_estimate else {
        res.reason = "prompt_unestimated";
        res.headroom_tokens = Some(((pool as f64) - used - reserve).floor() as isize);
        return res;
    };

    let slack = (pool as f64) - (used + (pt as f64) + reserve);
    res.headroom_tokens = Some(slack.floor() as isize);
    res.needed_tokens = Some(((pt as f64) + reserve).ceil() as usize);
    if slack >= 0.0 {
        res.admitted = true;
        res.reason = "admitted";
    } else {
        res.admitted = false;
        res.reason = "insufficient_headroom";
    }
    res
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LongChatSettings {
    pub enabled: bool,
    pub min_prompt_tokens: usize,
    pub slots: usize,
}

impl Default for LongChatSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            min_prompt_tokens: 64_000,
            slots: 4,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LongChatDecision {
    pub admitted: bool,
    pub reason: &'static str,
    pub is_long: bool,
    pub in_flight: usize,
    pub slots: usize,
}

pub fn long_chat_admission(
    settings: &LongChatSettings,
    in_flight_long: usize,
    prompt_tokens: Option<usize>,
    warm_short_delta: bool,
) -> LongChatDecision {
    if !settings.enabled {
        return LongChatDecision {
            admitted: true,
            reason: "disabled",
            is_long: false,
            in_flight: in_flight_long,
            slots: settings.slots,
        };
    }
    let Some(pt) = prompt_tokens else {
        return LongChatDecision {
            admitted: true,
            reason: "prompt_unestimated",
            is_long: false,
            in_flight: in_flight_long,
            slots: settings.slots,
        };
    };
    if pt < settings.min_prompt_tokens {
        return LongChatDecision {
            admitted: true,
            reason: "short_prompt",
            is_long: false,
            in_flight: in_flight_long,
            slots: settings.slots,
        };
    }
    if warm_short_delta {
        return LongChatDecision {
            admitted: true,
            reason: "warm_short_delta",
            is_long: false,
            in_flight: in_flight_long,
            slots: settings.slots,
        };
    }
    if in_flight_long < settings.slots.max(1) {
        LongChatDecision {
            admitted: true,
            reason: "admitted",
            is_long: true,
            in_flight: in_flight_long,
            slots: settings.slots,
        }
    } else {
        LongChatDecision {
            admitted: false,
            reason: "slots_full",
            is_long: true,
            in_flight: in_flight_long,
            slots: settings.slots,
        }
    }
}

/// Extracted metadata from an inspected JSON inference request.
#[derive(Debug, Clone)]
pub struct InspectedRequest {
    pub requested_model: String,
    pub stream: bool,
    pub requested_max_tokens: Option<usize>,
    pub prompt_estimate: BodyTokenEstimate,
    pub requested_thinking: Value,
    pub user_preview: Option<String>,
    pub parsed_json: Value,
}

pub fn inspect_inference_json(raw: &[u8]) -> Option<InspectedRequest> {
    let parsed: Value = serde_json::from_slice(raw).ok()?;
    let obj = parsed.as_object()?;
    let requested_model = obj
        .get("model")
        .and_then(|v| v.as_str())
        .unwrap_or("PoolModel")
        .to_string();
    let stream = obj.get("stream").and_then(|v| v.as_bool()).unwrap_or(false);
    let requested_max_tokens = obj
        .get("max_tokens")
        .or_else(|| obj.get("max_completion_tokens"))
        .or_else(|| obj.get("max_output_tokens"))
        .and_then(|v| v.as_u64())
        .map(|n| n as usize);
    let prompt_estimate = prompt_tokens_from_body(&parsed);

    // Extract requested thinking metadata in dashboard-compatible shape.
    let mut fields = serde_json::Map::new();
    if let Some(re) = obj.get("reasoning_effort").and_then(|v| v.as_str()) {
        fields.insert("reasoning_effort".into(), Value::String(re.into()));
    }
    if let Some(et) = obj.get("enable_thinking").and_then(|v| v.as_bool()) {
        fields.insert("enable_thinking".into(), Value::Bool(et));
    }
    if let Some(ctk) = obj.get("chat_template_kwargs").and_then(|v| v.as_object()) {
        if let Some(et) = ctk.get("enable_thinking").and_then(|v| v.as_bool()) {
            fields.insert(
                "chat_template_kwargs.enable_thinking".into(),
                Value::Bool(et),
            );
        }
        if let Some(re) = ctk.get("reasoning_effort").and_then(|v| v.as_str()) {
            fields.insert(
                "chat_template_kwargs.reasoning_effort".into(),
                Value::String(re.into()),
            );
        }
    }
    if let Some(th) = obj.get("thinking").and_then(|v| v.as_object()) {
        if let Some(tt) = th.get("type").and_then(|v| v.as_str()) {
            fields.insert("thinking.type".into(), Value::String(tt.into()));
        }
    }
    let requested_thinking = if fields.is_empty() {
        serde_json::json!({ "status": "not_specified", "fields": {} })
    } else {
        serde_json::json!({ "status": "specified", "fields": fields })
    };

    // Bounded 96-char preview of last user message for local `Current Jobs` UI only.
    let user_preview = obj
        .get("messages")
        .and_then(|v| v.as_array())
        .and_then(|msgs| {
            msgs.iter().rev().find_map(|m| {
                let mo = m.as_object()?;
                if mo.get("role")?.as_str()? != "user" {
                    return None;
                }
                match mo.get("content")? {
                    Value::String(s) => Some(s.chars().take(96).collect::<String>()),
                    Value::Array(arr) => arr.iter().find_map(|p| {
                        p.as_object()?
                            .get("text")?
                            .as_str()
                            .map(|s| s.chars().take(96).collect::<String>())
                    }),
                    _ => None,
                }
            })
        });

    Some(InspectedRequest {
        requested_model,
        stream,
        requested_max_tokens,
        prompt_estimate,
        requested_thinking,
        user_preview,
        parsed_json: parsed,
    })
}

/// Rewrite an inspected inference JSON body for the target persona & route:
///   1. Sets top-level `"model"` to `upstream_model`.
///   2. On `POST /v1/messages` for `ThinkingDialect::DeepSeekV41`: rewrites
///      `"thinking": {"type": "enabled"}` (without `budget_tokens`) to `"type": "adaptive"`
///      so `spark-ds41f` vLLM accepts `dsh` Anthropic requests cleanly!
///   3. Leaves `ThinkingDialect::NemoChonk` / `PassThrough` template kwargs unpolluted!
pub fn rewrite_request_for_persona(
    mut parsed: Value,
    route_path: &str,
    upstream_model: &str,
    dialect: ThinkingDialect,
) -> Vec<u8> {
    if let Some(obj) = parsed.as_object_mut() {
        obj.insert("model".into(), Value::String(upstream_model.to_string()));
        if route_path == "/v1/messages" && dialect == ThinkingDialect::DeepSeekV41 {
            if let Some(thinking) = obj.get_mut("thinking").and_then(|v| v.as_object_mut()) {
                let is_enabled = thinking.get("type").and_then(|v| v.as_str()) == Some("enabled");
                let has_budget = thinking
                    .get("budget_tokens")
                    .map(|v| !v.is_null())
                    .unwrap_or(false);
                if is_enabled && !has_budget {
                    thinking.insert("type".into(), Value::String("adaptive".into()));
                }
            }
        }
    }
    serde_json::to_vec(&parsed).unwrap_or_default()
}

// ============================================================================
// Dual OpenAI + Anthropic SSE Usage & Reasoning-Loop Observer
// ============================================================================

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ObservedUsage {
    pub prompt_tokens: Option<usize>,
    pub completion_tokens: Option<usize>,
    pub cached_tokens: Option<usize>,
    pub total_tokens: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoopDetection {
    pub kind: &'static str,
    pub repeats: usize,
    pub lines: usize,
}

/// Passive byte-stream SSE observer supporting BOTH OpenAI (`/v1/chat/completions`,
/// `/v1/completions`, `/v1/responses`) and Anthropic (`/v1/messages`) streams.
pub struct SseStreamObserver {
    is_anthropic: bool,
    line_buf: String,
    pub usage: ObservedUsage,
    pub finish_reason: Option<String>,
    pub done_seen: bool,
    pub engine_error_seen: bool,
    pub first_semantic_seen: bool,
    pub thinking_chars: usize,
    pub answer_chars: usize,
    pub tool_chars: usize,
    // Simple bounded line-repeat detector for degenerate reasoning loops
    recent_line: String,
    current_thinking_line: String,
    consecutive_identical_lines: usize,
    total_thinking_lines: usize,
    pub detected_loop: Option<LoopDetection>,
}

impl SseStreamObserver {
    pub fn new(route_path: &str) -> Self {
        Self {
            is_anthropic: route_path == "/v1/messages",
            line_buf: String::new(),
            usage: ObservedUsage::default(),
            finish_reason: None,
            done_seen: false,
            engine_error_seen: false,
            first_semantic_seen: false,
            thinking_chars: 0,
            answer_chars: 0,
            tool_chars: 0,
            recent_line: String::new(),
            current_thinking_line: String::new(),
            consecutive_identical_lines: 0,
            total_thinking_lines: 0,
            detected_loop: None,
        }
    }

    pub fn accept_chunk(&mut self, chunk: &[u8]) {
        let Ok(text) = std::str::from_utf8(chunk) else {
            return;
        };
        self.line_buf.push_str(text);
        if self.line_buf.len() > 2 * 1024 * 1024 {
            self.line_buf.clear();
            return;
        }
        while let Some(pos) = self.line_buf.find('\n') {
            let line = self.line_buf[..pos].trim_end_matches('\r').to_string();
            self.line_buf.drain(..=pos);
            if let Some(data) = line.strip_prefix("data:") {
                let payload = data.trim();
                if payload == "[DONE]" {
                    self.done_seen = true;
                    continue;
                }
                if !payload.is_empty() {
                    self.observe_json_event(payload);
                }
            }
        }
    }

    fn observe_thinking_text(&mut self, s: &str) {
        if s.is_empty() {
            return;
        }
        self.first_semantic_seen = true;
        self.thinking_chars += s.len();
        for ch in s.chars() {
            if ch == '\n' {
                let trimmed = self.current_thinking_line.trim().to_string();
                self.current_thinking_line.clear();
                if trimmed.len() >= 24 {
                    self.total_thinking_lines += 1;
                    if trimmed == self.recent_line {
                        self.consecutive_identical_lines += 1;
                        if self.consecutive_identical_lines >= 16 && self.detected_loop.is_none() {
                            self.detected_loop = Some(LoopDetection {
                                kind: "identical_line_repeat",
                                repeats: self.consecutive_identical_lines,
                                lines: self.total_thinking_lines,
                            });
                        }
                    } else {
                        self.recent_line = trimmed;
                        self.consecutive_identical_lines = 1;
                    }
                }
            } else if self.current_thinking_line.len() < 512 {
                self.current_thinking_line.push(ch);
            }
        }
    }

    fn observe_json_event(&mut self, payload: &str) {
        let Ok(val) = serde_json::from_str::<Value>(payload) else {
            return;
        };
        let Some(obj) = val.as_object() else { return };

        if obj.get("error").map(|e| !e.is_null()).unwrap_or(false)
            || obj.get("type").and_then(|v| v.as_str()) == Some("error")
        {
            self.engine_error_seen = true;
        }

        if self.is_anthropic {
            match obj.get("type").and_then(|v| v.as_str()).unwrap_or("") {
                "message_start" => {
                    if let Some(u) = obj
                        .get("message")
                        .and_then(|m| m.get("usage"))
                        .and_then(|u| u.as_object())
                    {
                        let input = u
                            .get("input_tokens")
                            .and_then(|v| v.as_u64())
                            .unwrap_or(0) as usize;
                        let cache_read = u
                            .get("cache_read_input_tokens")
                            .and_then(|v| v.as_u64())
                            .unwrap_or(0) as usize;
                        let cache_create = u
                            .get("cache_creation_input_tokens")
                            .and_then(|v| v.as_u64())
                            .unwrap_or(0) as usize;
                        let total_prompt = input + cache_read + cache_create;
                        if total_prompt > 0 {
                            self.usage.prompt_tokens = Some(total_prompt);
                            self.usage.cached_tokens = Some(cache_read);
                        }
                        if let Some(out) = u.get("output_tokens").and_then(|v| v.as_u64()) {
                            self.usage.completion_tokens = Some(out as usize);
                        }
                    }
                }
                "content_block_delta" => {
                    if let Some(delta) = obj.get("delta").and_then(|d| d.as_object()) {
                        if let Some(th) = delta.get("thinking").and_then(|v| v.as_str()) {
                            self.observe_thinking_text(th);
                        }
                        if let Some(txt) = delta.get("text").and_then(|v| v.as_str()) {
                            if !txt.is_empty() {
                                self.first_semantic_seen = true;
                                self.answer_chars += txt.len();
                            }
                        }
                        if let Some(pj) = delta.get("partial_json").and_then(|v| v.as_str()) {
                            if !pj.is_empty() {
                                self.first_semantic_seen = true;
                                self.tool_chars += pj.len();
                            }
                        }
                    }
                }
                "message_delta" => {
                    if let Some(sr) = obj
                        .get("delta")
                        .and_then(|d| d.get("stop_reason"))
                        .and_then(|v| v.as_str())
                    {
                        self.finish_reason = Some(sr.to_string());
                    }
                    if let Some(out) = obj
                        .get("usage")
                        .and_then(|u| u.get("output_tokens"))
                        .and_then(|v| v.as_u64())
                    {
                        self.usage.completion_tokens = Some(out as usize);
                        if let Some(pt) = self.usage.prompt_tokens {
                            self.usage.total_tokens = Some(pt + out as usize);
                        }
                    }
                }
                "message_stop" => {
                    self.done_seen = true;
                }
                _ => {}
            }
            return;
        }

        // OpenAI chat/completions, completions, and responses SSE events
        if let Some(u) = obj
            .get("usage")
            .or_else(|| obj.get("response").and_then(|r| r.get("usage")))
            .and_then(|u| u.as_object())
        {
            if let Some(pt) = u
                .get("prompt_tokens")
                .or_else(|| u.get("input_tokens"))
                .and_then(|v| v.as_u64())
            {
                self.usage.prompt_tokens = Some(pt as usize);
            }
            if let Some(ct) = u
                .get("completion_tokens")
                .or_else(|| u.get("output_tokens"))
                .and_then(|v| v.as_u64())
            {
                self.usage.completion_tokens = Some(ct as usize);
            }
            if let Some(tt) = u.get("total_tokens").and_then(|v| v.as_u64()) {
                self.usage.total_tokens = Some(tt as usize);
            } else if let (Some(pt), Some(ct)) =
                (self.usage.prompt_tokens, self.usage.completion_tokens)
            {
                self.usage.total_tokens = Some(pt + ct);
            }
            if let Some(cached) = u
                .get("prompt_tokens_details")
                .or_else(|| u.get("input_tokens_details"))
                .and_then(|d| d.get("cached_tokens"))
                .or_else(|| u.get("prompt_cache_hit_tokens"))
                .and_then(|v| v.as_u64())
            {
                self.usage.cached_tokens = Some(cached as usize);
            }
        }

        if let Some(choices) = obj.get("choices").and_then(|v| v.as_array()) {
            for ch in choices {
                let Some(co) = ch.as_object() else { continue };
                if let Some(fr) = co.get("finish_reason").and_then(|v| v.as_str()) {
                    if !fr.is_empty() {
                        self.finish_reason = Some(fr.to_string());
                    }
                }
                if let Some(delta) = co.get("delta").and_then(|d| d.as_object()) {
                    if let Some(rc) = delta
                        .get("reasoning_content")
                        .or_else(|| delta.get("reasoning"))
                        .and_then(|v| v.as_str())
                    {
                        self.observe_thinking_text(rc);
                    }
                    if let Some(c) = delta.get("content").and_then(|v| v.as_str()) {
                        if !c.is_empty() {
                            self.first_semantic_seen = true;
                            self.answer_chars += c.len();
                        }
                    }
                    if let Some(tc) = delta.get("tool_calls") {
                        if !tc.is_null() {
                            self.first_semantic_seen = true;
                            self.tool_chars += serialized_len(Some(tc));
                        }
                    }
                }
                if let Some(txt) = co.get("text").and_then(|v| v.as_str()) {
                    if !txt.is_empty() {
                        self.first_semantic_seen = true;
                        self.answer_chars += txt.len();
                    }
                }
            }
        }
    }

    pub fn is_clean_terminal(&self) -> bool {
        !self.engine_error_seen && (self.done_seen || self.finish_reason.is_some())
    }
}

/// Extract usage from a non-streaming JSON response (OpenAI or Anthropic).
pub fn extract_json_response_usage(raw: &[u8]) -> (ObservedUsage, Option<String>) {
    let mut usage = ObservedUsage::default();
    let mut finish = None;
    let Ok(val) = serde_json::from_slice::<Value>(raw) else {
        return (usage, finish);
    };
    let Some(obj) = val.as_object() else {
        return (usage, finish);
    };
    if let Some(sr) = obj.get("stop_reason").and_then(|v| v.as_str()) {
        finish = Some(sr.to_string());
    }
    if let Some(fr) = obj
        .get("choices")
        .and_then(|c| c.as_array())
        .and_then(|a| a.first())
        .and_then(|c| c.get("finish_reason"))
        .and_then(|v| v.as_str())
    {
        finish = Some(fr.to_string());
    }
    if let Some(u) = obj.get("usage").and_then(|v| v.as_object()) {
        if let Some(pt) = u.get("prompt_tokens").and_then(|v| v.as_u64()) {
            usage.prompt_tokens = Some(pt as usize);
        } else if let Some(inp) = u.get("input_tokens").and_then(|v| v.as_u64()) {
            let cr = u
                .get("cache_read_input_tokens")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let cc = u
                .get("cache_creation_input_tokens")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            usage.prompt_tokens = Some((inp + cr + cc) as usize);
            usage.cached_tokens = Some(cr as usize);
        }
        if let Some(ct) = u
            .get("completion_tokens")
            .or_else(|| u.get("output_tokens"))
            .and_then(|v| v.as_u64())
        {
            usage.completion_tokens = Some(ct as usize);
        }
        if let Some(cached) = u
            .get("prompt_tokens_details")
            .and_then(|d| d.get("cached_tokens"))
            .and_then(|v| v.as_u64())
        {
            usage.cached_tokens = Some(cached as usize);
        }
        if let (Some(pt), Some(ct)) = (usage.prompt_tokens, usage.completion_tokens) {
            usage.total_tokens = Some(pt + ct);
        }
    }
    (usage, finish)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kv_gate_charges_flat_1600_per_image_and_distinguishes_cannot_fit_from_headroom() {
        let big_b64 = "A".repeat(400_000); // 400 KB base64 image must NOT count as 100k tokens!
        let body = serde_json::json!({
            "model": "PoolModel",
            "messages": [{
                "role": "user",
                "content": [
                    {"type": "text", "text": "Describe this screenshot concisely."},
                    {"type": "image_url", "image_url": {"url": format!("data:image/png;base64,{big_b64}")}}
                ]
            }]
        });
        let est = prompt_tokens_from_body(&body);
        assert_eq!(est.images, 1);
        assert!(est.tokens < 1_700, "got {} tokens", est.tokens);

        let gate = KvGateSettings {
            enabled: true,
            pool_tokens: Some(5_366_846),
            output_reserve_tokens: Some(65_536),
            peer_slots: Some(15),
            output_discount: Some(0.65),
        };
        let ok = kv_admission_headroom(&gate, Some(0.10), Some(est.tokens), Some(4096), true);
        assert!(ok.admitted);
        assert_eq!(ok.reason, "admitted");

        // Impossible prompt (> pool_tokens) from inspected body -> `cannot_fit`
        let impossible =
            kv_admission_headroom(&gate, Some(0.01), Some(6_000_000), Some(4096), true);
        assert!(!impossible.admitted);
        assert_eq!(impossible.reason, "cannot_fit");

        // Same oversized byte fallback (`prompt_estimate_from_body = false`) -> fails open!
        let byte_fallback =
            kv_admission_headroom(&gate, Some(0.01), Some(6_000_000), None, false);
        assert!(byte_fallback.admitted);
        assert_eq!(byte_fallback.reason, "prompt_unestimated");
    }

    #[test]
    fn anthropic_messages_rewrite_and_sse_usage_observer_work() {
        let raw = br#"{"model":"PoolModel","max_tokens":8192,"thinking":{"type":"enabled"},"messages":[{"role":"user","content":"Hi"}]}"#;
        let inspected = inspect_inference_json(raw).unwrap();
        // DeepSeek-V4.1 rewrites `thinking.type: "enabled"` (no budget) -> `"adaptive"`
        let ds_bytes = rewrite_request_for_persona(
            inspected.parsed_json.clone(),
            "/v1/messages",
            "deepseek-v4.1-flash-ultra",
            ThinkingDialect::DeepSeekV41,
        );
        let ds_json: Value = serde_json::from_slice(&ds_bytes).unwrap();
        assert_eq!(ds_json["model"], "deepseek-v4.1-flash-ultra");
        assert_eq!(ds_json["thinking"]["type"], "adaptive");

        // NemoChonk keeps its dialect untouched while rewriting `"model"`!
        let nc_bytes = rewrite_request_for_persona(
            inspected.parsed_json,
            "/v1/messages",
            "nemochonk",
            ThinkingDialect::NemoChonk,
        );
        let nc_json: Value = serde_json::from_slice(&nc_bytes).unwrap();
        assert_eq!(nc_json["model"], "nemochonk");
        assert_eq!(nc_json["thinking"]["type"], "enabled");

        // Observe Anthropic SSE stream
        let mut obs = SseStreamObserver::new("/v1/messages");
        obs.accept_chunk(
            b"event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":120,\"cache_read_input_tokens\":4000,\"output_tokens\":1}}}\n\n",
        );
        assert!(!obs.first_semantic_seen);
        obs.accept_chunk(
            b"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"Checking invariants...\"}}\n\n",
        );
        assert!(obs.first_semantic_seen);
        obs.accept_chunk(
            b"event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":64}}\n\nevent: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
        );
        assert!(obs.is_clean_terminal());
        assert_eq!(obs.usage.prompt_tokens, Some(4120));
        assert_eq!(obs.usage.cached_tokens, Some(4000));
        assert_eq!(obs.usage.completion_tokens, Some(64));
    }
}

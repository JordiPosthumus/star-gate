// Per-worker KV admission arithmetic and configuration.
//
// The engine's vLLM KV-cache gauge counts allocated (in-flight) blocks only.
// Prefix-cache blocks are returned to the free queue, so they count as free
// here too. That is deliberate: this gate protects the allocator, not the
// reusable prefix cache.
//
// `kvAdmissionHeadroom` is the single implementation of the rule. The
// dispatcher, the operator status payload and the tests all call it so the
// numbers cannot drift apart.
export const KV_GATE_FIELDS = Object.freeze([
  'enabled', 'pool_tokens', 'output_reserve_tokens', 'peer_slots', 'output_discount',
]);
const fields = new Set(KV_GATE_FIELDS);
const gateFields = new Set(KV_GATE_FIELDS.filter(field => field !== 'enabled'));
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
const fraction = value => Number.isFinite(value) && value >= 0 && value <= 1;
const outputTokens = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

export function kvGateSettings(raw) {
  if (!object(raw)) throw new Error('admission.kv_gate must be an object');
  for (const key of Object.keys(raw)) {
    if (!fields.has(key)) throw new Error(`Unsupported admission.kv_gate field: ${key}`);
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') throw new Error('admission.kv_gate.enabled must be boolean');
  const settings = { enabled: raw.enabled === true };
  for (const key of ['pool_tokens', 'output_reserve_tokens', 'peer_slots']) {
    if (raw[key] === undefined) continue;
    if (!positiveInteger(raw[key])) throw new Error(`admission.kv_gate.${key} must be a positive whole number`);
    settings[key] = raw[key];
  }
  if (raw.output_discount !== undefined) {
    if (!fraction(raw.output_discount)) throw new Error('admission.kv_gate.output_discount must be a number from 0 to 1');
    settings.output_discount = raw.output_discount;
  }
  if (settings.enabled) {
    for (const key of gateFields) {
      if (!Object.hasOwn(settings, key)) throw new Error(`admission.kv_gate.${key} is required when the KV gate is enabled`);
    }
  }
  return settings;
}

// Resolve a validated (or absent) setting into the complete shape exposed by
// status and used by the arithmetic. A disabled gate keeps every configured
// number visible so the operator can inspect the knobs before enabling it;
// an absent worker simply has nulls.
export function resolveKvGate(raw) {
  const enabled = raw?.enabled === true;
  const value = key => positiveInteger(raw?.[key]) ? raw[key] : null;
  return Object.freeze({
    enabled,
    pool_tokens: value('pool_tokens'),
    output_reserve_tokens: value('output_reserve_tokens'),
    peer_slots: value('peer_slots'),
    output_discount: fraction(raw?.output_discount) ? raw.output_discount : null,
  });
}

// Content-Length is a byte count. Four bytes per token is a deliberately coarse
// fallback, not tokenizer evidence; callers label it as such.
export function promptTokensEstimateFromContentLength(value) {
  if (value === undefined || value === null || value === '') return null;
  const bytes = Number(value);
  if (!Number.isSafeInteger(bytes) || bytes < 0) return null;
  return Math.ceil(bytes / 4);
}

// Per-image allowance, not a measurement. It is intentionally a named constant
// so it can be replaced by a configured or measured value when real traffic
// shows the flat 1600-token charge is wrong.
export const IMAGE_TOKENS = 1600;
const serializedLength = value => {
  if (value === undefined || value === null) return 0;
  try {
    const text = JSON.stringify(value);
    return typeof text === 'string' ? text.length : 0;
  } catch { return 0; }
};

// Estimate prompt text and images from an inspected chat-completions or
// Anthropic /v1/messages body. Text is characters, not tokens. Image payloads
// (usually base64 data URLs) are deliberately not measured: each image part is
// one flat IMAGE_TOKENS charge. Tools, tool_choice, tool_calls, tool_use,
// tool_result and system/developer envelopes are serialized text because they
// are part of the prompt, not request framing.
export function promptTokensFromBody(parsedJson) {
  let textChars = 0, images = 0;
  const countContentParts = parts => {
    for (const part of parts) {
      if (!object(part)) continue;
      if (part.type === 'image_url' || part.type === 'input_image' || part.type === 'image') { images++; continue; }
      if (typeof part.text === 'string') textChars += part.text.length;
      else if (part.type === 'thinking' && typeof part.thinking === 'string') textChars += part.thinking.length;
      else if (part.type === 'tool_use') textChars += serializedLength({ name: part.name, input: part.input });
      else if (part.type === 'tool_result') {
        if (typeof part.content === 'string') textChars += part.content.length;
        else if (Array.isArray(part.content)) countContentParts(part.content);
        else textChars += serializedLength(part.content);
      }
    }
  };
  if (object(parsedJson)) {
    const messages = Array.isArray(parsedJson.messages) ? parsedJson.messages : [];
    for (const message of messages) {
      if (!object(message)) continue;
      const content = message.content;
      const systemLike = message.role === 'system' || message.role === 'developer';
      if (systemLike && typeof content === 'string' && !message.tool_calls) {
        // Serialise the whole system/developer message, including its role.
        textChars += serializedLength(message);
      } else {
        if (typeof content === 'string') textChars += content.length;
        else if (Array.isArray(content)) countContentParts(content);
        textChars += serializedLength(message.tool_calls);
        if (systemLike) {
          const envelope = { role: message.role };
          if (typeof message.name === 'string') envelope.name = message.name;
          textChars += serializedLength(envelope);
        }
      }
    }
    textChars += serializedLength(parsedJson.tools);
    textChars += serializedLength(parsedJson.tool_choice);
    // Also accept top-level system/developer fields used by Anthropic and other callers.
    textChars += serializedLength(parsedJson.system);
    textChars += serializedLength(parsedJson.developer);
    textChars += serializedLength(parsedJson.tool_calls);
  }
  return {
    tokens: Math.ceil(textChars / 4 * 1.1) + images * IMAGE_TOKENS,
    textChars,
    images,
  };
}

// The whole admission rule:
//
//   own     = max(output_reserve_tokens, requested_max_tokens or output_reserve_tokens)
//   peers   = output_reserve_tokens * peer_slots * output_discount
//   reserve = own + peers
//   admit  <=> kv_cache_usage * pool_tokens + prompt_estimate + reserve <= pool_tokens
//
// `requested_max_tokens` is the numeric top-level max_tokens when the body was
// inspected. A larger requested output makes the request wait longer; it is
// never a reason to reject the request.
//
// `headroom_tokens` is the slack left by the comparison for the request under
// evaluation. It is floored for display because token counts are integers; the
// admission comparison itself uses the unrounded formula so the boundary is not
// moved by presentation. Null means the question was not answered (disabled,
// no metric, or no prompt estimate), never zero.
//
// `cannot_fit` is the only refusal: even an empty cache plus this request's
// prompt and reserve exceeds the pool, so no amount of waiting can admit it.
//
// `promptEstimateFromBody` is false for the Content-Length fallback. A fallback
// estimate may make a request wait, but it never proves impossibility because
// bytes are not tokens (base64 images are the common failure). If the fallback
// plus reserve does not fit, the prompt is treated as unknown and the request
// fails open; only an inspected chat body can produce `cannot_fit`.
export function kvAdmissionHeadroom(settings, kvUsage, promptTokensEstimate, requestedMaxTokens = null, promptEstimateFromBody = true) {
  const gate = resolveKvGate(settings);
  const requested = outputTokens(requestedMaxTokens);
  const result = {
    admitted: true,
    reason: 'gate_disabled',
    kv_cache_usage: null,
    pool_tokens: gate.pool_tokens,
    prompt_tokens_estimate: null,
    requested_max_tokens: requested,
    own_reserve_tokens: null,
    peer_reserve_tokens: null,
    reserve_tokens: null,
    used_tokens: null,
    headroom_tokens: null,
    needed_tokens: null,
  };
  if (!gate.enabled) return result;
  if ([gate.pool_tokens, gate.output_reserve_tokens, gate.peer_slots, gate.output_discount].some(value => value === null)) {
    return { ...result, reason: 'settings_incomplete' };
  }
  const usage = fraction(kvUsage) ? kvUsage : null;
  const prompt = Number.isSafeInteger(promptTokensEstimate) && promptTokensEstimate >= 0 ? promptTokensEstimate : null;
  const own = Math.max(gate.output_reserve_tokens, requested ?? gate.output_reserve_tokens);
  const peers = gate.output_reserve_tokens * gate.peer_slots * gate.output_discount;
  const reserve = own + peers;
  Object.assign(result, {
    kv_cache_usage: usage,
    prompt_tokens_estimate: prompt,
    own_reserve_tokens: own,
    peer_reserve_tokens: peers,
    reserve_tokens: reserve,
  });
  // A fallback estimate that cannot fit with the reserve is not proof of an
  // impossible request: Content-Length counts base64 images and other non-text
  // payload the tokenizer never sees. Treat it as unestimated and fail open.
  if (prompt !== null && prompt + reserve > gate.pool_tokens && !promptEstimateFromBody) {
    return { ...result, reason: 'prompt_unestimated', prompt_tokens_estimate: null };
  }
  // A body-derived prompt that cannot fit even with an empty cache can never be
  // admitted. This is distinct from a temporary hold and is checked before
  // metric availability so it does not depend on a scrape.
  if (prompt !== null && prompt + reserve > gate.pool_tokens) {
    const needed = prompt + reserve;
    return {
      ...result,
      admitted: false,
      reason: 'cannot_fit',
      needed_tokens: Math.ceil(needed),
      headroom_tokens: Math.floor(gate.pool_tokens - needed),
    };
  }
  if (usage === null) return { ...result, reason: 'metric_unavailable' };
  // An unknown upload length must not be guessed. The request is left to carry
  // its own context-overflow error rather than starve behind this gate.
  if (prompt === null) return { ...result, reason: 'prompt_unestimated' };
  const used = usage * gate.pool_tokens + prompt + reserve;
  const headroom = gate.pool_tokens - used;
  return {
    ...result,
    admitted: headroom >= 0,
    reason: headroom >= 0 ? 'fits' : 'insufficient_kv',
    used_tokens: used,
    headroom_tokens: Math.floor(headroom),
  };
}

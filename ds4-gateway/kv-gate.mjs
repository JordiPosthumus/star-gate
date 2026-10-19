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
// estimate, not tokenizer evidence; callers label it as such.
export function promptTokensEstimateFromContentLength(value) {
  if (value === undefined || value === null || value === '') return null;
  const bytes = Number(value);
  if (!Number.isSafeInteger(bytes) || bytes < 0) return null;
  return Math.ceil(bytes / 4);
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
// It is skipped when the estimate is larger than the pool itself, because that
// can only mean the byte/4 estimate was not measuring text (see below).
export function kvAdmissionHeadroom(settings, kvUsage, promptTokensEstimate, requestedMaxTokens = null) {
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
  // An estimate that on its own exceeds the pool is not evidence of an
  // impossible request: Content-Length counts base64 images and other non-text
  // payload that the tokenizer never sees, so the byte/4 estimate can be an
  // order of magnitude high. Treat it as unestimated and let the engine decide.
  if (prompt !== null && prompt > gate.pool_tokens) {
    return { ...result, reason: 'prompt_unestimated' };
  }
  // A prompt that cannot fit even with an empty cache can never be admitted.
  // This is distinct from a temporary hold and is checked before metric
  // availability so it does not depend on a scrape.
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

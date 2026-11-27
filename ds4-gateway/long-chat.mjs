// Per-worker LongChat admission: bound how many very large prompts a worker
// may carry at once.
//
// Motivating incident: four concurrent ~300K-token prompts satisfied the
// sequence-slot count and the KV-pool arithmetic, yet together they exhausted
// host memory and the engine died. The KV gate models the cache, not the host;
// this gate caps the number of large prefills whose pages are resident at the
// same time, so a burst of huge prompts cannot outrun the machine.
//
// `longChatAdmission` is the single implementation of the rule. The
// dispatcher, the operator status payload and the tests all call it so the
// numbers cannot drift apart.
export const LONG_CHAT_FIELDS = Object.freeze(['enabled', 'min_prompt_tokens', 'slots']);
const fields = new Set(LONG_CHAT_FIELDS);
const limiterFields = new Set(LONG_CHAT_FIELDS.filter(field => field !== 'enabled'));
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
const tokenCount = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

export function longChatSettings(raw) {
  if (!object(raw)) throw new Error('admission.long_chat must be an object');
  for (const key of Object.keys(raw)) {
    if (!fields.has(key)) throw new Error(`Unsupported admission.long_chat field: ${key}`);
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') throw new Error('admission.long_chat.enabled must be boolean');
  const settings = { enabled: raw.enabled === true };
  for (const key of ['min_prompt_tokens', 'slots']) {
    if (raw[key] === undefined) continue;
    if (!positiveInteger(raw[key])) throw new Error(`admission.long_chat.${key} must be a positive whole number`);
    settings[key] = raw[key];
  }
  if (settings.enabled) {
    for (const key of limiterFields) {
      if (!Object.hasOwn(settings, key)) throw new Error(`admission.long_chat.${key} is required when the LongChat limiter is enabled`);
    }
  }
  return settings;
}

// Resolve a validated (or absent) setting into the complete shape exposed by
// status and used by the arithmetic. A disabled limiter keeps its configured
// numbers visible so the operator can inspect the knobs before enabling it;
// an absent worker simply has nulls.
export function resolveLongChat(raw) {
  const enabled = raw?.enabled === true;
  const value = key => positiveInteger(raw?.[key]) ? raw[key] : null;
  return Object.freeze({
    enabled,
    min_prompt_tokens: value('min_prompt_tokens'),
    slots: value('slots'),
  });
}

// The whole admission rule:
//
//   admit <=> limiter disabled
//          or prompt size unknown
//          or prompt < min_prompt_tokens
//          or in_flight < slots
//
// An unknown prompt size is never blocked, for the same reason the KV gate
// fails open: a Content-Length fallback is not tokenizer evidence, and making
// it hold work would starve requests the engine can serve. Likewise a
// half-configured limiter must not hold anything it cannot judge.
//
// `in_flight` is the number of long chats already running on the worker, not
// counting the request under evaluation. It is sanitised to zero when the
// caller cannot supply a count, because a garbage count must never fabricate a
// hold.
export function longChatAdmission(settings, inFlightLong, promptTokens, options = {}) {
  const gate = resolveLongChat(settings);
  const inFlight = tokenCount(inFlightLong) ?? 0;
  const prompt = tokenCount(promptTokens);
  const warmShortDelta = options?.warmShortDelta === true;
  const result = {
    enabled: gate.enabled,
    admitted: true,
    reason: 'disabled',
    min_prompt_tokens: gate.min_prompt_tokens,
    slots: gate.slots,
    in_flight: inFlight,
    prompt_tokens: prompt,
  };
  if (!gate.enabled) return Object.freeze(result);
  // longChatSettings refuses this shape, but status or older state may still
  // hold it. Without both knobs the rule cannot be evaluated, so fail open.
  if (gate.min_prompt_tokens === null || gate.slots === null) return Object.freeze({ ...result, reason: 'settings_incomplete' });
  if (prompt === null) return Object.freeze({ ...result, reason: 'prompt_unestimated' });
  if (prompt < gate.min_prompt_tokens) return Object.freeze({ ...result, reason: 'below_threshold' });
  // A recently-active same-node session adding a small delta (<= 6,144 tokens)
  // already has its KV pages resident and coalesces cleanly in one GPU prefill
  // step; it should not block behind or occupy a heavy cold-prefill slot.
  if (warmShortDelta) return Object.freeze({ ...result, admitted: true, reason: 'warm_short_delta' });
  const available = inFlight < gate.slots;
  return Object.freeze({ ...result, admitted: available, reason: available ? 'slot_available' : 'long_chat_slots_busy' });
}

// Classification only: it says nothing about whether a slot is free. The
// dispatcher still asks longChatAdmission before acting on the answer, and an
// unknown or non-integer size is not evidence that a prompt is long.
export function isLongChat(settings, promptTokens) {
  const gate = resolveLongChat(settings);
  const prompt = tokenCount(promptTokens);
  return gate.enabled && gate.min_prompt_tokens !== null && prompt !== null && prompt >= gate.min_prompt_tokens;
}

// Snapshot of the long chats already in flight on a worker. A job that carries
// a boolean admission decision is trusted over its estimate: a held job is not
// in flight yet, and an admitted long chat keeps its slot even when its prompt
// estimate came from a fallback that has since been discarded.
export function countInFlightLong(activeJobs, settings) {
  if (!Array.isArray(activeJobs)) return 0;
  const gate = resolveLongChat(settings);
  // Nothing can be a long chat while the limiter is off or its threshold is
  // unknown. The slot count is irrelevant to classification.
  if (!gate.enabled || gate.min_prompt_tokens === null) return 0;
  let total = 0;
  for (const job of activeJobs) {
    if (!object(job)) continue;
    const decision = job.longChat;
    if (object(decision) && typeof decision.admitted === 'boolean') {
      if (!decision.admitted) continue;
      // gateway.mjs records the longChat decision for short prompts too
      // (reason: 'below_threshold') and fail-open states. Only a request that
      // actually crossed the long-chat threshold occupies a long-chat slot.
      if (typeof decision.reason === 'string' && decision.reason !== 'slot_available') continue;
      const decidedPrompt = tokenCount(decision.prompt_tokens);
      if (decidedPrompt !== null && !isLongChat(gate, decidedPrompt)) continue;
      total++;
      continue;
    }
    const estimate = tokenCount(job.promptTokensEstimate ?? job.kvAdmission?.prompt_tokens_estimate ?? job.longChat?.prompt_tokens);
    if (estimate !== null && isLongChat(gate, estimate)) total++;
  }
  return total;
}

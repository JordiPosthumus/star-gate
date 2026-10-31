import os from 'node:os';
import path from 'node:path';

export const SIDECAR_DEFAULTS = Object.freeze({
  stargate_url: 'http://127.0.0.1:30000/v1',
  status_url: 'http://127.0.0.1:30010/api/status',
  gateway_status_url: null,
  api_key: null,
  model: null,
  sandbox: null,
  capacity_scope: 'ring',
  min_free_slots: 2,
  sustain_ms: 60_000,
  cooldown_ms: 300_000,
  max_reviews_per_hour: 6,
  helper_timeout_ms: 180_000,
  status_timeout_ms: 3_000,
  capacity_poll_ms: 15_000,
  review_debounce_ms: 1_500,
  max_brief_chars: 40_000,
  max_note_chars: 2_400,
  max_findings: 3,
  model_context: 524_288,
  model_max_tokens: 32_768,
  helper_thinking: 'low',
  allow_last_slot: true,
  ring_routes: Object.freeze({}),
});

function integer(value, fallback, min, max, name, errors) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    errors.push(`${name} must be a whole number between ${min} and ${max}`);
    return fallback;
  }
  return parsed;
}

function boolean(value, fallback, name, errors) {
  if (value === undefined || value === null || value === '') return fallback;
  if (['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase())) return true;
  if (['0', 'false', 'no', 'off'].includes(String(value).toLowerCase())) return false;
  errors.push(`${name} must be 0 or 1`);
  return fallback;
}

function url(value, fallback, name, errors) {
  const text = String(value ?? fallback ?? '').trim().replace(/\/+$/, '');
  try {
    const parsed = new URL(text);
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('protocol');
    return text;
  } catch {
    errors.push(`${name} must be an http(s) URL`);
    return fallback;
  }
}

function routes(value, errors) {
  if (value === undefined || value === null || value === '') return {};
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('object');
    const result = {};
    for (const [ring, route] of Object.entries(parsed)) {
      if (typeof ring !== 'string' || !ring || typeof route !== 'string' || !route) throw new Error('entry');
      result[ring] = route;
    }
    return result;
  } catch {
    errors.push('SIDECAR_RING_ROUTES must be a JSON object mapping ring IDs to DSG model-route names');
    return {};
  }
}

/**
 * Read SideCar configuration from the environment. Missing credentials are
 * reported separately from malformed configuration so `/sidecar status` can
 * explain what is needed without pretending the extension is ready.
 */
export function parseSidecarConfig(env = process.env, { home = os.homedir() } = {}) {
  const errors = [];
  const config = {
    stargate_url: url(env.SIDECAR_STARGATE_URL, SIDECAR_DEFAULTS.stargate_url, 'SIDECAR_STARGATE_URL', errors),
    status_url: url(env.SIDECAR_STATUS_URL, SIDECAR_DEFAULTS.status_url, 'SIDECAR_STATUS_URL', errors),
    gateway_status_url: env.SIDECAR_GATEWAY_STATUS_URL
      ? url(env.SIDECAR_GATEWAY_STATUS_URL, null, 'SIDECAR_GATEWAY_STATUS_URL', errors)
      : null,
    api_key: env.SIDECAR_API_KEY ?? env.STARGATE_API_KEY ?? env.DSG_API_KEY ?? null,
    model: env.SIDECAR_MODEL?.trim() || null,
    sandbox: path.resolve(env.SIDECAR_SANDBOX?.trim() || path.join(home, 'SideCar')),
    capacity_scope: ['ring', 'slot'].includes(env.SIDECAR_CAPACITY_SCOPE) ? env.SIDECAR_CAPACITY_SCOPE : 'ring',
    min_free_slots: integer(env.SIDECAR_MIN_FREE_SLOTS, SIDECAR_DEFAULTS.min_free_slots, 1, 64, 'SIDECAR_MIN_FREE_SLOTS', errors),
    sustain_ms: integer(env.SIDECAR_SUSTAIN_MS, SIDECAR_DEFAULTS.sustain_ms, 0, 3_600_000, 'SIDECAR_SUSTAIN_MS', errors),
    cooldown_ms: integer(env.SIDECAR_COOLDOWN_MS, SIDECAR_DEFAULTS.cooldown_ms, 0, 86_400_000, 'SIDECAR_COOLDOWN_MS', errors),
    max_reviews_per_hour: integer(env.SIDECAR_MAX_REVIEWS_PER_HOUR, SIDECAR_DEFAULTS.max_reviews_per_hour, 1, 60, 'SIDECAR_MAX_REVIEWS_PER_HOUR', errors),
    helper_timeout_ms: integer(env.SIDECAR_HELPER_TIMEOUT_MS, SIDECAR_DEFAULTS.helper_timeout_ms, 10_000, 900_000, 'SIDECAR_HELPER_TIMEOUT_MS', errors),
    status_timeout_ms: integer(env.SIDECAR_STATUS_TIMEOUT_MS, SIDECAR_DEFAULTS.status_timeout_ms, 500, 30_000, 'SIDECAR_STATUS_TIMEOUT_MS', errors),
    capacity_poll_ms: integer(env.SIDECAR_CAPACITY_POLL_MS, SIDECAR_DEFAULTS.capacity_poll_ms, 5_000, 300_000, 'SIDECAR_CAPACITY_POLL_MS', errors),
    review_debounce_ms: integer(env.SIDECAR_REVIEW_DEBOUNCE_MS, SIDECAR_DEFAULTS.review_debounce_ms, 0, 60_000, 'SIDECAR_REVIEW_DEBOUNCE_MS', errors),
    max_brief_chars: integer(env.SIDECAR_MAX_BRIEF_CHARS, SIDECAR_DEFAULTS.max_brief_chars, 4_000, 200_000, 'SIDECAR_MAX_BRIEF_CHARS', errors),
    max_note_chars: integer(env.SIDECAR_MAX_NOTE_CHARS, SIDECAR_DEFAULTS.max_note_chars, 400, 20_000, 'SIDECAR_MAX_NOTE_CHARS', errors),
    max_findings: integer(env.SIDECAR_MAX_FINDINGS, SIDECAR_DEFAULTS.max_findings, 1, 5, 'SIDECAR_MAX_FINDINGS', errors),
    model_context: integer(env.SIDECAR_MODEL_CONTEXT, SIDECAR_DEFAULTS.model_context, 1_024, 8_388_608, 'SIDECAR_MODEL_CONTEXT', errors),
    model_max_tokens: integer(env.SIDECAR_MODEL_MAX_TOKENS, SIDECAR_DEFAULTS.model_max_tokens, 256, 262_144, 'SIDECAR_MODEL_MAX_TOKENS', errors),
    helper_thinking: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(env.SIDECAR_HELPER_THINKING)
      ? env.SIDECAR_HELPER_THINKING
      : SIDECAR_DEFAULTS.helper_thinking,
    allow_last_slot: boolean(env.SIDECAR_EAGER_LAST_SLOT, SIDECAR_DEFAULTS.allow_last_slot, 'SIDECAR_EAGER_LAST_SLOT', errors),
    ring_routes: routes(env.SIDECAR_RING_ROUTES, errors),
  };
  if (env.SIDECAR_CAPACITY_SCOPE && !['ring', 'slot'].includes(env.SIDECAR_CAPACITY_SCOPE)) {
    errors.push('SIDECAR_CAPACITY_SCOPE must be ring or slot');
  }
  if (env.SIDECAR_HELPER_THINKING && !['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(env.SIDECAR_HELPER_THINKING)) {
    errors.push('SIDECAR_HELPER_THINKING must be off, minimal, low, medium, high, xhigh or max');
  }
  const missing = [];
  if (!config.api_key) missing.push('SIDECAR_API_KEY');
  return { ok: errors.length === 0, errors, missing, config };
}

export function sandboxPromptPath(config, id) {
  return path.join(config.sandbox, 'prompts', `${id}.md`);
}

export function sandboxReviewPath(config, id) {
  return path.join(config.sandbox, 'reviews', `${id}.json`);
}

// Deterministic ring-watchdog policy. This module decides what a watchdog may
// do; it never probes, restarts, drains or changes a ring. The caller supplies
// observations and executes an explicit restart only when this policy returns
// one. No model, prompt or network call is involved.
export const RING_WATCHDOG_MODES = Object.freeze(['recipe', 'media', 'dev', 'paused']);
const MODES = new Set(RING_WATCHDOG_MODES);
const PROBES = new Set(['healthy', 'failed', 'unknown']);
const CONTAINERS = new Set(['running', 'not_running', 'unknown']);

const finite = (value, min, max, fallback) => {
  const number = Number(value);
  return Number.isFinite(number) && number >= min && number <= max ? number : fallback;
};
const text = (value, fallback = null) => typeof value === 'string' && value.trim() ? value.trim() : fallback;

/**
 * Decide one ring's next watchdog action.
 *
 * `probe` is the result of the ring's own mode-appropriate readiness probe:
 *   healthy  — the ring answered as its current mode expects
 *   failed   — the probe failed
 *   unknown  — no defensible probe result (never treated as healthy)
 *
 * `container` is optional corroboration from the ring head. `running` with a
 * failed API is treated as a tunnel/API fault, not a reason to restart.
 * `failures` is the consecutive failure count including this probe. `recipePeerCount`
 * defaults to 0 so a media restart is blocked unless the caller confirms another
 * recipe ring is still serving.
 */
export function watchdogPolicy({
  ringId = null,
  mode = 'recipe',
  supportedModes = ['recipe'],
  armed = false,
  paused = false,
  maintenance = false,
  probe = 'unknown',
  failures = 0,
  container = 'unknown',
  lastRestartAt = null,
  now = Date.now(),
  failureThreshold = 2,
  rateLimitMs = 600000,
  recipePeerCount = 0,
  mediaEngineConfigured = false,
} = {}) {
  const at = finite(now, 0, Number.MAX_SAFE_INTEGER, Date.now());
  const threshold = Math.max(1, Math.floor(finite(failureThreshold, 1, 100, 2)));
  const rateLimit = Math.max(0, finite(rateLimitMs, 0, 7 * 24 * 60 * 60 * 1000, 600000));
  const count = Math.max(0, Math.floor(finite(failures, 0, 1_000_000, 0)));
  const supported = Array.isArray(supportedModes) ? supportedModes.filter(value => MODES.has(value)) : [];
  const modeCompatible = supported.includes(mode);
  const normalizedProbe = PROBES.has(probe) ? probe : 'unknown';
  const normalizedContainer = CONTAINERS.has(container) ? container : 'unknown';
  const base = {
    schema: 1,
    ring_id: text(ringId, null),
    mode,
    action: 'observe',
    restart: null,
    reason: null,
    detail: '',
    failures: count,
    mode_compatible: modeCompatible,
    needs_operator: false,
    at,
  };
  const result = (action, reason, detail, extra = {}) => ({
    ...base,
    action,
    reason,
    detail,
    needs_operator: action === 'notify' || action === 'blocked',
    ...extra,
  });

  if (!MODES.has(mode)) return result('blocked', 'invalid_mode', `Unknown ring mode "${mode}". No restart.`);
  if (!modeCompatible) return result('blocked', 'mode_not_supported', `The watchdog does not support ${mode} mode for this ring. No restart.`);

  if (paused) {
    return normalizedProbe === 'failed'
      ? result('notify', 'watchdog_paused', 'The watchdog is paused; the ring is dark and no restart was attempted.')
      : result('observe', 'watchdog_paused', 'The watchdog is paused; this observation cannot authorize a restart.');
  }

  if (mode === 'dev') {
    return normalizedProbe === 'failed'
      ? result('notify', 'dev_mode_no_restart', 'Development mode has no automatic restart policy.')
      : result('observe', 'dev_mode', 'Development mode is observed only.');
  }

  if (mode === 'paused') {
    return normalizedProbe === 'healthy'
      ? result('notify', 'paused_but_answering', 'The ring is marked paused but its endpoint is answering. No restart.')
      : result('observe', 'paused_expected', 'The ring is marked paused; a dark endpoint is expected and no restart was attempted.');
  }

  if (maintenance) return result('observe', 'maintenance', 'The ring is under maintenance; no automatic restart.');

  if (normalizedProbe === 'healthy') return result('observe', 'healthy', 'The ring answered its mode-appropriate probe.');
  if (normalizedProbe === 'unknown') return result('observe', 'probe_unknown', 'No defensible probe result; no restart.');

  if (count < threshold) {
    return result('observe', 'failure_below_threshold', `${count} consecutive failure${count === 1 ? '' : 's'}; the threshold is ${threshold}.`);
  }
  if (normalizedContainer === 'running') {
    return result('notify', 'container_running_api_unreachable', 'The container is running but the API probe failed; treat this as a tunnel/API fault, not a ring restart.');
  }
  if (normalizedContainer === 'unknown') {
    return result('notify', 'container_state_unknown', 'The API probe failed and the container state could not be confirmed. No restart.');
  }
  if (!armed) {
    return result('notify', 'watchdog_disarmed', 'The ring is dark and the watchdog is not armed; no restart was attempted.');
  }

  const last = finite(lastRestartAt, 0, Number.MAX_SAFE_INTEGER, null);
  if (last !== null && at - last < rateLimit) {
    return result('notify', 'restart_rate_limited', `The last restart was ${Math.round((at - last) / 1000)}s ago; the ${Math.round(rateLimit / 1000)}s limit has not elapsed.`);
  }

  if (mode === 'media') {
    if (!mediaEngineConfigured) return result('blocked', 'media_engine_missing', 'Media mode has no configured engine target; no restart.');
    if (Math.max(0, Math.floor(finite(recipePeerCount, 0, 100, 0))) < 1) {
      return result('blocked', 'last_recipe_guard', 'Restarting this media ring would leave no recipe ring serving; no restart.');
    }
    return result('restart', 'media_dark', 'The media ring is dark and armed; restart the media engine only.', {restart: 'media'});
  }

  return result('restart', 'recipe_dark', 'The recipe ring is dark and armed; restart the recipe ring.', {restart: 'recipe'});
}

/** Coverage is a read-only description for the Rings console, not an action. */
export function watchdogCoverage({mode = 'recipe', supportedModes = [], armed = false, paused = false, stale = false} = {}) {
  const supported = Array.isArray(supportedModes) ? supportedModes.filter(value => MODES.has(value)) : [];
  return {
    schema: 1,
    mode,
    supported_modes: supported,
    mode_compatible: supported.includes(mode),
    armed: armed === true,
    paused: paused === true,
    stale: stale === true,
    state: !supported.includes(mode) ? 'unsupported_mode' : paused ? 'paused' : !armed ? 'disarmed' : stale ? 'stale' : 'observing',
  };
}

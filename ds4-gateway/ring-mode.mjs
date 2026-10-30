// Plan-only ring-mode transitions. This module validates a request and returns
// the ordered phases a future executor would run. It never drains, stops,
// starts or probes a ring, and it never contains a shell command.
import {createHash, randomUUID} from 'node:crypto';

export const RING_MODES = Object.freeze(['recipe', 'media', 'dev', 'paused']);
export const RING_TRANSITION_PHASES = Object.freeze([
  'draining',
  'stopping_recipe',
  'stopping_media',
  'starting_recipe',
  'starting_media',
  'starting_dev',
  'verifying',
  'ready',
]);
const MODES = new Set(RING_MODES);
const ENGINE = /^[a-zA-Z0-9][\w-]{0,31}$/;
const PROFILE = /^[a-zA-Z0-9][\w./-]{0,159}$/;
const KEY = /^[a-zA-Z0-9][\w:.-]{7,127}$/;

const text = (value, max = 160) => typeof value === 'string' && value.trim() && value.length <= max ? value.trim() : null;
const guard = (id, ok, detail) => ({id, ok: ok === true, detail});
const phase = (name, detail, extra = {}) => ({phase: name, detail, ...extra});

/**
 * Build a plan for one ring. `rings` is the private ring metadata array; the
 * returned object is safe to display but is not an execution receipt.
 *
 * A target other than `recipe` is refused when it would leave no other ring on
 * recipe. A ring under maintenance cannot be switched. Media requires an
 * engine descriptor; recipe and dev require their own profile references.
 */
export function planRingModeTransition({
  rings = [],
  ringId,
  toMode,
  reason = null,
  idempotencyKey = null,
  mediaEngine = null,
  devProfile = null,
  watchdogModeAware = false,
  now = Date.now(),
} = {}) {
  const at = Number.isFinite(now) ? now : Date.now();
  const ring = (Array.isArray(rings) ? rings : []).find(row => row && row.id === ringId);
  const target = MODES.has(toMode) ? toMode : null;
  const from = ring && MODES.has(ring.mode) ? ring.mode : null;
  const key = idempotencyKey === null ? null : typeof idempotencyKey === 'string' && KEY.test(idempotencyKey) ? idempotencyKey : null;
  const engine = mediaEngine && typeof mediaEngine === 'object' && ENGINE.test(String(mediaEngine.kind ?? '')) ? {kind: mediaEngine.kind, target: text(mediaEngine.target, 160) ?? ring?.head ?? null} : null;
  const profile = text(devProfile, 160);
  const recipeProfile = text(ring?.recipe?.profile, 160);

  const recipePeers = (Array.isArray(rings) ? rings : []).filter(row => row && row.id !== ringId && row.mode === 'recipe' && !row.maintenance).length;
  const needsRecipePeer = target !== null && target !== 'recipe';
  const guards = [
    guard('ring_exists', !!ring, ring ? `Ring ${ringId} is known.` : `Ring ${ringId} is not in the private ring metadata.`),
    guard('mode_change', !!ring && from !== null && target !== null && from !== target, !ring ? 'No ring to compare.' : from === target ? `Ring ${ringId} is already in ${from} mode.` : `Transition ${from ?? 'unknown'} to ${target ?? 'unknown'}.`),
    guard('target_mode', target !== null, target ? `${target} is a known ring mode.` : `${toMode ?? 'missing'} is not a ring mode.`),
    guard('maintenance_clear', !!ring && !ring.maintenance, ring?.maintenance ? `Ring ${ringId} is under maintenance; finish or release that work first.` : 'No maintenance state is recorded.'),
    guard('head_present', !needsRecipePeer || !!text(ring?.head, 160), needsRecipePeer ? (ring?.head ? `Ring head ${ring.head} is recorded.` : 'A ring head is required for this transition.') : 'A recipe-to-recipe plan needs no head change.'),
    guard('recipe_peer', !needsRecipePeer || recipePeers > 0, needsRecipePeer ? (recipePeers > 0 ? `${recipePeers} other ring${recipePeers === 1 ? '' : 's'} remain on recipe.` : 'This would leave no other ring on recipe.') : 'The target is recipe; no recipe peer guard is needed.'),
    guard('watchdog_mode', target === 'recipe' || watchdogModeAware === true, target === 'recipe' ? 'The recipe watchdog does not need a mode switch.' : watchdogModeAware ? 'The watchdog is mode-aware.' : 'The watchdog is recipe-only; it must be mode-aware before this ring changes mode.'),
    guard('media_engine', target !== 'media' || engine !== null, target !== 'media' ? 'Media engine is not needed.' : engine ? `Media engine ${engine.kind} is configured for ${engine.target ?? 'the ring head'}.` : 'Media mode requires a configured engine descriptor.'),
    guard('recipe_profile', target !== 'recipe' || !!recipeProfile, target !== 'recipe' ? 'Recipe profile is not needed.' : recipeProfile ? 'A recipe profile reference is recorded.' : 'Starting recipe mode requires the ring recipe profile.'),
    guard('dev_profile', target !== 'dev' || !!profile, target !== 'dev' ? 'Development profile is not needed.' : profile ? 'A development profile reference is recorded.' : 'Starting development mode requires a development profile.'),
    guard('idempotency_key', idempotencyKey === null || !!key, idempotencyKey === null ? 'No idempotency key supplied; this is a one-off plan.' : key ? 'The idempotency key is bounded.' : 'The idempotency key is malformed.'),
  ];
  const blocked = guards.filter(row => !row.ok);
  const operationId = key
    ? createHash('sha256').update(`dsg-ring-mode\0${ringId}\0${from}\0${target}\0${key}`).digest('hex').slice(0, 24)
    : randomUUID();
  const phases = [];
  if (blocked.length) {
    return {
      schema: 1,
      read_only: true,
      execution: 'plan_only',
      ok: false,
      operation_id: operationId,
      ring_id: ringId ?? null,
      from,
      to: target,
      reason: text(reason, 240),
      created_at: at,
      guards,
      blocked_by: blocked.map(row => row.id),
      phases,
      note: 'No ring was drained, stopped, started or probed. Resolve the blocked guards first.',
    };
  }

  phases.push(phase('draining', 'Drain the ring from new gateway dispatch; admitted requests finish in place.'));
  if (from === 'recipe') phases.push(phase('stopping_recipe', 'Stop the recipe using its recorded profile and stop procedure.'));
  if (from === 'media') phases.push(phase('stopping_media', 'Stop the media engine using its recorded adapter.'));
  if (target === 'recipe') phases.push(phase('starting_recipe', 'Start the recipe using its recorded profile and preflight checks.', {profile: recipeProfile}));
  if (target === 'media') phases.push(phase('starting_media', 'Start the media engine on the ring head.', {engine: engine.kind, target: engine.target}));
  if (target === 'dev') phases.push(phase('starting_dev', 'Start the development profile.', {profile}));
  phases.push(phase('verifying', `Verify the ${target} readiness signal before readmitting the ring.`));
  phases.push(phase('ready', `Ring ${ringId} is ready to be readmitted as ${target}.`));

  return {
    schema: 1,
    read_only: true,
    execution: 'plan_only',
    ok: true,
    operation_id: operationId,
    ring_id: ringId,
    from,
    to: target,
    reason: text(reason, 240),
    created_at: at,
    guards,
    blocked_by: [],
    phases,
    note: 'This is a plan. No ring was drained, stopped, started or probed; a future executor must perform each phase and record its own receipt.',
  };
}

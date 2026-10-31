const number = value => (Number.isFinite(value) ? value : null);
const integer = value => (Number.isSafeInteger(value) ? value : null);

function routeForRing(routes, ringId) {
  for (const [name, workers] of Object.entries(routes ?? {})) {
    if (Array.isArray(workers) && workers.length === 1 && workers[0] === ringId) return name;
  }
  return null;
}

/** Normalize one Rings-console ring without inventing missing measurements. */
export function normalizeRing(raw, { routes = {} } = {}) {
  const worker = raw?.worker ?? raw ?? {};
  const execution = worker.execution_capacity ?? {};
  const max = integer(worker.max_concurrent_requests);
  const engine = integer(execution.engine_execution);
  const effective = integer(execution.effective_dispatch);
  const capacities = [max, engine, effective].filter(value => value !== null);
  const capacity = capacities.length ? Math.min(...capacities) : null;
  const load = number(worker.load);
  const running = number(execution.running);
  const inUse = load === null && running === null ? null : Math.max(load ?? 0, running ?? 0);
  const queued = integer(worker.queued);
  const waiting = integer(execution.waiting);
  const free = capacity === null || inUse === null ? null : Math.max(0, capacity - inUse);
  return {
    id: typeof raw?.id === 'string' ? raw.id : null,
    label: typeof raw?.label === 'string' ? raw.label : (typeof raw?.id === 'string' ? raw.id : 'Unknown ring'),
    present: raw?.present !== false,
    healthy: raw?.healthy === true || worker.is_healthy === true,
    drained: worker.drained === true,
    operator_paused: worker.operator_paused === true,
    mode: typeof raw?.mode === 'string' ? raw.mode : null,
    capacity,
    load,
    running,
    in_use: inUse,
    queued,
    engine_waiting: waiting,
    free,
    max_concurrent_requests: max,
    engine_execution: engine,
    effective_dispatch: effective,
    served_model: typeof worker.served_model === 'string' ? worker.served_model : null,
    route: routeForRing(routes, raw?.id),
  };
}

/** Normalize the dashboard snapshot into the only fields SideCar needs. */
export function normalizeStatus(snapshot, { fetchedAt = Date.now(), now = Date.now(), staleAfterMs = 30_000 } = {}) {
  const rings = Array.isArray(snapshot?.ring_console?.rings)
    ? snapshot.ring_console.rings
    : Array.isArray(snapshot?.rings)
      ? snapshot.rings
      : [];
  const routeSource = snapshot?.model_routes ?? snapshot?.gateway?.model_routes;
  const routes = routeSource && typeof routeSource === 'object' && !Array.isArray(routeSource) ? routeSource : {};
  const normalized = rings.map(ring => normalizeRing(ring, { routes }));
  return {
    rings: normalized,
    routes,
    model: typeof snapshot?.gateway?.model === 'string'
      ? snapshot.gateway.model
      : normalized.find(ring => ring.served_model)?.served_model ?? null,
    fetched_at: fetchedAt,
    stale: now - fetchedAt > staleAfterMs,
  };
}

/**
 * Evaluate a ring against the active mode.
 *
 * `whenfree` requires the chosen capacity level and never queues.
 * `on` only requires a healthy recipe ring; it may queue behind active work.
 */
export function evaluateRing(ring, {
  mode = 'whenfree',
  scope = 'ring',
  minFreeSlots = 2,
} = {}) {
  const reasons = [];
  if (!ring?.id) reasons.push('ring id is unknown');
  if (!ring?.present) reasons.push('ring is not present');
  if (!ring?.healthy) reasons.push('ring is not healthy');
  if (ring?.drained) reasons.push('ring is drained or paused');
  if (ring?.mode !== 'recipe') reasons.push(`ring mode is ${ring?.mode ?? 'unknown'}, not recipe`);
  if (mode === 'on') {
    return { eligible: reasons.length === 0, reasons, required: 0, mode, scope: null };
  }
  if (mode !== 'whenfree') reasons.push(`mode is ${mode || 'unknown'}, not off, whenfree or on`);
  if (ring?.queued === null) reasons.push('queue depth is unknown');
  else if (ring.queued > 0) reasons.push(`${ring.queued} queued request${ring.queued === 1 ? '' : 's'}`);
  if (ring?.engine_waiting === null) reasons.push('engine waiting depth is unknown');
  else if (ring.engine_waiting > 0) reasons.push(`${ring.engine_waiting} engine request${ring.engine_waiting === 1 ? '' : 's'} waiting`);
  if (ring?.free === null) reasons.push('free slot count is unknown');
  if (!['ring', 'slot'].includes(scope)) reasons.push(`capacity scope is ${scope || 'unknown'}, not ring or slot`);
  let required = 1;
  if (scope === 'ring') {
    if (ring?.in_use === null) reasons.push('active request count is unknown');
    else if (ring?.in_use !== 0) reasons.push(`ring has ${ring.in_use} active request${ring.in_use === 1 ? '' : 's'}`);
  } else if (scope === 'slot') {
    required = minFreeSlots;
    if (ring?.free !== null && ring.free < required) reasons.push(`${ring.free} free slot${ring.free === 1 ? '' : 's'}, needs ${required}`);
  }
  if (ring?.free !== null && ring.free < 1) reasons.push('no free admission slot');
  return {
    eligible: reasons.length === 0,
    reasons,
    required,
    mode,
    scope,
  };
}

/**
 * Pick a ring. Prefer a ring other than the one that served the main session,
 * then the most free slots. `whenfree` also requires the same ring to have
 * stayed spare for sustainMs; `on` may queue behind active work.
 */
export function selectRing(rings, {
  mode = 'whenfree',
  scope = 'ring',
  lastRing = null,
  minFreeSlots = 2,
  spareSince = new Map(),
  now = Date.now(),
  sustainMs = 60_000,
} = {}) {
  const evaluated = (Array.isArray(rings) ? rings : []).map(ring => {
    const result = evaluateRing(ring, { mode, scope, minFreeSlots });
    let sustained = true;
    if (mode === 'whenfree') {
      const since = spareSince instanceof Map ? spareSince.get(ring.id) : spareSince?.[ring.id];
      sustained = Number.isFinite(since) && now - since >= sustainMs;
      if (result.eligible && !sustained) result.reasons.push(`spare for less than ${Math.round(sustainMs / 1000)}s`);
    }
    return { ring, ...result, sustained };
  });
  const eligible = evaluated
    .filter(row => row.eligible && row.sustained)
    .sort((a, b) => {
      const aSame = a.ring.id === lastRing ? 1 : 0;
      const bSame = b.ring.id === lastRing ? 1 : 0;
      if (aSame !== bSame) return aSame - bSame;
      if ((b.ring.free ?? -1) !== (a.ring.free ?? -1)) return (b.ring.free ?? -1) - (a.ring.free ?? -1);
      if (mode === 'on' && (a.ring.queued ?? 0) !== (b.ring.queued ?? 0)) return (a.ring.queued ?? 0) - (b.ring.queued ?? 0);
      return String(a.ring.id).localeCompare(String(b.ring.id));
    });
  const selected = eligible[0]?.ring ?? null;
  return {
    ring: selected,
    evaluated,
    rejected: evaluated.filter(row => !row.eligible || !row.sustained),
    reason: selected
      ? `selected ${selected.label} (${selected.free ?? '?'}/${selected.capacity ?? '?'} free${mode === 'on' ? '; on may queue' : ''})`
      : evaluated.length
        ? evaluated.map(row => `${row.ring.label}: ${row.reasons.join(', ')}`).join('; ')
        : 'no rings reported',
  };
}

export function capacityLine(ring) {
  if (!ring) return 'no ring selected';
  const free = ring.free === null ? 'free unknown' : `${ring.free}/${ring.capacity} free`;
  const use = ring.in_use === null ? 'use unknown' : `${ring.in_use} active`;
  return `${ring.label} · ${free} · ${use} · ${ring.queued ?? '?'} queued · ${ring.mode ?? 'mode unknown'}${ring.route ? ` · route ${ring.route}` : ''}`;
}

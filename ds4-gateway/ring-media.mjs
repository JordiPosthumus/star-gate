// Ring-centric media catalog and plan helper. The old media UI is host-centric;
// this module presents the ring as the serving unit and never claims that an
// engine is ready just because a container name exists in configuration.
import {planRingModeTransition} from './ring-mode.mjs';

export const RING_MEDIA_ENGINES = Object.freeze([
  {id: 'ace-step', label: 'ACE-Step', kind: 'music'},
  {id: 'h3', label: 'MiniMax H3', kind: 'video'},
]);
const TERMINAL = new Set(['returned', 'failed_returned', 'failed_unchanged', 'cancelled', 'failed']);
const text = (value, max = 160) => typeof value === 'string' && value.trim() && value.length <= max ? value.trim() : null;

export function ringMediaEngines(raw = null) {
  const rows = Array.isArray(raw) ? raw : RING_MEDIA_ENGINES;
  const seen = new Set(), engines = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object' || row.supported === false) continue;
    const id = text(row.id, 40), kind = text(row.kind, 16), label = text(row.label, 80) ?? id;
    if (!id || !kind || !['music', 'video'].includes(kind) || seen.has(id)) continue;
    seen.add(id);
    engines.push({id, label, kind});
  }
  return engines.length ? engines : RING_MEDIA_ENGINES.map(row => ({...row}));
}

export function ringMediaEngine(id, raw = null) {
  return ringMediaEngines(raw).find(engine => engine.id === id) ?? null;
}

const engineMatches = (ring, engine) => {
  const configured = ring?.media?.engine;
  if (!configured) return false;
  if (configured === engine.id) return true;
  return engine.kind === 'video' && configured === 'comfyui';
};

function jobsForRing(jobs, ringId) {
  return (Array.isArray(jobs) ? jobs : []).filter(job => job && (job.ring_id === ringId || job.execution?.ring_id === ringId));
}

export function ringMediaCatalog({rings = [], media = {}, now = Date.now()} = {}) {
  const engines = ringMediaEngines(media.engines);
  const allJobs = Array.isArray(media.jobs) ? media.jobs : [];
  const rows = (Array.isArray(rings) ? rings : []).map(ring => {
    if (!ring || typeof ring.id !== 'string') return null;
    const maintenance = !!ring.maintenance;
    const recipePeers = (Array.isArray(rings) ? rings : []).filter(other => other && other.id !== ring.id && other.mode === 'recipe' && !other.maintenance).length;
    const watchdogModeAware = ring.watchdog?.mode_aware === true;
    const mediaTarget = ring.media?.target ?? ring.head ?? null;
    const mediaEngine = ring.media?.engine ?? null;
    const planBlockers = [];
    if (maintenance) planBlockers.push('Ring is under recipe work; finish or release it first.');
    if (!ring.media?.configured) planBlockers.push('No media target is recorded for this ring.');
    if (!mediaEngine) planBlockers.push('No media engine is recorded for this ring.');
    if (!mediaTarget) planBlockers.push('No media target host is recorded for this ring.');
    if (recipePeers < 1) planBlockers.push('No other ring is on recipe; at least one must stay on recipe.');
    if (!watchdogModeAware) planBlockers.push('The watchdog is recipe-only; it must be mode-aware before this ring changes mode.');
    if (media.enabled === false) planBlockers.push('Media placement is switched off.');
    const switchBlockers = [...planBlockers, 'The ring media executor is not connected; this is a plan-only view.'];
    const ringJobs = jobsForRing(allJobs, ring.id);
    const activeJob = ringJobs.find(job => !TERMINAL.has(job.state)) ?? null;
    return {
      id: ring.id,
      label: ring.label ?? ring.id,
      mode: ring.mode ?? 'unknown',
      head: ring.head ?? null,
      maintenance: ring.maintenance ?? null,
      production: ring.production === true,
      media: {
        configured: ring.media?.configured === true,
        engine: mediaEngine,
        target: mediaTarget,
        state: ring.media?.state ?? 'not_configured',
        note: ring.media?.note ?? null,
        plan_blockers: planBlockers,
        switch_blockers: switchBlockers,
        can_plan: planBlockers.length === 0,
        can_switch: false,
        engines: engines.map(engine => ({
          ...engine,
          configured: engineMatches(ring, engine),
          ready: ring.mode === 'media' && engineMatches(ring, engine) && planBlockers.length === 0,
          reason: ring.mode === 'media'
            ? engineMatches(ring, engine) ? 'Ring is in media mode; executor evidence is required before a job.' : 'A different media engine is recorded for this ring.'
            : 'Ring is not in media mode.',
        })),
        active_job: activeJob ? {id: activeJob.id, kind: activeJob.kind, state: activeJob.state, phase: activeJob.execution?.phase ?? null} : null,
        queue: ringJobs.filter(job => job.state === 'queued').map(job => ({id: job.id, kind: job.kind, state: job.state})),
      },
    };
  }).filter(Boolean);
  return {
    schema: 1,
    read_only: true,
    execution: 'plan_only',
    generated_at: now,
    engines,
    rings: rows,
    notes: [
      'The ring is the media serving unit; the old host list is not the primary model.',
      'Existing media jobs without a ring tag are not assigned to a ring by this view.',
      'No ring is drained, stopped, started or switched by this read-only catalog.',
    ],
  };
}

export function planRingMedia({rings = [], ringId, engineId, media = {}, reason = null, idempotencyKey = null, now = Date.now()} = {}) {
  const ring = (Array.isArray(rings) ? rings : []).find(row => row && row.id === ringId);
  const engine = ringMediaEngine(engineId, media.engines);
  if (!ring) return {schema: 1, read_only: true, execution: 'plan_only', ok: false, blocked_by: ['ring_exists'], guards: [], phases: [], note: 'Unknown ring.'};
  if (!engine) return {schema: 1, read_only: true, execution: 'plan_only', ok: false, blocked_by: ['media_engine'], guards: [], phases: [], note: 'Choose a supported media engine.'};
  const recorded = ring.media?.engine ?? null;
  const matches = recorded === engine.id || (engine.kind === 'video' && recorded === 'comfyui');
  if (!recorded || !matches) return {schema: 1, read_only: true, execution: 'plan_only', ok: false, ring_id: ringId, from: ring.mode ?? null, to: 'media', blocked_by: ['media_target'], guards: [{id: 'media_target', ok: false, detail: recorded ? `The ring records ${recorded}, not ${engine.id}.` : 'No media engine and target are recorded for this ring.'}], phases: [], note: 'No ring was drained, stopped, started or probed. Record a ring media target first.'};
  const target = ring.media?.target ?? ring.head ?? null;
  if (!target) return {schema: 1, read_only: true, execution: 'plan_only', ok: false, ring_id: ringId, from: ring.mode ?? null, to: 'media', blocked_by: ['media_target'], guards: [{id: 'media_target', ok: false, detail: 'No media target or ring head is recorded.'}], phases: [], note: 'No ring was drained, stopped, started or probed.'};
  return planRingModeTransition({
    rings,
    ringId,
    toMode: 'media',
    mediaEngine: {kind: engine.kind, target},
    watchdogModeAware: ring.watchdog?.mode_aware === true,
    reason,
    idempotencyKey,
    now,
  });
}

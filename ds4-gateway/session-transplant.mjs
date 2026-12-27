import fs from 'node:fs';
import path from 'node:path';

// Conversation transplants move only the durable affinity home. The request
// that is already running stays where it is; the next turn is admitted on the
// new home. This is deliberately not a request relocation and never replays,
// cancels, delays, or duplicates work.
//
// The policy is conservative on purpose:
//   - both configured rings must be healthy and unpaused;
//   - the busy ring must have real completed work, not a single request;
//   - the destination must have at least one free dispatch slot and no queued,
//     parked or reserved work;
//   - only a conversation with an in-flight request and at least two completed
//     turns is a candidate;
//   - the active prompt must be small enough that one cold prefill is bounded;
//   - one move per conversation, ever;
//   - a cooldown and a rolling 24-hour cap bound the blast radius;
//   - the same candidate must be seen on the configured number of evaluations;
//     transient destination-capacity skips do not reset the proposal;
//   - a bad first/second turn pauses automatic moves until an operator clears it.

export const SESSION_TRANSPLANT_DEFAULTS = Object.freeze({
  enabled: false,
  mode: 'observe',
  rings: null,
  minShare: 0.35,
  minBusyFinishes: 20,
  maxPromptTokens: 65536,
  minPreviousTurns: 2,
  cooldownMs: 3600000,
  maxPerDay: 2,
  intervalMs: 60000,
  confirmations: 2,
  watchdogMs: 7200000,
  cacheHitFloor: 0.5,
  serviceRegressionFactor: 2,
  maxLedger: 64,
  workWindowMs: 3600000,
  maxWorkEntries: 4096,
  maxSessions: 5000,
  sessionTtlMs: 86400000,
  concurrencyThreshold: null,
  concurrencyTarget: null,
  concurrencyGap: 2,
});

const WHOLE = (value, min = 0) => Number.isSafeInteger(value) && value >= min;
const NUM = (value, min = 0) => Number.isFinite(value) && value >= min;

export function validateSessionTransplantConfig(config = {}) {
  if (config.session_transplant_enabled !== undefined && typeof config.session_transplant_enabled !== 'boolean')
    throw new Error('session_transplant_enabled must be a boolean');
  if (config.session_transplant_mode !== undefined && !['observe', 'active'].includes(config.session_transplant_mode))
    throw new Error('session_transplant_mode must be observe or active');
  if (config.session_transplant_rings !== undefined) {
    if (!Array.isArray(config.session_transplant_rings) || config.session_transplant_rings.length !== 2 ||
        config.session_transplant_rings.some(id => typeof id !== 'string' || !id) ||
        new Set(config.session_transplant_rings).size !== 2)
      throw new Error('session_transplant_rings must name exactly two distinct worker IDs');
  }
  if (config.session_transplant_min_share !== undefined && (!NUM(config.session_transplant_min_share) || config.session_transplant_min_share > 1))
    throw new Error('session_transplant_min_share must be a number from 0 to 1');
  if (config.session_transplant_min_busy_finishes !== undefined && !WHOLE(config.session_transplant_min_busy_finishes, 1))
    throw new Error('session_transplant_min_busy_finishes must be a positive whole number');
  if (config.session_transplant_max_prompt_tokens !== undefined && !WHOLE(config.session_transplant_max_prompt_tokens, 1))
    throw new Error('session_transplant_max_prompt_tokens must be a positive whole number');
  if (config.session_transplant_min_previous_turns !== undefined && !WHOLE(config.session_transplant_min_previous_turns, 1))
    throw new Error('session_transplant_min_previous_turns must be a positive whole number');
  if (config.session_transplant_cooldown_ms !== undefined && !WHOLE(config.session_transplant_cooldown_ms))
    throw new Error('session_transplant_cooldown_ms must be a non-negative whole millisecond count');
  if (config.session_transplant_max_per_day !== undefined && !WHOLE(config.session_transplant_max_per_day))
    throw new Error('session_transplant_max_per_day must be a non-negative whole number');
  if (config.session_transplant_interval_ms !== undefined &&
      (!WHOLE(config.session_transplant_interval_ms, 5000) || config.session_transplant_interval_ms > 3600000))
    throw new Error('session_transplant_interval_ms must be a whole number from 5000 to 3600000');
  if (config.session_transplant_confirmations !== undefined && !WHOLE(config.session_transplant_confirmations, 1))
    throw new Error('session_transplant_confirmations must be a positive whole number');
  if (config.session_transplant_watchdog_ms !== undefined && !WHOLE(config.session_transplant_watchdog_ms, 60000))
    throw new Error('session_transplant_watchdog_ms must be a whole number of at least 60000');
  if (config.session_transplant_cache_hit_floor !== undefined && (!NUM(config.session_transplant_cache_hit_floor) || config.session_transplant_cache_hit_floor > 1))
    throw new Error('session_transplant_cache_hit_floor must be a number from 0 to 1');
  if (config.session_transplant_service_regression_factor !== undefined && !NUM(config.session_transplant_service_regression_factor, 1))
    throw new Error('session_transplant_service_regression_factor must be a number >= 1');
  if (config.session_transplant_concurrency_threshold !== undefined && config.session_transplant_concurrency_threshold !== null && !WHOLE(config.session_transplant_concurrency_threshold, 2))
    throw new Error('session_transplant_concurrency_threshold must be a whole number >= 2 or null');
  if (config.session_transplant_concurrency_target !== undefined && config.session_transplant_concurrency_target !== null && !WHOLE(config.session_transplant_concurrency_target, 0))
    throw new Error('session_transplant_concurrency_target must be a non-negative whole number or null');
  if (config.session_transplant_concurrency_gap !== undefined && config.session_transplant_concurrency_gap !== null && !WHOLE(config.session_transplant_concurrency_gap, 2))
    throw new Error('session_transplant_concurrency_gap must be a whole number >= 2 or null');
}

export function sessionTransplantOptions(config = {}) {
  const c = config;
  return {
    enabled: c.session_transplant_enabled === true,
    mode: c.session_transplant_mode === 'active' ? 'active' : 'observe',
    rings: Array.isArray(c.session_transplant_rings) ? [...c.session_transplant_rings] : null,
    minShare: c.session_transplant_min_share ?? SESSION_TRANSPLANT_DEFAULTS.minShare,
    minBusyFinishes: c.session_transplant_min_busy_finishes ?? SESSION_TRANSPLANT_DEFAULTS.minBusyFinishes,
    maxPromptTokens: c.session_transplant_max_prompt_tokens ?? SESSION_TRANSPLANT_DEFAULTS.maxPromptTokens,
    minPreviousTurns: c.session_transplant_min_previous_turns ?? SESSION_TRANSPLANT_DEFAULTS.minPreviousTurns,
    cooldownMs: c.session_transplant_cooldown_ms ?? SESSION_TRANSPLANT_DEFAULTS.cooldownMs,
    maxPerDay: c.session_transplant_max_per_day ?? SESSION_TRANSPLANT_DEFAULTS.maxPerDay,
    intervalMs: c.session_transplant_interval_ms ?? SESSION_TRANSPLANT_DEFAULTS.intervalMs,
    confirmations: c.session_transplant_confirmations ?? SESSION_TRANSPLANT_DEFAULTS.confirmations,
    watchdogMs: c.session_transplant_watchdog_ms ?? SESSION_TRANSPLANT_DEFAULTS.watchdogMs,
    cacheHitFloor: c.session_transplant_cache_hit_floor ?? SESSION_TRANSPLANT_DEFAULTS.cacheHitFloor,
    serviceRegressionFactor: c.session_transplant_service_regression_factor ?? SESSION_TRANSPLANT_DEFAULTS.serviceRegressionFactor,
    maxLedger: SESSION_TRANSPLANT_DEFAULTS.maxLedger,
    workWindowMs: SESSION_TRANSPLANT_DEFAULTS.workWindowMs,
    maxWorkEntries: SESSION_TRANSPLANT_DEFAULTS.maxWorkEntries,
    maxSessions: SESSION_TRANSPLANT_DEFAULTS.maxSessions,
    sessionTtlMs: SESSION_TRANSPLANT_DEFAULTS.sessionTtlMs,
    concurrencyThreshold: c.session_transplant_concurrency_threshold ?? SESSION_TRANSPLANT_DEFAULTS.concurrencyThreshold,
    concurrencyTarget: c.session_transplant_concurrency_target ?? SESSION_TRANSPLANT_DEFAULTS.concurrencyTarget,
    concurrencyGap: c.session_transplant_concurrency_gap ?? SESSION_TRANSPLANT_DEFAULTS.concurrencyGap,
  };
}

const ringWeight = ring => Number.isFinite(ring?.weight) && ring.weight > 0
  ? ring.weight
  : (WHOLE(ring?.softDecodeSlots, 1) ? ring.softDecodeSlots : 1);

// Pure policy. The gateway builds this snapshot from live state; tests build it
// directly. The function never mutates its input and never performs I/O.
export function chooseTransplant(input) {
  const cfg = input?.config ?? {};
  const now = input?.now ?? Date.now();
  const allRings = Array.isArray(input?.rings) ? input.rings : [];
  const eligible = allRings.filter(r => r && r.healthy === true && r.drained !== true &&
    !r.quarantine && !r.recovering && r.removed !== true);
  if (eligible.length < 2) return { reason: 'fewer_than_two_healthy_rings', candidate: null };

  // Real-time concurrency-imbalance fast path (optional, recipe-coupled):
  // when one ring crosses its decode cliff while its peer has materially lower
  // capacity-weighted load, rebalance one small established conversation
  // without waiting for an hour of token skew.
  let source = null, destination = null, share = null, trigger = 'work_share';
  if (WHOLE(cfg.concurrencyThreshold, 2)) {
    const hasExplicitTarget = WHOLE(cfg.concurrencyTarget, 0);
    const gap = WHOLE(cfg.concurrencyGap, 2) ? cfg.concurrencyGap : SESSION_TRANSPLANT_DEFAULTS.concurrencyGap;
    const normLoad = r => (r.active?.length ?? 0) / ringWeight(r);
    const normWork = r => (Number.isFinite(r.work?.tokens) && r.work.tokens > 0 ? r.work.tokens : 0) / ringWeight(r);
    const byActive = [...eligible].sort((a, b) => normLoad(a) - normLoad(b) || (a.active?.length ?? 0) - (b.active?.length ?? 0) || normWork(a) - normWork(b));
    const quietest = byActive[0];
    const busiest = byActive[byActive.length - 1];
    const busiestActive = busiest.active?.length ?? 0;
    const quietestActive = quietest.active?.length ?? 0;
    const busiestThreshold = WHOLE(busiest.softDecodeSlots, 2)
      ? Math.max(cfg.concurrencyThreshold, busiest.softDecodeSlots)
      : cfg.concurrencyThreshold;
    const loadDiff = normLoad(busiest) - normLoad(quietest);
    const minWeight = Math.min(ringWeight(busiest), ringWeight(quietest));
    const skewed = loadDiff > 0 && (hasExplicitTarget
      ? quietestActive <= cfg.concurrencyTarget
      : (loadDiff * minWeight) >= gap - 1e-9);
    if (quietest.id !== busiest.id && busiestActive >= busiestThreshold && skewed) {
      source = busiest;
      destination = quietest;
      const bt = normWork(busiest);
      const qt = normWork(quietest);
      share = Math.max(bt, qt) > 0 ? Math.min(bt, qt) / Math.max(bt, qt) : 0;
      trigger = 'concurrency_imbalance';
    }
  }

  if (!source) {
    // Compare busiest and quietest on capacity-normalized token work so an
    // asymmetric TP4 ring (weight 4) serving 2x the tokens of a TP3 ring
    // (weight 2) reads as balanced (share = 1.0) rather than skewed.
    const normTokensOf = r => {
      const raw = Number.isFinite(r.work?.tokens) && r.work.tokens > 0 ? r.work.tokens : 0;
      return raw / ringWeight(r);
    };
    const byWork = [...eligible].sort((a, b) => normTokensOf(a) - normTokensOf(b));
    const quiet = byWork[0];
    const busy = byWork[byWork.length - 1];
    if (quiet.id === busy.id) return { reason: 'no_distinct_rings', candidate: null };

    const busyWork = busy.work ?? {};
    const quietWork = quiet.work ?? {};
    if (!WHOLE(busyWork.completed) || busyWork.completed < cfg.minBusyFinishes)
      return { reason: 'insufficient_source_work', candidate: null, busy: busy.id, quiet: quiet.id };
    if (!WHOLE(busyWork.knownWork) || busyWork.knownWork < cfg.minBusyFinishes)
      return { reason: 'source_usage_unknown', candidate: null, busy: busy.id, quiet: quiet.id };
    if ((quietWork.completed ?? 0) > 0 && (quietWork.knownWork ?? 0) === 0)
      return { reason: 'destination_usage_unknown', candidate: null, busy: busy.id, quiet: quiet.id };

    const busyNorm = normTokensOf(busy);
    const quietNorm = normTokensOf(quiet);
    const maxNorm = Math.max(busyNorm, quietNorm);
    if (maxNorm <= 0) return { reason: 'no_measured_work', candidate: null, busy: busy.id, quiet: quiet.id };
    share = Math.min(busyNorm, quietNorm) / maxNorm;
    if (share >= cfg.minShare)
      return { reason: 'work_is_balanced', candidate: null, busy: busy.id, quiet: quiet.id, share };

    source = busyNorm >= quietNorm ? busy : quiet;
    destination = busyNorm >= quietNorm ? quiet : busy;
  }

  if (!WHOLE(destination.effectiveDispatch, 1))
    return { reason: 'destination_no_dispatch_capacity', candidate: null, source: source.id, destination: destination.id, share };
  const destinationActive = Array.isArray(destination.active) ? destination.active.length : 0;
  if (destinationActive >= destination.effectiveDispatch)
    return { reason: 'destination_busy', candidate: null, source: source.id, destination: destination.id, share };
  if ((destination.queuedCount ?? 0) > 0 || (destination.parkedCount ?? 0) > 0)
    return { reason: 'destination_has_queued_work', candidate: null, source: source.id, destination: destination.id, share };
  if ((destination.turnReservations ?? 0) > 0)
    return { reason: 'destination_turn_reserved', candidate: null, source: source.id, destination: destination.id, share };
  if (destination.directReserved === true)
    return { reason: 'destination_reserved', candidate: null, source: source.id, destination: destination.id, share };

  const activeByKey = new Map();
  for (const ring of eligible) for (const job of ring.active ?? []) {
    if (!job?.key) continue;
    const list = activeByKey.get(job.key) ?? [];
    list.push({ ring: ring.id, job });
    activeByKey.set(job.key, list);
  }
  const queuedKeys = new Set([
    ...(input.waitingKeys ?? []),
    ...eligible.flatMap(r => r.queuedKeys ?? []),
    ...eligible.flatMap(r => r.parkedKeys ?? []),
  ]);

  const shrinkingKvPool = Number.isFinite(source.kvPoolTokens) && Number.isFinite(destination.kvPoolTokens) &&
    destination.kvPoolTokens < source.kvPoolTokens;
  const effectiveMaxPrompt = shrinkingKvPool
    ? Math.min(cfg.maxPromptTokens, SESSION_TRANSPLANT_DEFAULTS.maxPromptTokens)
    : cfg.maxPromptTokens;

  const candidates = [];
  for (const job of source.active ?? []) {
    if (!job?.key || job.promptKnown !== true || !WHOLE(job.promptTokens, 1)) continue;
    if (job.promptTokens > effectiveMaxPrompt) continue;
    if (Number.isFinite(destination.kvHeadroomTokens) && job.promptTokens * 2 > destination.kvHeadroomTokens) continue;
    if (!['/v1/chat/completions', '/v1/completions', '/v1/messages'].includes(job.route)) continue;
    const session = input.sessions?.[job.key];
    if (!session || session.home !== source.id) continue;
    if ((session.moveCount ?? 0) >= 1) continue;
    if (!WHOLE(session.turns) || session.turns < cfg.minPreviousTurns) continue;
    if (!Array.isArray(job.eligibleDestinations) || !job.eligibleDestinations.includes(destination.id)) continue;
    if ((activeByKey.get(job.key) ?? []).length !== 1) continue;
    if (queuedKeys.has(job.key)) continue;
    candidates.push({ ...job, source: source.id, destination: destination.id, turns: session.turns });
  }
  candidates.sort((a, b) => (a.promptTokens - b.promptTokens) || ((a.dispatchedAt ?? 0) - (b.dispatchedAt ?? 0)));
  const candidate = candidates[0] ?? null;
  if (!candidate)
    return { reason: 'no_active_candidate', candidate: null, source: source.id, destination: destination.id, share };

  const lastMoveAt = Number.isFinite(input.lastMoveAt) ? input.lastMoveAt : null;
  if (lastMoveAt !== null && now - lastMoveAt < cfg.cooldownMs)
    return { reason: 'cooldown', candidate: null, source: source.id, destination: destination.id, share, retry_at: lastMoveAt + cfg.cooldownMs };
  if (WHOLE(input.movesLast24h) && input.movesLast24h >= cfg.maxPerDay)
    return { reason: 'daily_cap', candidate: null, source: source.id, destination: destination.id, share };

  return {
    reason: 'candidate',
    trigger,
    candidate: {
      key: candidate.key,
      jobId: candidate.jobId ?? null,
      source: source.id,
      destination: destination.id,
      promptTokens: candidate.promptTokens,
      turns: candidate.turns,
      route: candidate.route,
      modelRoute: candidate.modelRoute ?? null,
      client: candidate.client ?? null,
      dispatchedAt: candidate.dispatchedAt ?? null,
    },
    source: source.id,
    destination: destination.id,
    share,
  };
}

const median = values => {
  const rows = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!rows.length) return null;
  const middle = Math.floor(rows.length / 2);
  return rows.length % 2 ? rows[middle] : (rows[middle - 1] + rows[middle]) / 2;
};

const cacheHit = (prompt, cached) => Number.isSafeInteger(prompt) && prompt > 0 && Number.isSafeInteger(cached)
  ? Math.max(0, Math.min(1, cached / prompt))
  : null;

// Compute-normalized per-token cost: decode is ~50x heavier per token than
// uncached prefill and cached prefix lookup is near-free. Dividing serviceMs by
// raw (prompt + completion) falsely flags a long-output turn on a 95%-cached
// prompt as a service regression even when decode speed improved.
const PREFILL_TO_DECODE_RATIO = 50;
const computePerTokenMs = (serviceMs, prompt, cached, completion) => {
  if (!Number.isFinite(serviceMs) || prompt === null || completion === null) return null;
  if (cached !== null) {
    const uncached = Math.max(0, prompt - cached);
    const decodeEquivalent = completion + uncached / PREFILL_TO_DECODE_RATIO;
    return decodeEquivalent > 0 ? serviceMs / decodeEquivalent : null;
  }
  return prompt + completion > 0 ? serviceMs / (prompt + completion) : null;
};

const publicTurn = turn => turn ? {
  at: turn.at ?? null,
  node: turn.node ?? null,
  prompt_tokens: turn.prompt ?? null,
  cached_tokens: turn.cached ?? null,
  completion_tokens: turn.completion ?? null,
  service_ms: Number.isFinite(turn.serviceMs) ? Math.round(turn.serviceMs) : null,
  cache_hit: Number.isFinite(turn.cacheHit) ? Math.round(turn.cacheHit * 1000) / 1000 : null,
  outcome: turn.outcome ?? null,
} : null;

const publicBaseline = baseline => baseline ? {
  cache_hit: Number.isFinite(baseline.cacheHit) ? Math.round(baseline.cacheHit * 1000) / 1000 : null,
  service_ms: Number.isFinite(baseline.serviceMs) ? Math.round(baseline.serviceMs) : null,
  per_token_ms: Number.isFinite(baseline.perTokenMs) ? Math.round(baseline.perTokenMs * 1000) / 1000 : null,
  samples: baseline.samples ?? 0,
} : null;

export class SessionTransplant {
  constructor({ config = {}, store, nodes, activeJobs, waiting, allowsWorker, directReserved, routingCapacity, softDecodeSlots, kvStatus, log = () => {}, ledgerFile, now = () => Date.now() } = {}) {
    this.cfg = sessionTransplantOptions(config);
    this.proposalTtlMs = Math.max(120_000, this.cfg.intervalMs * 2);
    this.store = store;
    this.nodes = nodes;
    this.activeJobs = activeJobs;
    this.waiting = waiting;
    this.allowsWorker = allowsWorker;
    this.directReserved = directReserved;
    this.routingCapacity = routingCapacity;
    this.softDecodeSlots = softDecodeSlots;
    this.kvStatus = kvStatus;
    this.log = log;
    this.now = now;
    this.ledgerFile = ledgerFile ?? path.join(path.dirname(config.state_file ?? 'runtime/state.json'), 'session-transplants.json');
    this.ringIds = Array.isArray(this.cfg.rings) ? [...this.cfg.rings] : [];
    this.off = !this.cfg.enabled;
    this.disabledReason = this.cfg.enabled && this.ringIds.length !== 2 ? 'session_transplant_rings must name exactly two workers' : null;
    this.sessions = new Map();
    this.work = new Map();
    this.ledger = [];
    this.ledgerError = null;
    this.paused = false;
    this.pausedReason = null;
    this.pausedAt = null;
    this.proposal = null;
    this.lastEvaluation = null;
    this.lastLoggedReason = null;
    this.lastMoveAt = null;
    this.timer = null;
    this.workCache = null;
    this.counters = { evaluations: 0, candidates: 0, proposed: 0, applied: 0, observed: 0, paid_back: 0, regressed: 0, failed: 0, wasted: 0, unverified: 0, skipped: 0, errors: 0 };
    this.loadLedger();
    if (this.disabledReason) this.log('session_transplant_disabled', { reason: this.disabledReason });
  }

  start() {
    if (this.off || this.disabledReason || this.timer) return this.status();
    this.timer = setInterval(() => {
      try { this.evaluate(); } catch (error) {
        this.counters.errors++;
        this.log('session_transplant_internal_error', { message: String(error?.message ?? error).slice(0, 240) });
      }
    }, this.cfg.intervalMs);
    this.timer.unref?.();
    this.log('session_transplant_started', { mode: this.cfg.mode, rings: this.ringIds, interval_ms: this.cfg.intervalMs, min_share: this.cfg.minShare });
    return this.status();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  resume() {
    this.paused = false;
    this.pausedReason = null;
    this.pausedAt = null;
    this.log('session_transplant_resumed', {});
    return this.status();
  }

  pause(reason) {
    if (this.paused) return;
    this.paused = true;
    this.pausedReason = reason;
    this.pausedAt = new Date(this.now()).toISOString();
    this.log('session_transplant_paused', { reason });
  }

  loadLedger() {
    try {
      if (!fs.existsSync(this.ledgerFile)) return;
      const value = JSON.parse(fs.readFileSync(this.ledgerFile, 'utf8'));
      if (!Array.isArray(value)) throw new Error('ledger is not an array');
      this.ledger = value.filter(entry => entry && typeof entry.key === 'string' && /^[a-f0-9]{64}$/.test(entry.key) &&
        typeof entry.source === 'string' && typeof entry.destination === 'string' && Number.isFinite(Date.parse(entry.at)))
        .slice(0, this.cfg.maxLedger).map(entry => ({ ...entry, atMs: Date.parse(entry.at) }));
    } catch (error) {
      this.ledgerError = `ledger unreadable: ${String(error?.message ?? error).slice(0, 120)}`;
      this.ledger = [];
      this.log('session_transplant_ledger_unreadable', { message: String(error?.message ?? error).slice(0, 240) });
    }
  }

  saveLedger() {
    try {
      fs.mkdirSync(path.dirname(this.ledgerFile), { recursive: true, mode: 0o700 });
      const tmp = `${this.ledgerFile}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.ledger.slice(0, this.cfg.maxLedger), null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.ledgerFile);
      this.ledgerError = null;
    } catch (error) {
      this.ledgerError = `ledger write failed: ${String(error?.message ?? error).slice(0, 120)}`;
      this.log('session_transplant_ledger_write_failed', { message: String(error?.message ?? error).slice(0, 240) });
    }
  }

  workFor(id) {
    let work = this.work.get(id);
    if (!work) {
      work = { entries: [] };
      this.work.set(id, work);
    }
    return work;
  }

  observeFinish({ job, node, usage, outcome, serviceMs }) {
    if (this.off || this.disabledReason || !job?.key || !node?.id) return;
    const now = this.now();
    const prompt = Number.isSafeInteger(usage?.prompt_tokens) ? usage.prompt_tokens : null;
    const completion = Number.isSafeInteger(usage?.completion_tokens) ? usage.completion_tokens : null;
    const cached = Number.isSafeInteger(usage?.cached_tokens) && Number.isSafeInteger(prompt)
      ? Math.max(0, Math.min(usage.cached_tokens, prompt))
      : null;
    const tokens = prompt !== null && completion !== null ? prompt + completion : null;

    const work = this.workFor(node.id);
    work.entries.push({ at: now, tokens, prompt, cached, completion, outcome });
    if (work.entries.length > this.cfg.maxWorkEntries) work.entries.splice(0, work.entries.length - this.cfg.maxWorkEntries);

    let session = this.sessions.get(job.key);
    if (!session) {
      session = { key: job.key, turns: 0, lastAt: 0, finishes: [] };
      this.sessions.set(job.key, session);
      if (this.sessions.size > this.cfg.maxSessions) this.pruneSessions(now);
    }
    session.turns++;
    session.lastAt = now;
    const turn = {
      at: now, node: node.id, prompt, cached, completion,
      serviceMs: Number.isFinite(serviceMs) ? serviceMs : null,
      outcome: outcome ?? null,
      cacheHit: cacheHit(prompt, cached),
      perTokenMs: computePerTokenMs(serviceMs, prompt, cached, completion),
    };
    session.finishes.push(turn);
    if (session.finishes.length > 8) session.finishes.splice(0, session.finishes.length - 8);

    // A receipt is only updated by requests admitted AFTER the move. The
    // request that was in flight when the home changed finishes on the source
    // and is deliberately ignored here.
    const entry = this.ledger.find(row => row.key === job.key && ['applied', 'observed'].includes(row.state));
    if (!entry) return;
    const createdAt = Number.isFinite(job.created) ? job.created : now;
    const movedAt = entry.atMs ?? Date.parse(entry.at);
    if (!(createdAt >= movedAt)) return;

    if (node.id !== entry.destination) {
      entry.state = 'failed';
      entry.note = `next_turn_on_${node.id}`;
      entry.second_turn ??= null;
      this.counters.failed++;
      this.pause('next_turn_elsewhere');
      this.saveLedger();
      this.log('session_transplant_failed', { session: entry.key.slice(0, 12), source: entry.source, destination: entry.destination, observed: node.id, reason: entry.note });
      return;
    }

    if (!entry.first_turn) {
      entry.first_turn = turn;
      entry.state = 'observed';
      entry.observed_at = new Date(now).toISOString();
      this.counters.observed++;
      if (!['complete', 'client_cancelled'].includes(outcome)) {
        entry.state = outcome === 'client_cancelled' ? 'unverified' : 'failed';
        entry.note = outcome === 'client_cancelled' ? 'first_turn_cancelled' : `first_turn_${outcome ?? 'failed'}`;
        if (entry.state === 'failed') { this.counters.failed++; this.pause('first_turn_failed'); }
        else this.counters.unverified++;
      }
      this.saveLedger();
      this.log(entry.state === 'failed' ? 'session_transplant_failed' : 'session_transplant_first_turn', {
        session: entry.key.slice(0, 12), source: entry.source, destination: entry.destination,
        outcome: outcome ?? null, prompt_tokens: prompt, cached_tokens: cached,
      });
      return;
    }

    if (!entry.second_turn) {
      entry.second_turn = turn;
      entry.state = 'observed';
      if (!['complete', 'client_cancelled'].includes(outcome)) {
        entry.state = outcome === 'client_cancelled' ? 'unverified' : 'failed';
        entry.note = outcome === 'client_cancelled' ? 'second_turn_cancelled' : `second_turn_${outcome ?? 'failed'}`;
        if (entry.state === 'failed') { this.counters.failed++; this.pause('second_turn_failed'); }
        else this.counters.unverified++;
      } else {
        const baseline = entry.baseline ?? null;
        const secondHit = turn.cacheHit;
        const secondPerToken = turn.perTokenMs;
        const hitFloor = this.cfg.cacheHitFloor;
        const factor = this.cfg.serviceRegressionFactor;
        const coldCache = secondHit !== null && secondHit < hitFloor;
        const uncached = prompt !== null && cached !== null ? Math.max(0, prompt - cached) : null;
        const substantialCompute = (completion !== null && completion >= 50) || (uncached !== null && uncached >= 1000) || cached === null;
        const slower = substantialCompute && baseline && Number.isFinite(baseline.perTokenMs) && Number.isFinite(secondPerToken) &&
          secondPerToken > baseline.perTokenMs * factor;
        if (coldCache || slower) {
          entry.state = 'regressed';
          entry.note = coldCache ? 'second_turn_cache_below_floor' : 'second_turn_service_regressed';
          this.counters.regressed++;
          this.pause('second_turn_regressed');
        } else if (secondHit === null && !Number.isFinite(secondPerToken)) {
          entry.state = 'unverified';
          entry.note = 'second_turn_usage_missing';
          this.counters.unverified++;
        } else {
          entry.state = 'paid_back';
          entry.note = null;
          this.counters.paid_back++;
        }
      }
      this.saveLedger();
      this.log(entry.state === 'paid_back' ? 'session_transplant_paid_back' : entry.state === 'regressed' ? 'session_transplant_regressed' : entry.state === 'failed' ? 'session_transplant_failed' : 'session_transplant_unverified', {
        session: entry.key.slice(0, 12), source: entry.source, destination: entry.destination,
        first_cache_hit: entry.first_turn?.cacheHit ?? null, second_cache_hit: turn.cacheHit,
        baseline_cache_hit: entry.baseline?.cacheHit ?? null, second_service_ms: turn.serviceMs,
      });
    }
  }

  pruneSessions(now) {
    const cutoff = now - this.cfg.sessionTtlMs;
    for (const [key, session] of this.sessions) if (session.lastAt < cutoff) this.sessions.delete(key);
    if (this.sessions.size <= this.cfg.maxSessions) return;
    const rows = [...this.sessions.entries()].sort((a, b) => a[1].lastAt - b[1].lastAt);
    for (const [key] of rows.slice(0, this.sessions.size - this.cfg.maxSessions)) this.sessions.delete(key);
  }

  workSnapshot(now = this.now()) {
    if (this.workCache && now - this.workCache.at < 5000) return this.workCache.byId;
    const byId = new Map();
    for (const id of this.ringIds) {
      const work = this.work.get(id);
      const rows = (work?.entries ?? []).filter(row => now - row.at <= this.cfg.workWindowMs);
      if (work) work.entries = rows;
      let completed = 0, knownWork = 0, tokens = 0, promptTokens = 0, cachedTokens = 0, completionTokens = 0, cacheKnown = 0;
      for (const row of rows) {
        if (row.outcome === 'complete') completed++;
        if (row.tokens !== null) { knownWork++; tokens += row.tokens; }
        if (row.prompt !== null) promptTokens += row.prompt;
        if (row.cached !== null) { cachedTokens += row.cached; cacheKnown++; }
        if (row.completion !== null) completionTokens += row.completion;
      }
      byId.set(id, { completed, knownWork, tokens, promptTokens, cachedTokens, completionTokens, cacheKnown });
    }
    this.workCache = { at: now, byId };
    return byId;
  }

  buildSnapshot(now) {
    const nodes = this.nodes?.() ?? [];
    const waiting = this.waiting?.() ?? [];
    const work = this.workSnapshot(now);
    const byId = new Map(nodes.map(node => [node.id, node]));
    const rings = this.ringIds.flatMap(id => {
      const node = byId.get(id);
      if (!node) return [];
      const active = (this.activeJobs?.(node) ?? []).filter(job => job?.key).map(job => ({
        key: job.key,
        jobId: job.id ?? null,
        route: job.route ?? null,
        modelRoute: job.modelRoute ?? null,
        promptTokens: job.promptTokensEstimate,
        promptKnown: job.promptEstimateFromBody === true && WHOLE(job.promptTokensEstimate, 1),
        dispatchedAt: Number.isFinite(job.dispatched) ? job.dispatched : null,
        client: job.client ?? null,
        eligibleDestinations: this.ringIds.filter(other => other !== id && (() => {
          const target = byId.get(other);
          return target && this.allowsWorker?.(job.modelRoute, target) === true;
        })()),
      }));
      const parked = waiting.filter(job => job.fixedHome === node);
      const effectiveDispatch = this.routingCapacity?.(node)?.effective_dispatch ?? null;
      const softSlots = this.softDecodeSlots?.(node) ?? null;
      const kv = this.kvStatus?.(node) ?? null;
      return [{
        id,
        healthy: node.healthy === true,
        drained: node.drained === true,
        quarantine: node.quarantine ?? null,
        recovering: node.recovering === true,
        removed: node.removed === true,
        directReserved: this.directReserved?.(node) === true,
        effectiveDispatch,
        softDecodeSlots: WHOLE(softSlots, 1) ? softSlots : null,
        weight: WHOLE(softSlots, 1) ? softSlots : (WHOLE(effectiveDispatch, 1) ? effectiveDispatch : 1),
        kvPoolTokens: Number.isFinite(kv?.kv_gate?.pool_tokens) ? kv.kv_gate.pool_tokens : null,
        kvHeadroomTokens: Number.isFinite(kv?.headroom_tokens) ? kv.headroom_tokens : null,
        active,
        queuedCount: node.queue?.length ?? 0,
        parkedCount: parked.length,
        turnReservations: (node.slots ?? []).filter(slot => !slot.active && slot.turnAllocation && slot.turnAllocation.until > now).length,
        queuedKeys: (node.queue ?? []).map(job => job.key).filter(Boolean),
        parkedKeys: parked.map(job => job.key).filter(Boolean),
        work: work.get(id) ?? { completed: 0, knownWork: 0, tokens: 0, promptTokens: 0, cachedTokens: 0, completionTokens: 0, cacheKnown: 0 },
      }];
    });
    const sessions = {};
    for (const ring of rings) for (const job of ring.active) {
      const home = this.store?.get?.(job.key);
      const session = this.sessions.get(job.key);
      // The affinity store is the authoritative one-way guard. The persisted
      // receipt ledger is a second guard so a lost/reset affinity entry cannot
      // silently make an already-moved conversation movable again.
      const movedBefore = this.ledger.some(entry => entry.key === job.key);
      sessions[job.key] = { home: home?.node ?? null, moveCount: Math.max(home?.move_count ?? 0, movedBefore ? 1 : 0), turns: session?.turns ?? 0 };
    }
    const lastMoveAt = this.ledger.reduce((latest, entry) => Math.max(latest, entry.atMs ?? Date.parse(entry.at)), 0) || null;
    const movesLast24h = this.ledger.filter(entry => now - (entry.atMs ?? Date.parse(entry.at)) <= 86400000).length;
    return {
      now,
      config: this.cfg,
      rings,
      sessions,
      waitingKeys: waiting.map(job => job.key).filter(Boolean),
      lastMoveAt,
      movesLast24h,
      proposal: this.proposal,
    };
  }

  evaluate() {
    if (this.off || this.disabledReason) return this.status();
    const now = this.now();
    this.counters.evaluations++;
    if (this.paused) {
      this.lastEvaluation = { at: new Date(now).toISOString(), reason: 'paused', detail: this.pausedReason };
      return this.status();
    }
    this.pruneSessions(now);
    this.evaluateWatchdog(now);
    const snapshot = this.buildSnapshot(now);
    const decision = chooseTransplant(snapshot);
    const candidate = decision.candidate;
    this.lastEvaluation = {
      at: new Date(now).toISOString(),
      reason: decision.reason,
      source: decision.source ?? null,
      destination: decision.destination ?? null,
      share: Number.isFinite(decision.share) ? Math.round(decision.share * 1000) / 1000 : null,
      retry_at: Number.isFinite(decision.retry_at) ? new Date(decision.retry_at).toISOString() : null,
      candidate: candidate ? { session: candidate.key.slice(0, 12), prompt_tokens: candidate.promptTokens, turns: candidate.turns } : null,
    };

    if (!candidate) {
      const transient = new Set(['destination_busy', 'destination_has_queued_work', 'destination_turn_reserved', 'destination_reserved', 'destination_no_dispatch_capacity']);
      const age = this.proposal ? now - Date.parse(this.proposal.at) : Infinity;
      if (!(this.proposal && transient.has(decision.reason) && age <= this.proposalTtlMs)) this.proposal = null;
      this.counters.skipped++;
      if (this.lastLoggedReason !== decision.reason) {
        this.lastLoggedReason = decision.reason;
        this.log('session_transplant_skipped', { reason: decision.reason, source: decision.source ?? null, destination: decision.destination ?? null, share: this.lastEvaluation.share });
      }
      return this.status();
    }

    this.counters.candidates++;
    const same = this.proposal && this.proposal.key === candidate.key &&
      this.proposal.source === candidate.source && this.proposal.destination === candidate.destination;
    if (same) this.proposal.count++;
    else this.proposal = {
      at: new Date(now).toISOString(),
      key: candidate.key,
      session: candidate.key.slice(0, 12),
      source: candidate.source,
      destination: candidate.destination,
      promptTokens: candidate.promptTokens,
      turns: candidate.turns,
      count: 1,
    };
    this.proposal.required = this.cfg.confirmations;

    if (this.cfg.mode === 'active' && this.proposal.count >= this.cfg.confirmations) {
      this.apply(candidate, now);
      return this.status();
    }
    this.counters.proposed++;
    this.log('session_transplant_proposed', {
      session: candidate.key.slice(0, 12), source: candidate.source, destination: candidate.destination,
      prompt_tokens: candidate.promptTokens, turns: candidate.turns, confirmation: this.proposal.count, required: this.cfg.confirmations,
      mode: this.cfg.mode,
    });
    return this.status();
  }

  apply(candidate, now = this.now()) {
    const at = new Date(now).toISOString();
    const previous = this.store?.get?.(candidate.key);
    const moveCount = (previous?.move_count ?? 0) + 1;
    const session = this.sessions.get(candidate.key);
    const baselineRows = (session?.finishes ?? []).filter(row => row.node === candidate.source && row.at <= now).slice(-4);
    const baseline = {
      cacheHit: median(baselineRows.map(row => row.cacheHit)),
      serviceMs: median(baselineRows.map(row => row.serviceMs)),
      perTokenMs: median(baselineRows.map(row => row.perTokenMs)),
      samples: baselineRows.length,
    };
    const entry = {
      at,
      atMs: now,
      key: candidate.key,
      source: candidate.source,
      destination: candidate.destination,
      prompt_tokens: candidate.promptTokens,
      turns_before: candidate.turns,
      client: candidate.client,
      route: candidate.route,
      move_count: moveCount,
      state: 'applied',
      baseline,
      first_turn: null,
      second_turn: null,
      note: null,
    };
    try {
      this.store.transplant(candidate.key, candidate.destination, {
        moved_at: at,
        moved_from: candidate.source,
        move_count: moveCount,
      });
    } catch (error) {
      entry.state = 'failed';
      entry.note = 'affinity_write_failed';
      this.ledger.unshift(entry);
      this.ledger = this.ledger.slice(0, this.cfg.maxLedger);
      this.saveLedger();
      this.counters.failed++;
      this.pause('affinity_write_failed');
      this.log('session_transplant_failed', { session: candidate.key.slice(0, 12), source: candidate.source, destination: candidate.destination, reason: entry.note, message: String(error?.message ?? error).slice(0, 240) });
      return;
    }
    this.ledger.unshift(entry);
    this.ledger = this.ledger.slice(0, this.cfg.maxLedger);
    this.saveLedger();
    this.proposal = null;
    this.lastMoveAt = now;
    this.counters.applied++;
    this.log('session_transplant_applied', {
      session: candidate.key.slice(0, 12), source: candidate.source, destination: candidate.destination,
      prompt_tokens: candidate.promptTokens, turns_before: candidate.turns, move_count: moveCount,
      baseline_cache_hit: baseline.cacheHit, baseline_service_ms: baseline.serviceMs,
    });
  }

  evaluateWatchdog(now) {
    let changed = false;
    const activeKeys = new Set();
    for (const node of this.nodes?.() ?? []) for (const job of this.activeJobs?.(node) ?? []) if (job?.key) activeKeys.add(`${node.id}:${job.key}`);
    for (const entry of this.ledger) {
      if (!['applied', 'observed'].includes(entry.state)) continue;
      const age = now - (entry.atMs ?? Date.parse(entry.at));
      if (age <= this.cfg.watchdogMs) continue;
      if (activeKeys.has(`${entry.destination}:${entry.key}`)) continue;
      if (!entry.first_turn) {
        entry.state = 'wasted';
        entry.note = 'no_next_turn_within_watchdog';
        this.counters.wasted++;
      } else if (!entry.second_turn) {
        entry.state = 'unverified';
        entry.note = 'second_turn_not_observed';
        this.counters.unverified++;
      } else continue;
      changed = true;
      this.log(entry.state === 'wasted' ? 'session_transplant_wasted' : 'session_transplant_unverified', {
        session: entry.key.slice(0, 12), source: entry.source, destination: entry.destination, note: entry.note,
      });
    }
    if (changed) this.saveLedger();
  }

  status() {
    const now = this.now();
    const work = this.workSnapshot(now);
    const nodes = this.nodes?.() ?? [];
    const byId = new Map(nodes.map(node => [node.id, node]));
    const rings = this.ringIds.map(id => {
      const node = byId.get(id);
      const row = work.get(id) ?? { completed: 0, knownWork: 0, tokens: 0, promptTokens: 0, cachedTokens: 0, completionTokens: 0, cacheKnown: 0 };
      const cacheRatio = row.promptTokens > 0 && row.cacheKnown > 0 ? row.cachedTokens / row.promptTokens : null;
      const cacheLevel = cacheRatio === null ? 'unknown' : row.cacheKnown >= 5 ? (cacheRatio >= 0.5 ? 'green' : 'amber') : 'unknown';
      const softSlots = node ? (this.softDecodeSlots?.(node) ?? null) : null;
      const effDisp = node ? (this.routingCapacity?.(node)?.effective_dispatch ?? null) : null;
      const weight = WHOLE(softSlots, 1) ? softSlots : (WHOLE(effDisp, 1) ? effDisp : 1);
      return {
        id,
        present: !!node,
        healthy: node?.healthy === true,
        drained: node?.drained === true,
        active: node ? (this.activeJobs?.(node) ?? []).length : 0,
        queued: node?.queue?.length ?? 0,
        weight,
        work_last_hour: {
          completed: row.completed,
          known_work: row.knownWork,
          tokens: row.tokens,
          prompt_tokens: row.promptTokens,
          cached_tokens: row.cachedTokens,
          completion_tokens: row.completionTokens,
          cache_known: row.cacheKnown,
          cache_hit: cacheRatio === null ? null : Math.round(cacheRatio * 1000) / 1000,
          cache_health: cacheLevel,
        },
      };
    });
    const workTokens = rings.map(ring => ring.work_last_hour.tokens / Math.max(1, ring.weight ?? 1));
    const maxWork = Math.max(...workTokens, 0);
    const share = maxWork > 0 ? Math.min(...workTokens) / maxWork : null;
    const ledger = this.ledger.slice(0, 32).map(entry => ({
      at: entry.at,
      session: entry.key.slice(0, 12),
      source: entry.source,
      destination: entry.destination,
      prompt_tokens: entry.prompt_tokens ?? null,
      turns_before: entry.turns_before ?? null,
      client: entry.client ?? null,
      route: entry.route ?? null,
      state: entry.state,
      note: entry.note ?? null,
      baseline: publicBaseline(entry.baseline),
      first_turn: publicTurn(entry.first_turn),
      second_turn: publicTurn(entry.second_turn),
      observed_at: entry.observed_at ?? null,
    }));
    const lastMoveAt = this.ledger.reduce((latest, entry) => Math.max(latest, entry.atMs ?? Date.parse(entry.at)), 0) || null;
    const movesLast24h = this.ledger.filter(entry => now - (entry.atMs ?? Date.parse(entry.at)) <= 86400000).length;
    return {
      schema: 1,
      enabled: this.cfg.enabled && !this.disabledReason,
      disabled_reason: this.disabledReason,
      mode: this.cfg.mode,
      paused: this.paused,
      paused_reason: this.pausedReason,
      paused_at: this.pausedAt,
      rings,
      share: share === null ? null : Math.round(share * 1000) / 1000,
      threshold: {
        min_share: this.cfg.minShare,
        min_busy_finishes: this.cfg.minBusyFinishes,
        max_prompt_tokens: this.cfg.maxPromptTokens,
        min_previous_turns: this.cfg.minPreviousTurns,
        cooldown_ms: this.cfg.cooldownMs,
        max_per_day: this.cfg.maxPerDay,
        confirmations: this.cfg.confirmations,
        watchdog_ms: this.cfg.watchdogMs,
        cache_hit_floor: this.cfg.cacheHitFloor,
        service_regression_factor: this.cfg.serviceRegressionFactor,
        concurrency_threshold: this.cfg.concurrencyThreshold,
        concurrency_target: this.cfg.concurrencyTarget,
        concurrency_gap: this.cfg.concurrencyGap,
      },
      last_evaluation: this.lastEvaluation,
      proposal: this.proposal ? {
        at: this.proposal.at,
        session: this.proposal.session,
        source: this.proposal.source,
        destination: this.proposal.destination,
        prompt_tokens: this.proposal.promptTokens,
        turns: this.proposal.turns,
        count: this.proposal.count,
        required: this.proposal.required,
      } : null,
      ledger,
      counters: { ...this.counters },
      last_move_at: lastMoveAt ? new Date(lastMoveAt).toISOString() : null,
      moves_last_24h: movesLast24h,
      ledger_error: this.ledgerError,
    };
  }
}

import { capacityLine, evaluateRing, selectRing } from './capacity.mjs';
import { buildReviewBrief, filterNewFindings, formatNote, parseReview } from './review.mjs';
import { buildHelperInvocation, helperPrompt, runHelper } from './helper.mjs';
import { discoverModel, fetchStargateStatus } from './stargate.mjs';
import { readGitSnapshot } from './git.mjs';
import { ensureSandbox, removePrompt, reviewId, writePrompt, writeReview } from './sandbox.mjs';

const MODES = new Set(['off', 'auto', 'eager']);
const DELIVERIES = new Set(['observe', 'assist']);

function shortStatus(state, config) {
  if (state.mode === 'off') return 'SideCar off';
  const ring = state.status?.rings?.find(item => item.id === state.selectedRingId);
  return `SideCar ${state.mode} · ${ring ? `${ring.label} ${ring.free ?? '?'}/${ring.capacity ?? '?'}` : state.statusError ? 'capacity unavailable' : 'waiting for capacity'}`;
}

export function createSidecarRuntime({
  pi,
  config,
  configErrors = [],
  configMissing = [],
  deps = {},
} = {}) {
  if (!pi) throw new Error('SideCar runtime needs a Pi extension API');
  if (!config) throw new Error('SideCar runtime needs configuration');
  const now = deps.now ?? (() => Date.now());
  const fetchStatus = deps.fetchStatus ?? fetchStargateStatus;
  const readGit = deps.readGit ?? readGitSnapshot;
  const runReviewHelper = deps.runHelper ?? runHelper;
  const discover = deps.discoverModel ?? discoverModel;
  const makePrompt = deps.writePrompt ?? writePrompt;
  const makeReview = deps.writeReview ?? writeReview;
  const dropPrompt = deps.removePrompt ?? removePrompt;
  const makeSandbox = deps.ensureSandbox ?? ensureSandbox;
  const setIntervalFn = deps.setInterval ?? setInterval;
  const clearIntervalFn = deps.clearInterval ?? clearInterval;
  const setTimeoutFn = deps.setTimeout ?? setTimeout;
  const clearTimeoutFn = deps.clearTimeout ?? clearTimeout;
  const log = deps.log ?? (() => {});

  const state = {
    mode: 'off',
    delivery: 'assist',
    minFreeSlots: config.min_free_slots,
    sustainMs: config.sustain_ms,
    lastRing: null,
    selectedRingId: null,
    status: null,
    statusError: null,
    spareSince: new Map(),
    seen: new Map(),
    reviewTimes: [],
    lastReviewAt: 0,
    lastReviewedFingerprint: null,
    lastError: null,
    running: false,
    helperStartedAt: null,
    timer: null,
    pending: null,
    abort: null,
    ctx: null,
  };

  function updateUi() {
    if (!state.ctx?.hasUI) return;
    if (state.mode === 'off') state.ctx.ui.setStatus('sidecar', undefined);
    else state.ctx.ui.setStatus('sidecar', shortStatus(state, config));
  }

  function notify(message, type = 'info') {
    state.ctx?.ui?.notify?.(message, type);
  }

  function persist() {
    const seen = Object.fromEntries([...state.seen].slice(-100));
    try {
      pi.appendEntry('sidecar-state', {
        mode: state.mode,
        delivery: state.delivery,
        min_free_slots: state.minFreeSlots,
        sustain_ms: state.sustainMs,
        seen,
        review_times: state.reviewTimes.slice(-60),
        last_review_at: state.lastReviewAt,
        last_reviewed_fingerprint: state.lastReviewedFingerprint,
      });
    } catch (error) {
      log(`sidecar state persist failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function loadState(entries) {
    if (!Array.isArray(entries)) return;
    for (let index = entries.length - 1; index >= 0; index--) {
      const entry = entries[index];
      if (entry?.type !== 'custom' || entry.customType !== 'sidecar-state' || !entry.data) continue;
      const data = entry.data;
      if (MODES.has(data.mode)) state.mode = data.mode;
      if (DELIVERIES.has(data.delivery)) state.delivery = data.delivery;
      if (Number.isSafeInteger(data.min_free_slots) && data.min_free_slots >= 1 && data.min_free_slots <= 64) state.minFreeSlots = data.min_free_slots;
      if (Number.isSafeInteger(data.sustain_ms) && data.sustain_ms >= 0 && data.sustain_ms <= 3_600_000) state.sustainMs = data.sustain_ms;
      if (data.seen && typeof data.seen === 'object' && !Array.isArray(data.seen)) {
        state.seen = new Map(Object.entries(data.seen).filter(([, at]) => Number.isFinite(at)).slice(-100));
      }
      if (Array.isArray(data.review_times)) state.reviewTimes = data.review_times.filter(Number.isFinite).slice(-60);
      if (Number.isFinite(data.last_review_at)) state.lastReviewAt = data.last_review_at;
      if (typeof data.last_reviewed_fingerprint === 'string') state.lastReviewedFingerprint = data.last_reviewed_fingerprint;
      break;
    }
    updateUi();
    if (state.mode !== 'off') startPolling();
  }

  function attach(ctx) {
    state.ctx = ctx;
    updateUi();
  }

  function pruneSeen(at = now()) {
    const cutoff = at - 7 * 24 * 60 * 60 * 1000;
    for (const [key, value] of state.seen) if (!Number.isFinite(value) || value < cutoff) state.seen.delete(key);
    while (state.seen.size > 100) state.seen.delete(state.seen.keys().next().value);
  }

  function canReview(at = now()) {
    if (state.lastReviewAt && at - state.lastReviewAt < config.cooldown_ms) return { ok: false, reason: `cooldown (${Math.ceil((config.cooldown_ms - (at - state.lastReviewAt)) / 1000)}s remaining)` };
    state.reviewTimes = state.reviewTimes.filter(time => Number.isFinite(time) && at - time < 60 * 60 * 1000);
    if (state.reviewTimes.length >= config.max_reviews_per_hour) return { ok: false, reason: 'hourly review limit reached' };
    return { ok: true };
  }

  async function refreshCapacity() {
    try {
      const status = await fetchStatus(config, { now: now() });
      state.status = status;
      state.statusError = null;
      for (const ring of status.rings) {
        const evaluated = evaluateRing(ring, { mode: 'auto', minFreeSlots: state.minFreeSlots, allowLastSlot: config.allow_last_slot });
        if (evaluated.eligible) {
          if (!state.spareSince.has(ring.id)) state.spareSince.set(ring.id, now());
        } else {
          state.spareSince.delete(ring.id);
        }
      }
      updateUi();
      return status;
    } catch (error) {
      state.statusError = error instanceof Error ? error.message : String(error);
      if (state.status) state.status = { ...state.status, stale: true };
      updateUi();
      return null;
    }
  }

  function startPolling() {
    if (state.timer || state.mode === 'off') return;
    void refreshCapacity();
    state.timer = setIntervalFn(() => { void refreshCapacity(); }, config.capacity_poll_ms);
    state.timer?.unref?.();
  }

  function stopPolling() {
    if (state.timer) clearIntervalFn(state.timer);
    state.timer = null;
  }

  function setMode(mode, { quiet = false } = {}) {
    if (!MODES.has(mode)) throw new Error('mode must be off, auto or eager');
    state.mode = mode;
    if (mode === 'off') {
      stopPolling();
      state.abort?.abort();
    } else {
      startPolling();
    }
    persist();
    updateUi();
    if (!quiet) notify(mode === 'off' ? 'SideCar is off.' : `SideCar is ${mode}.`, 'info');
    return { ok: true, mode };
  }

  function setDelivery(delivery) {
    if (!DELIVERIES.has(delivery)) throw new Error('delivery must be observe or assist');
    state.delivery = delivery;
    persist();
    notify(`SideCar delivery: ${delivery === 'assist' ? 'advisory notes visible to the agent next turn' : 'notes visible to you only'}.`, 'info');
    return { ok: true, delivery };
  }

  function onProviderResponse(headers) {
    const value = headers && typeof headers.get === 'function'
      ? headers.get('x-ds4-node')
      : headers?.['x-ds4-node'] ?? headers?.['X-DS4-Node'];
    if (typeof value === 'string' && /^[a-zA-Z0-9][\w-]{0,63}$/.test(value)) state.lastRing = value;
  }

  function onSettled(ctx) {
    if (ctx) state.ctx = ctx;
    if (state.mode === 'off' || state.running) return;
    if (state.pending) clearTimeoutFn(state.pending);
    state.pending = setTimeoutFn(() => {
      state.pending = null;
      void reviewNow({ manual: false });
    }, config.review_debounce_ms);
    state.pending?.unref?.();
  }

  function deliver(note, meta) {
    if (state.delivery === 'observe') {
      pi.appendEntry('sidecar-note', { text: note, ...meta });
    } else {
      pi.sendMessage({
        customType: 'sidecar-note',
        content: note,
        display: true,
        details: meta,
      }, { triggerTurn: false });
    }
  }

  async function reviewNow({ manual = false } = {}) {
    if (state.running) return { ok: false, reason: 'a review is already running' };
    if (!manual && state.mode === 'off') return { ok: false, reason: 'SideCar is off' };
    if (configErrors.length) {
      const reason = `configuration error: ${configErrors.join('; ')}`;
      if (manual) notify(`SideCar cannot review: ${reason}`, 'warning');
      return { ok: false, reason };
    }
    if (!manual) {
      const gate = canReview();
      if (!gate.ok) return { ok: false, reason: gate.reason };
    }
    const status = await refreshCapacity();
    if (!status) {
      const reason = state.statusError || 'capacity unavailable';
      if (manual) notify(`SideCar cannot review: ${reason}`, 'warning');
      return { ok: false, reason };
    }
    if (status.stale) {
      const reason = 'capacity snapshot is stale';
      if (manual) notify(`SideCar cannot review: ${reason}`, 'warning');
      return { ok: false, reason };
    }
    const mode = manual ? 'eager' : state.mode;
    const selection = selectRing(status.rings, {
      mode,
      lastRing: state.lastRing,
      minFreeSlots: state.minFreeSlots,
      allowLastSlot: config.allow_last_slot,
      spareSince: state.spareSince,
      now: now(),
      sustainMs: state.sustainMs,
    });
    if (!selection.ring) {
      state.selectedRingId = null;
      updateUi();
      if (manual) notify(`SideCar is waiting: ${selection.reason}`, 'info');
      return { ok: false, reason: selection.reason };
    }
    state.selectedRingId = selection.ring.id;
    updateUi();
    let model;
    try {
      model = await discover(config);
    } catch (error) {
      state.lastError = `model discovery failed: ${error instanceof Error ? error.message : String(error)}`;
      if (manual) notify(`SideCar cannot review: ${state.lastError}`, 'warning');
      return { ok: false, reason: state.lastError };
    }
    if (!model) {
      state.lastError = 'no Stargate model was discovered';
      if (manual) notify(`SideCar cannot review: ${state.lastError}`, 'warning');
      return { ok: false, reason: state.lastError };
    }
    if (!config.api_key) {
      state.lastError = 'SIDECAR_API_KEY is required';
      if (manual) notify(`SideCar cannot review: ${state.lastError}`, 'warning');
      return { ok: false, reason: state.lastError };
    }
    const project = state.ctx?.cwd;
    if (!project) {
      state.lastError = 'no project directory is attached to this session';
      if (manual) notify(`SideCar cannot review: ${state.lastError}`, 'warning');
      return { ok: false, reason: state.lastError };
    }
    const git = await readGit(pi.exec.bind(pi), project).catch(error => ({ available: false, reason: error instanceof Error ? error.message : String(error) }));
    let entries = [];
    try { entries = state.ctx?.sessionManager?.getBranch?.() ?? []; } catch { entries = []; }
    const brief = buildReviewBrief({
      entries,
      cwd: project,
      git,
      lastRing: state.lastRing,
      now: now(),
      maxChars: config.max_brief_chars,
    });
    if (!manual && brief.fingerprint === state.lastReviewedFingerprint) return { ok: false, reason: 'no new work since the last review' };

    const id = reviewId(now());
    const route = config.ring_routes[selection.ring.id] ?? selection.ring.route ?? null;
    const sessionKey = `sidecar:${id}`;
    state.running = true;
    state.helperStartedAt = now();
    state.abort = new AbortController();
    state.lastError = null;
    let promptPath = null;
    try {
      makeSandbox(config.sandbox);
      promptPath = makePrompt(config, id, helperPrompt(brief.text));
      const invocation = buildHelperInvocation({
        config,
        project,
        promptPath,
        model,
        route,
        sessionKey,
      });
      const helper = await runReviewHelper(invocation, {
        timeout: config.helper_timeout_ms,
        signal: state.abort.signal,
      });
      const review = parseReview(helper.text, { maxFindings: config.max_findings });
      const fresh = filterNewFindings(review, state.seen);
      const elapsedMs = now() - state.helperStartedAt;
      const meta = {
        review_id: id,
        ring: selection.ring.label,
        ring_id: selection.ring.id,
        model,
        route,
        pinned: Boolean(route),
        elapsed_ms: elapsedMs,
        findings: fresh.findings.length,
        summary: fresh.summary,
        created_at: now(),
      };
      try { makeReview(config, id, { ...fresh, meta }); } catch (error) { log(`sidecar review persist failed: ${error instanceof Error ? error.message : String(error)}`); }
      state.lastReviewAt = now();
      state.lastReviewedFingerprint = brief.fingerprint;
      state.reviewTimes.push(state.lastReviewAt);
      state.reviewTimes = state.reviewTimes.filter(time => now() - time < 60 * 60 * 1000).slice(-60);
      for (const finding of fresh.findings) state.seen.set(finding.fingerprint, now());
      pruneSeen();
      persist();
      if (!fresh.findings.length) {
        if (manual) notify('SideCar found no new evidence-backed issues.', 'info');
        return { ok: true, findings: 0, review_id: id };
      }
      try {
        deliver(formatNote(fresh, {
          ring: selection.ring.label,
          model,
          pinned: Boolean(route),
          elapsedMs,
          now: now(),
          maxChars: config.max_note_chars,
        }), meta);
      } catch (error) {
        state.lastError = `note delivery failed: ${error instanceof Error ? error.message : String(error)}`;
        if (manual) notify(`SideCar found findings but could not deliver the note: ${state.lastError}`, 'warning');
        return { ok: false, reason: state.lastError, review_id: id };
      }
      if (manual) notify(`SideCar added ${fresh.findings.length} finding${fresh.findings.length === 1 ? '' : 's'} from ${selection.ring.label}.`, 'info');
      return { ok: true, findings: fresh.findings.length, review_id: id, ring: selection.ring.id };
    } catch (error) {
      state.lastError = error instanceof Error ? error.message : String(error);
      if (manual) notify(`SideCar review failed: ${state.lastError}`, 'warning');
      return { ok: false, reason: state.lastError };
    } finally {
      state.running = false;
      state.helperStartedAt = null;
      state.abort = null;
      if (promptPath) {
        try { dropPrompt(config, promptPath); } catch { /* prompt cleanup is best effort */ }
      }
      updateUi();
    }
  }

  function statusText() {
    const lines = [];
    lines.push(`SideCar: ${state.mode} · delivery ${state.delivery}`);
    lines.push(`Sandbox: ${config.sandbox}`);
    if (configErrors.length) lines.push(`Config errors: ${configErrors.join('; ')}`);
    if (configMissing.length) lines.push(`Missing: ${configMissing.join(', ')}`);
    if (state.statusError) lines.push(`Capacity: unavailable — ${state.statusError}`);
    else if (state.status) {
      lines.push(`Capacity: ${state.status.stale ? 'stale' : 'live'} from ${state.status.source}`);
      for (const ring of state.status.rings) {
        const gate = evaluateRing(ring, { mode: state.mode === 'off' ? 'auto' : state.mode, minFreeSlots: state.minFreeSlots, allowLastSlot: config.allow_last_slot });
        lines.push(`- ${capacityLine(ring)}${gate.eligible ? '' : ` · ${gate.reasons.join(', ')}`}`);
      }
    } else lines.push('Capacity: not read yet');
    lines.push(`Main session ring: ${state.lastRing ?? 'unknown'}`);
    lines.push(`Last review: ${state.lastReviewAt ? new Date(state.lastReviewAt).toISOString() : 'never'}`);
    if (state.running) lines.push('Helper: running');
    if (state.lastError) lines.push(`Last error: ${state.lastError}`);
    return lines.join('\n');
  }

  function helpText() {
    return [
      'SideCar commands:',
      '/sidecar status — capacity, mode, sandbox, last review',
      '/sidecar setup — status plus environment guidance',
      '/sidecar auto — review only when a recipe ring has spare capacity',
      '/sidecar eager — review when a ring has one free slot (never when queued)',
      '/sidecar off — stop background reviews',
      '/sidecar observe — notes visible to you only',
      '/sidecar assist — notes visible to the agent next turn',
      '/sidecar review — run one read-only review now',
      '/sidecar threshold N — auto comfort threshold (free slots)',
      '/sidecar sustain S — auto sustain window in seconds',
      '/sidecar reset — clear the seen-finding ledger and rate limits',
    ].join('\n');
  }

  async function command(args, ctx) {
    if (ctx) state.ctx = ctx;
    const [action = 'status', ...rest] = String(args ?? '').trim().split(/\s+/).filter(Boolean);
    try {
      if (action === 'help') return notify(helpText(), 'info');
      if (action === 'status' || action === 'setup') {
        await refreshCapacity();
        const setup = action === 'setup'
          ? '\n\nSet SIDECAR_API_KEY, SIDECAR_MODEL and (optionally) SIDECAR_STARGATE_URL in the environment, then restart Pi or reload the extension. The dashboard must be running for ring mode and capacity.'
          : '';
        return notify(`${statusText()}${setup}`, 'info');
      }
      if (action === 'auto' || action === 'eager' || action === 'off') {
        setMode(action);
        return;
      }
      if (action === 'observe' || action === 'assist') {
        setDelivery(action);
        return;
      }
      if (action === 'review' || action === 'now') {
        const result = await reviewNow({ manual: true });
        if (!result.ok) notify(`SideCar: ${result.reason}`, 'info');
        return;
      }
      if (action === 'threshold') {
        const value = Number(rest[0]);
        if (!Number.isSafeInteger(value) || value < 1 || value > 64) throw new Error('threshold must be 1–64 free slots');
        state.minFreeSlots = value;
        persist();
        notify(`SideCar auto threshold: ${value} free slots.`, 'info');
        return;
      }
      if (action === 'sustain') {
        const seconds = Number(rest[0]);
        if (!Number.isFinite(seconds) || seconds < 0 || seconds > 3600) throw new Error('sustain must be 0–3600 seconds');
        state.sustainMs = Math.round(seconds * 1000);
        persist();
        notify(`SideCar auto sustain: ${seconds}s.`, 'info');
        return;
      }
      if (action === 'sandbox') return notify(`SideCar sandbox: ${config.sandbox}`, 'info');
      if (action === 'reset') {
        state.seen.clear();
        state.reviewTimes = [];
        state.lastReviewAt = 0;
        state.lastReviewedFingerprint = null;
        persist();
        notify('SideCar review ledger and rate limits reset.', 'info');
        return;
      }
      notify(helpText(), 'info');
    } catch (error) {
      notify(`SideCar: ${error instanceof Error ? error.message : String(error)}`, 'warning');
    }
  }

  function shutdown() {
    stopPolling();
    if (state.pending) clearTimeoutFn(state.pending);
    state.pending = null;
    state.abort?.abort();
    state.abort = null;
    state.running = false;
    state.ctx = null;
  }

  return {
    state,
    attach,
    loadState,
    setMode,
    setDelivery,
    onProviderResponse,
    onSettled,
    refreshCapacity,
    reviewNow,
    statusText,
    helpText,
    command,
    shutdown,
    updateUi,
  };
}

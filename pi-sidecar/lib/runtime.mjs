import { capacityLine, evaluateRing, selectRing } from './capacity.mjs';
import { buildReviewBrief, filterNewFindings, formatCompactNote, formatNote, formatReviewSummary, parseReview, severityRank } from './review.mjs';
import { buildHelperInvocation, helperActivity, helperPrompt, runHelper } from './helper.mjs';
import { discoverModel, fetchStargateStatus } from './stargate.mjs';
import { readGitSnapshot } from './git.mjs';
import { chooseProjectRoot, readWorktrees } from './project.mjs';
import { ensureSandbox, readLatestReview, removePrompt, reviewId, sandboxDirectory, writePrompt, writeReview } from './sandbox.mjs';

const MODES = new Set(['off', 'whenfree', 'on']);
const DELIVERIES = new Set(['observe', 'assist']);
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function reusableCurrentModel(ctx, config) {
  const model = ctx?.model;
  if (!model || typeof model.provider !== 'string' || typeof model.id !== 'string' || typeof model.baseUrl !== 'string') return null;
  try {
    const base = new URL(model.baseUrl);
    const stargate = new URL(config.stargate_url);
    const sameLoopback = LOOPBACK.has(base.hostname) && LOOPBACK.has(stargate.hostname) && base.port === stargate.port;
    if (base.origin !== stargate.origin && !sameLoopback) return null;
    return { id: model.id, spec: `${model.provider}/${model.id}` };
  } catch {
    return null;
  }
}

function shortStatus(state) {
  if (state.mode === 'off') return 'SideCar off';
  if (state.running) return `SideCar reviewing · ${state.activity ?? 'helper'}`;
  const ring = state.status?.rings?.find(item => item.id === state.selectedRingId);
  const where = state.mode === 'on' ? 'normal traffic' : state.scope === 'ring' ? 'idle ring' : 'spare slot';
  return `SideCar ${state.mode} · ${where} · ${ring ? `${ring.label} ${ring.free ?? '?'}/${ring.capacity ?? '?'}` : state.statusError ? 'capacity unavailable' : 'waiting'}`;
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
  const listWorktrees = deps.listWorktrees ?? readWorktrees;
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
    scope: config.capacity_scope ?? 'ring',
    minFreeSlots: config.min_free_slots,
    sustainMs: config.sustain_ms,
    cooldownMs: config.cooldown_ms,
    maxReviewsPerHour: config.max_reviews_per_hour,
    instructions: '',
    activity: null,
    lastReview: null,
    lastRing: null,
    projectRoot: null,
    projectSource: null,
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
    else state.ctx.ui.setStatus('sidecar', shortStatus(state));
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
        capacity_scope: state.scope,
        min_free_slots: state.minFreeSlots,
        sustain_ms: state.sustainMs,
        cooldown_ms: state.cooldownMs,
        max_reviews_per_hour: state.maxReviewsPerHour,
        instructions: state.instructions,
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
      if (data.mode === 'auto') state.mode = 'whenfree';
      else if (data.mode === 'eager') state.mode = 'on';
      else if (MODES.has(data.mode)) state.mode = data.mode;
      if (DELIVERIES.has(data.delivery)) state.delivery = data.delivery;
      if (['ring', 'slot'].includes(data.capacity_scope)) state.scope = data.capacity_scope;
      if (Number.isSafeInteger(data.min_free_slots) && data.min_free_slots >= 1 && data.min_free_slots <= 64) state.minFreeSlots = data.min_free_slots;
      if (Number.isSafeInteger(data.sustain_ms) && data.sustain_ms >= 0 && data.sustain_ms <= 3_600_000) state.sustainMs = data.sustain_ms;
      if (Number.isSafeInteger(data.cooldown_ms) && data.cooldown_ms >= 0 && data.cooldown_ms <= 86_400_000) state.cooldownMs = data.cooldown_ms;
      if (Number.isSafeInteger(data.max_reviews_per_hour) && data.max_reviews_per_hour >= 1 && data.max_reviews_per_hour <= 60) state.maxReviewsPerHour = data.max_reviews_per_hour;
      if (typeof data.instructions === 'string') state.instructions = data.instructions.slice(0, 8_000);
      if (data.seen && typeof data.seen === 'object' && !Array.isArray(data.seen)) {
        state.seen = new Map(Object.entries(data.seen)
          .map(([key, value]) => [key, typeof value === 'number' ? { at: value, severity: 'note' } : value])
          .filter(([, value]) => Number.isFinite(value?.at))
          .slice(-100));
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
    if (!state.projectRoot) {
      state.projectRoot = ctx?.cwd ?? null;
      state.projectSource = state.projectRoot ? 'cwd' : null;
    }
    updateUi();
    let entries = [];
    try { entries = ctx?.sessionManager?.getBranch?.() ?? []; } catch { entries = []; }
    void resolveProject(entries).catch(() => {});
  }

  async function resolveProject(entries = []) {
    const cwd = state.ctx?.cwd;
    if (!cwd) return null;
    const worktrees = await listWorktrees(pi.exec.bind(pi), cwd).catch(() => []);
    const resolved = chooseProjectRoot({ cwd, entries, worktrees });
    state.projectRoot = resolved.root;
    state.projectSource = resolved.source;
    return resolved;
  }

  async function latestReview() {
    let project = state.projectRoot;
    if (!project || state.projectSource !== 'worktree') {
      let entries = [];
      try { entries = state.ctx?.sessionManager?.getBranch?.() ?? []; } catch { entries = []; }
      project = (await resolveProject(entries))?.root ?? null;
    }
    return readLatestReview(config, project);
  }

  function pruneSeen(at = now()) {
    const cutoff = at - 7 * 24 * 60 * 60 * 1000;
    for (const [key, value] of state.seen) {
      const at = typeof value === 'number' ? value : value?.at;
      if (!Number.isFinite(at) || at < cutoff) state.seen.delete(key);
    }
    while (state.seen.size > 100) state.seen.delete(state.seen.keys().next().value);
  }

  function canReview(at = now()) {
    if (state.lastReviewAt && at - state.lastReviewAt < state.cooldownMs) return { ok: false, reason: `cooldown (${Math.ceil((state.cooldownMs - (at - state.lastReviewAt)) / 1000)}s remaining)` };
    state.reviewTimes = state.reviewTimes.filter(time => Number.isFinite(time) && at - time < 60 * 60 * 1000);
    if (state.reviewTimes.length >= state.maxReviewsPerHour) return { ok: false, reason: 'hourly review limit reached' };
    return { ok: true };
  }

  async function refreshCapacity() {
    try {
      const status = await fetchStatus(config, { now: now() });
      state.status = status;
      state.statusError = null;
      for (const ring of status.rings) {
        const evaluated = evaluateRing(ring, { mode: 'whenfree', scope: state.scope, minFreeSlots: state.minFreeSlots });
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
    if (!MODES.has(mode)) throw new Error('mode must be off, whenfree or on');
    state.mode = mode;
    if (mode === 'off') {
      stopPolling();
      state.abort?.abort();
    } else {
      startPolling();
    }
    persist();
    updateUi();
    if (!quiet) notify(mode === 'off' ? 'SideCar is off.' : mode === 'on' ? 'SideCar is on: normal traffic; it may queue behind active work.' : 'SideCar is whenfree: it will wait for spare capacity.', 'info');
    return { ok: true, mode };
  }

  function setDelivery(delivery) {
    if (!DELIVERIES.has(delivery)) throw new Error('delivery must be observe or assist');
    state.delivery = delivery;
    persist();
    notify(`SideCar delivery: ${delivery === 'assist' ? 'advisory notes visible to the agent next turn' : 'notes visible to you only'}.`, 'info');
    return { ok: true, delivery };
  }

  function setScope(scope) {
    if (!['ring', 'slot'].includes(scope)) throw new Error('capacity scope must be ring or slot');
    state.scope = scope;
    state.spareSince.clear();
    persist();
    updateUi();
    notify(scope === 'ring'
      ? 'SideCar capacity: whole idle ring only. It will not share an active ring.'
      : 'SideCar whenfree capacity: spare slot. It may share an active ring only when the comfort threshold is free.', 'info');
    return { ok: true, scope };
  }

  function setInstructions(instructions) {
    state.instructions = String(instructions ?? '').slice(0, 8_000);
    persist();
    notify(state.instructions.trim() ? 'SideCar extra instructions saved for this session.' : 'SideCar extra instructions cleared.', 'info');
    return { ok: true, instructions: state.instructions };
  }

  function setCooldown(seconds) {
    const value = Number(seconds);
    if (!Number.isFinite(value) || value < 0 || value > 86_400) throw new Error('cooldown must be 0–86400 seconds');
    state.cooldownMs = Math.round(value * 1000);
    persist();
    notify(`SideCar cooldown: ${value}s.`, 'info');
    return { ok: true, cooldown_ms: state.cooldownMs };
  }

  function setMaxReviews(value) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 60) throw new Error('max reviews per hour must be 1–60');
    state.maxReviewsPerHour = value;
    persist();
    notify(`SideCar hourly cap: ${value}.`, 'info');
    return { ok: true, max_reviews_per_hour: value };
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

  function deliver(note, meta, fullNote = note) {
    if (state.delivery === 'observe') {
      pi.appendEntry('sidecar-note', { text: fullNote, ...meta });
    } else {
      pi.sendMessage({
        customType: 'sidecar-note',
        content: note,
        display: true,
        details: { ...meta, full_note: fullNote },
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
    const mode = manual ? 'on' : state.mode;
    const selection = selectRing(status.rings, {
      mode,
      scope: state.scope,
      lastRing: state.lastRing,
      minFreeSlots: state.minFreeSlots,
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
    const currentModel = reusableCurrentModel(state.ctx, config);
    let model;
    let providerModel = null;
    if (!config.api_key) {
      if (!currentModel) {
        state.lastError = 'SIDECAR_API_KEY is required, or use a Pi model served by the Stargate Door';
        if (manual) notify(`SideCar cannot review: ${state.lastError}`, 'warning');
        return { ok: false, reason: state.lastError };
      }
      model = currentModel.id;
      providerModel = currentModel.spec;
    } else {
      try {
        model = await discover(config);
      } catch (error) {
        state.lastError = `model discovery failed: ${error instanceof Error ? error.message : String(error)}`;
        if (!currentModel) {
          if (manual) notify(`SideCar cannot review: ${state.lastError}`, 'warning');
          return { ok: false, reason: state.lastError };
        }
        model = currentModel.id;
        providerModel = currentModel.spec;
      }
      if (!model && currentModel) {
        model = currentModel.id;
        providerModel = currentModel.spec;
      }
      if (!model) {
        state.lastError = 'no Stargate model was discovered';
        if (manual) notify(`SideCar cannot review: ${state.lastError}`, 'warning');
        return { ok: false, reason: state.lastError };
      }
    }
    let entries = [];
    try { entries = state.ctx?.sessionManager?.getBranch?.() ?? []; } catch { entries = []; }
    const projectInfo = await resolveProject(entries);
    const project = projectInfo?.root;
    if (!project) {
      state.lastError = 'no project directory is attached to this session';
      if (manual) notify(`SideCar cannot review: ${state.lastError}`, 'warning');
      return { ok: false, reason: state.lastError };
    }
    const git = await readGit(pi.exec.bind(pi), project).catch(error => ({ available: false, reason: error instanceof Error ? error.message : String(error) }));
    const brief = buildReviewBrief({
      entries,
      cwd: project,
      projectSource: projectInfo.source,
      git,
      lastRing: state.lastRing,
      now: now(),
      maxChars: config.max_brief_chars,
    });
    if (!manual && brief.fingerprint === state.lastReviewedFingerprint) return { ok: false, reason: 'no new work since the last review' };

    const id = reviewId(now());
    const route = providerModel ? null : (config.ring_routes[selection.ring.id] ?? selection.ring.route ?? null);
    const sessionKey = `sidecar:${id}`;
    state.running = true;
    state.helperStartedAt = now();
    state.abort = new AbortController();
    state.lastError = null;
    let promptPath = null;
    try {
      const projectSandbox = sandboxDirectory(config, project);
      makeSandbox(projectSandbox);
      promptPath = makePrompt(config, id, helperPrompt(brief.text, state.instructions), project);
      const invocation = buildHelperInvocation({
        config,
        project,
        promptPath,
        model,
        providerModel,
        route,
        sessionKey,
      });
      const helper = await runReviewHelper(invocation, {
        timeout: config.helper_timeout_ms,
        signal: state.abort.signal,
        onEvent: event => {
          const activity = helperActivity(event);
          if (activity) {
            state.activity = activity;
            updateUi();
          }
        },
      });
      const review = parseReview(helper.text, { maxFindings: config.max_findings });
      const fresh = filterNewFindings(review, state.seen);
      const elapsedMs = now() - state.helperStartedAt;
      const meta = {
        review_id: id,
        ring: selection.ring.label,
        ring_id: selection.ring.id,
        model: providerModel ?? model,
        project,
        project_source: projectInfo.source,
        route,
        pinned: Boolean(route),
        elapsed_ms: elapsedMs,
        findings: fresh.findings.length,
        finding_titles: fresh.findings.map(finding => `${finding.severity}: ${finding.title}`),
        summary: fresh.summary,
        goal: brief.last_user.slice(0, 600),
        actions: brief.actions.slice(-8),
        created_at: now(),
      };
      state.lastReview = { ...fresh, meta };
      try { makeReview(config, id, { ...fresh, meta }, project); } catch (error) { log(`sidecar review persist failed: ${error instanceof Error ? error.message : String(error)}`); }
      state.lastReviewAt = now();
      state.lastReviewedFingerprint = brief.fingerprint;
      state.reviewTimes.push(state.lastReviewAt);
      state.reviewTimes = state.reviewTimes.filter(time => now() - time < 60 * 60 * 1000).slice(-60);
      for (const finding of fresh.findings) {
        const prior = state.seen.get(finding.fingerprint);
        const priorRank = typeof prior === 'number' ? -1 : severityRank(prior?.severity);
        if (!prior || severityRank(finding.severity) < priorRank) state.seen.set(finding.fingerprint, { at: now(), severity: finding.severity });
      }
      pruneSeen();
      persist();
      if (!fresh.findings.length) {
        if (manual) notify('SideCar found no new evidence-backed issues.', 'info');
        return { ok: true, findings: 0, review_id: id };
      }
      try {
        const noteOptions = {
          ring: selection.ring.label,
          model: providerModel ?? model,
          pinned: Boolean(route),
          elapsedMs,
          now: now(),
        };
        const fullNote = formatNote(fresh, { ...noteOptions, maxChars: config.max_note_chars });
        const compactNote = formatCompactNote(fresh, { ...noteOptions, maxFindings: config.note_max_findings });
        deliver(compactNote, meta, fullNote);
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
      state.activity = null;
      if (promptPath) {
        try { dropPrompt(config, promptPath); } catch { /* prompt cleanup is best effort */ }
      }
      updateUi();
    }
  }

  function statusText() {
    const lines = [];
    const currentModel = reusableCurrentModel(state.ctx, config);
    const where = state.mode === 'on' ? 'normal traffic' : state.mode === 'off' ? null : (state.scope === 'ring' ? 'idle ring' : 'spare slot');
    lines.push(`SideCar: ${state.mode}${where ? ` · ${where}` : ''} · delivery ${state.delivery}`);
    if (state.mode === 'on') lines.push('On mode: helper requests use normal admission and may queue behind active work.');
    lines.push(`Project: ${state.projectRoot ?? state.ctx?.cwd ?? 'unknown'}${state.projectSource ? ` (${state.projectSource})` : ''}`);
    lines.push(`Sandbox: ${sandboxDirectory(config, state.projectRoot ?? state.ctx?.cwd ?? null)}`);
    lines.push(`Extra instructions: ${state.instructions.trim() ? `${state.instructions.trim().slice(0, 120)}${state.instructions.trim().length > 120 ? '…' : ''}` : 'none'}`);
    lines.push(`Helper: ${config.api_key ? `sidecar-stargate/${config.model ?? 'auto-discovered'}` : currentModel ? `${currentModel.spec} (current Pi provider)` : 'unavailable — no API key and current Pi model is not on the Stargate Door'}`);
    if (configErrors.length) lines.push(`Config errors: ${configErrors.join('; ')}`);
    const missing = configMissing.filter(name => !(name === 'SIDECAR_API_KEY' && currentModel));
    if (missing.length) lines.push(`Missing: ${missing.join(', ')}`);
    if (state.statusError) lines.push(`Capacity: unavailable — ${state.statusError}`);
    else if (state.status) {
      lines.push(`Capacity: ${state.status.stale ? 'stale' : 'live'} from ${state.status.source}`);
      for (const ring of state.status.rings) {
        const gate = evaluateRing(ring, {
          mode: state.mode === 'off' ? 'whenfree' : state.mode,
          scope: state.scope,
          minFreeSlots: state.minFreeSlots,
            });
        lines.push(`- ${capacityLine(ring)}${gate.eligible ? '' : ` · ${gate.reasons.join(', ')}`}`);
      }
    } else lines.push('Capacity: not read yet');
    lines.push(`Main session ring: ${state.lastRing ?? 'unknown'}`);
    lines.push(`Last review: ${state.lastReviewAt ? new Date(state.lastReviewAt).toISOString() : 'never'}`);
    if (state.running) lines.push(`Helper: running${state.activity ? ` — ${state.activity}` : ''}`);
    if (state.lastReview) lines.push(formatReviewSummary(state.lastReview, state.lastReview.meta));
    if (state.lastError) lines.push(`Last error: ${state.lastError}`);
    return lines.join('\n');
  }

  function helpText() {
    return [
      'SideCar commands:',
      '/sidecar — open the settings menu',
      '/sidecar status — capacity, mode, sandbox, last review',
      '/sidecar setup — status plus environment guidance',
      '/sidecar whenfree — review only when the chosen capacity level is available',
      '/sidecar on — normal traffic; may queue behind active work',
      '/sidecar off — stop background reviews',
      '/sidecar ring | slot — whole idle ring vs spare slot on an active ring',
      '/sidecar observe | assist — note delivery',
      '/sidecar instructions [text] — extra review instructions',
      '/sidecar review — run one read-only review now',
      '/sidecar last — show the latest saved review',
      '/sidecar threshold N — whenfree comfort threshold (slot mode)',
      '/sidecar sustain S — whenfree sustain window in seconds',
      '/sidecar cooldown S — minimum seconds between reviews',
      '/sidecar max N — maximum reviews per hour',
      '/sidecar reset — clear the seen-finding ledger and rate limits',
    ].join('\n');
  }

  async function choose(ctx, title, options) {
    const labels = options.map(option => option.label);
    const picked = await ctx.ui.select(title, labels);
    return options.find(option => option.label === picked)?.value;
  }

  async function menu(ctx) {
    if (!ctx?.hasUI || !ctx.ui?.select) return notify(statusText(), 'info');
    for (;;) {
      const choice = await ctx.ui.select(
        `SideCar — ${state.mode}${state.mode === 'off' ? '' : ` · ${state.mode === 'on' ? 'normal traffic' : (state.scope === 'ring' ? 'idle ring' : 'spare slot')}`} · ${state.delivery}`,
        [
          'Status',
          `Mode: ${state.mode} (default: off)`,
          `Capacity (whenfree): ${state.scope === 'ring' ? 'idle ring' : 'spare slot'} (default: idle ring)`,
          `Delivery: ${state.delivery} (default: assist)`,
          `Extra instructions: ${state.instructions.trim() ? `${state.instructions.trim().slice(0, 48)}…` : 'none'}`,
          `Whenfree threshold: ${state.minFreeSlots} free slots (slot mode)`,
          `Sustain: ${Math.round(state.sustainMs / 1000)}s`,
          `Cooldown: ${Math.round(state.cooldownMs / 1000)}s`,
          `Max reviews/hour: ${state.maxReviewsPerHour}`,
          'Review now',
          'Last review',
          `Sandbox: ${sandboxDirectory(config, state.projectRoot ?? state.ctx?.cwd ?? null)}`,
          'Reset ledger',
          'Done',
        ],
      );
      if (!choice || choice === 'Done') return;
      if (choice === 'Status') {
        await refreshCapacity();
        notify(statusText(), 'info');
        continue;
      }
      if (choice.startsWith('Mode:')) {
        const mode = await choose(ctx, 'SideCar mode', [
          { label: 'Off (default)', value: 'off' },
          { label: 'When free — only spare capacity; never queues', value: 'whenfree' },
          { label: 'On — normal traffic; may queue behind active work', value: 'on' },
        ]);
        if (mode) setMode(mode);
        continue;
      }
      if (choice.startsWith('Capacity')) {
        const scope = await choose(ctx, 'SideCar capacity level', [
          { label: 'Idle ring only (default) — do not share an active ring', value: 'ring' },
          { label: 'Spare slot — may share an active ring; can add concurrency', value: 'slot' },
        ]);
        if (scope) setScope(scope);
        continue;
      }
      if (choice.startsWith('Delivery:')) {
        const delivery = await choose(ctx, 'SideCar delivery', [
          { label: 'Observe — notes visible to you only', value: 'observe' },
          { label: 'Assist — agent sees notes next turn (default)', value: 'assist' },
        ]);
        if (delivery) setDelivery(delivery);
        continue;
      }
      if (choice.startsWith('Extra instructions:')) {
        const text = await ctx.ui.editor('SideCar extra instructions', state.instructions);
        if (text !== undefined) setInstructions(text);
        continue;
      }
      if (choice.startsWith('Whenfree threshold:')) {
        const value = await ctx.ui.input('Whenfree free-slot threshold (1–64)', String(state.minFreeSlots));
        if (value !== undefined) {
          const number = Number(value);
          if (!Number.isSafeInteger(number) || number < 1 || number > 64) notify('Threshold must be 1–64 free slots.', 'warning');
          else {
            state.minFreeSlots = number;
            persist();
            notify(`SideCar whenfree threshold: ${number} free slots.`, 'info');
          }
        }
        continue;
      }
      if (choice.startsWith('Sustain:')) {
        const value = await ctx.ui.input('Whenfree sustain window in seconds (0–3600)', String(Math.round(state.sustainMs / 1000)));
        if (value !== undefined) {
          const number = Number(value);
          if (!Number.isFinite(number) || number < 0 || number > 3600) notify('Sustain must be 0–3600 seconds.', 'warning');
          else {
            state.sustainMs = Math.round(number * 1000);
            persist();
            notify(`SideCar whenfree sustain: ${number}s.`, 'info');
          }
        }
        continue;
      }
      if (choice.startsWith('Cooldown:')) {
        const value = await ctx.ui.input('Minimum seconds between reviews (0–86400)', String(Math.round(state.cooldownMs / 1000)));
        if (value !== undefined) {
          try { setCooldown(Number(value)); } catch (error) { notify(error.message, 'warning'); }
        }
        continue;
      }
      if (choice.startsWith('Max reviews/hour:')) {
        const value = await ctx.ui.input('Maximum reviews per hour (1–60)', String(state.maxReviewsPerHour));
        if (value !== undefined) {
          try { setMaxReviews(Number(value)); } catch (error) { notify(error.message, 'warning'); }
        }
        continue;
      }
      if (choice === 'Review now') {
        const result = await reviewNow({ manual: true });
        if (!result.ok) notify(`SideCar: ${result.reason}`, 'info');
        continue;
      }
      if (choice === 'Last review') {
        const latest = await latestReview();
        notify(latest ? formatReviewSummary(latest.data, latest.data.meta) : 'SideCar has no saved review yet.', 'info');
        continue;
      }
      if (choice.startsWith('Sandbox:')) {
        notify(`SideCar sandbox: ${sandboxDirectory(config, state.projectRoot ?? state.ctx?.cwd ?? null)}`, 'info');
        continue;
      }
      if (choice === 'Reset ledger') {
        if (await ctx.ui.confirm('Reset SideCar ledger?', 'This clears seen findings, cooldowns and the hourly counter. It does not delete saved reviews.')) {
          state.seen.clear();
          state.reviewTimes = [];
          state.lastReviewAt = 0;
          state.lastReviewedFingerprint = null;
          persist();
          notify('SideCar review ledger and rate limits reset.', 'info');
        }
        continue;
      }
    }
  }

  async function command(args, ctx) {
    if (ctx) state.ctx = ctx;
    const [action, ...rest] = String(args ?? '').trim().split(/\s+/).filter(Boolean);
    try {
      if (!action || action === 'menu') {
        if (ctx?.hasUI) return menu(ctx);
        return notify(statusText(), 'info');
      }
      if (action === 'help') return notify(helpText(), 'info');
      if (action === 'status' || action === 'setup') {
        await refreshCapacity();
        const setup = action === 'setup'
          ? '\n\nSet SIDECAR_API_KEY, SIDECAR_MODEL and (optionally) SIDECAR_STARGATE_URL in the environment, then restart Pi or reload the extension. If the current Pi model already points at the Stargate Door, SideCar reuses that provider and no key is needed. The dashboard must be running for ring mode and capacity.'
          : '';
        return notify(`${statusText()}${setup}`, 'info');
      }
      if (action === 'whenfree' || action === 'on' || action === 'off') {
        setMode(action);
        return;
      }
      if (action === 'observe' || action === 'assist') {
        setDelivery(action);
        return;
      }
      if (action === 'ring' || action === 'slot' || action === 'scope') {
        const scope = action === 'scope' ? rest[0] : action;
        if (!['ring', 'slot'].includes(scope)) throw new Error('scope must be ring or slot');
        setScope(scope);
        return;
      }
      if (action === 'instructions') {
        if (rest.length) return setInstructions(rest.join(' '));
        if (!ctx?.hasUI || !ctx.ui?.editor) return notify(`SideCar extra instructions: ${state.instructions || '(none)'}`, 'info');
        const text = await ctx.ui.editor('SideCar extra instructions', state.instructions);
        if (text !== undefined) setInstructions(text);
        return;
      }
      if (action === 'review' || action === 'now') {
        const result = await reviewNow({ manual: true });
        if (!result.ok) notify(`SideCar: ${result.reason}`, 'info');
        return;
      }
      if (action === 'last') {
        const latest = await latestReview();
        return notify(latest ? formatReviewSummary(latest.data, latest.data.meta) : 'SideCar has no saved review yet.', 'info');
      }
      if (action === 'threshold') {
        const value = Number(rest[0]);
        if (!Number.isSafeInteger(value) || value < 1 || value > 64) throw new Error('threshold must be 1–64 free slots');
        state.minFreeSlots = value;
        persist();
        notify(`SideCar whenfree threshold: ${value} free slots.`, 'info');
        return;
      }
      if (action === 'sustain') {
        const seconds = Number(rest[0]);
        if (!Number.isFinite(seconds) || seconds < 0 || seconds > 3600) throw new Error('sustain must be 0–3600 seconds');
        state.sustainMs = Math.round(seconds * 1000);
        persist();
        notify(`SideCar whenfree sustain: ${seconds}s.`, 'info');
        return;
      }
      if (action === 'cooldown') return setCooldown(Number(rest[0]));
      if (action === 'max') return setMaxReviews(Number(rest[0]));
      if (action === 'sandbox') return notify(`SideCar sandbox: ${sandboxDirectory(config, state.projectRoot ?? state.ctx?.cwd ?? null)}`, 'info');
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
    setScope,
    setInstructions,
    setCooldown,
    setMaxReviews,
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

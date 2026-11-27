import fs from 'node:fs';
import path from 'node:path';

export const RING_CONSOLE_SCHEMA = 1;

const numberFormat = new Intl.NumberFormat('en-US');
const text = (value, limit = 160) => typeof value === 'string' && value.trim() ? value.trim().slice(0, limit) : null;
const integer = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const number = value => Number.isFinite(value) ? value : null;
const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
const oneOf = (value, allowed, fallback = null) => allowed.includes(value) ? value : fallback;
const stringList = (value, allowed, limit = 8) => Array.isArray(value)
  ? [...new Set(value.filter(item => allowed.includes(item)))].slice(0, limit)
  : [];

export function formatTokens(value) {
  return Number.isSafeInteger(value) && value >= 0 ? numberFormat.format(value) : 'unknown';
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return 'unknown';
  if (ms >= 86400000) return `${(ms / 86400000).toFixed(1).replace(/\.0$/, '')}d`;
  if (ms >= 3600000) return `${(ms / 3600000).toFixed(1).replace(/\.0$/, '')}h`;
  if (ms >= 60000) return `${Math.round(ms / 60000)}m`;
  return `${Math.round(ms / 1000)}s`;
}

function nominalForDisplay(raw) {
  if (!isObject(raw)) return {};
  return {
    context_length: integer(raw.context_length),
    max_num_seqs: integer(raw.max_num_seqs),
    max_num_batched_tokens: integer(raw.max_num_batched_tokens),
    long_prefill_token_threshold: integer(raw.long_prefill_token_threshold),
    max_parallel_prefills: integer(raw.max_parallel_prefills),
    prefix_cache_retention_interval: integer(raw.prefix_cache_retention_interval),
    kv_cache_memory_gb: number(raw.kv_cache_memory_gb),
    kv_gate_tokens: integer(raw.kv_gate_tokens),
  };
}

function nodeForMetadata(raw) {
  if (!isObject(raw)) return null;
  // The recipe node map is the identity. `name` is the recipe name; `ssh` is
  // transport only. Older files used `name` for the SSH alias and put the
  // recipe name in `recipe_name`, so keep that as a compatibility fallback.
  const recipeName = text(raw.recipe_name, 64) ?? text(raw.name, 64);
  if (!recipeName) return null;
  return {
    name: recipeName,
    recipe_name: recipeName,
    ssh: text(raw.ssh, 64),
    role: text(raw.role, 24),
    hardware: text(raw.hardware, 64),
  };
}

export function sanitizeRingMetadata(raw) {
  if (!isObject(raw) || raw.schema !== RING_CONSOLE_SCHEMA) {
    return {available: false, error: 'Ring metadata schema is missing or unsupported.'};
  }
  const recipe = isObject(raw.recipe) ? {
    name: text(raw.recipe.name, 80),
    display_name: text(raw.recipe.display_name, 80),
    repository: text(raw.recipe.repository, 120),
    baseline: text(raw.recipe.baseline, 120),
    revision: text(raw.recipe.revision, 120),
    vllm_tree: text(raw.recipe.vllm_tree, 80),
    image_cap: text(raw.recipe.image_cap, 120),
    model: text(raw.recipe.model, 120),
    served_model: text(raw.recipe.served_model, 120),
    topology: text(raw.recipe.topology, 40),
  } : {};
  const watchdog = isObject(raw.watchdog) ? {
    launchd_label: text(raw.watchdog.launchd_label, 120),
    state_dir: text(raw.watchdog.state_dir, 160) ?? 'ring-watchdog',
    arm_file: text(raw.watchdog.arm_file, 160) ?? 'ring-watchdog.armed',
    paused_file: text(raw.watchdog.paused_file, 160),
    log_file: text(raw.watchdog.log_file, 80) ?? 'watchdog.log',
    interval_ms: integer(raw.watchdog.interval_ms) ?? 120000,
    mode_aware: raw.watchdog.mode_aware === true,
    supported_modes: stringList(raw.watchdog.supported_modes, ['recipe', 'media', 'dev', 'paused'], 4),
  } : {state_dir: 'ring-watchdog', arm_file: 'ring-watchdog.armed', log_file: 'watchdog.log', interval_ms: 120000, mode_aware: false, supported_modes: []};
  const rings = [];
  for (const item of Array.isArray(raw.rings) ? raw.rings.slice(0, 8) : []) {
    if (!isObject(item)) continue;
    const id = text(item.id, 64);
    if (!id) continue;
    const rawNodes = Array.isArray(item.nodes) ? item.nodes.slice(0, 8) : [];
    const nodes = rawNodes.map(nodeForMetadata).filter(Boolean);
    const headRaw = text(item.head, 64);
    const headRawNode = headRaw ? rawNodes.find(node => node && [text(node.name, 64), text(node.recipe_name, 64), text(node.ssh, 64)].includes(headRaw)) : null;
    const head = (headRawNode ? nodeForMetadata(headRawNode)?.name : null) ?? nodes.find(node => node.role === 'head')?.name ?? headRaw ?? null;
    const ringRecipe = isObject(item.recipe) ? {
      checkout: text(item.recipe.checkout, 120),
      profile: text(item.recipe.profile, 160),
      revision: text(item.recipe.revision, 120),
      vllm_tree: text(item.recipe.vllm_tree, 80),
      image_cap: text(item.recipe.image_cap, 120),
      image: text(item.recipe.image, 160),
      image_role: oneOf(item.recipe.image_role, ['baseline', 'candidate', 'unknown']),
      image_observed_at: timestamp(item.recipe.image_observed_at),
    } : {};
    const mode = oneOf(item.mode, ['recipe', 'media', 'dev', 'paused'], 'recipe');
    const media = isObject(item.media) ? {
      configured: true,
      engine: text(item.media.engine, 40),
      state: text(item.media.state, 40) ?? 'unknown',
      target: text(item.media.target, 80),
      note: text(item.media.note, 240),
    } : {configured: false, engine: null, state: 'not_configured', target: null, note: null};
    rings.push({
      id,
      label: text(item.label, 80) ?? id,
      shape: text(item.shape, 40) ?? 'unknown',
      head,
      nodes,
      recipe: ringRecipe,
      nominal: nominalForDisplay(item.nominal),
      mode,
      media,
      mode_note: text(item.mode_note, 240),
      context_policy: text(item.context_policy, 240),
    });
  }
  return {
    available: true,
    schema: RING_CONSOLE_SCHEMA,
    recipe,
    watchdog,
    rings,
  };
}

export function readRingMetadata(filePath) {
  try {
    return sanitizeRingMetadata(JSON.parse(fs.readFileSync(filePath, 'utf8')));
  } catch (error) {
    if (error?.code === 'ENOENT') return {available: false, error: 'Ring metadata is not configured.'};
    return {available: false, error: 'Ring metadata could not be read.'};
  }
}

function readTail(filePath, maxBytes = 262144) {
  let descriptor = null;
  try {
    descriptor = fs.openSync(filePath, 'r');
    const size = fs.fstatSync(descriptor).size;
    const start = Math.max(0, size - maxBytes);
    const buffer = Buffer.alloc(size - start);
    fs.readSync(descriptor, buffer, 0, buffer.length, start);
    return buffer.toString('utf8');
  } catch {
    return '';
  } finally {
    if (descriptor !== null) try { fs.closeSync(descriptor); } catch { /* The tail is already best effort. */ }
  }
}

function exists(filePath) {
  try { return fs.existsSync(filePath); } catch { return false; }
}

function mtime(filePath) {
  try { return fs.statSync(filePath).mtimeMs; } catch { return null; }
}

function readInteger(filePath) {
  try {
    const value = Number.parseInt(fs.readFileSync(filePath, 'utf8').trim(), 10);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

export function watchdogEventKind(message) {
  if (/answering again/.test(message)) return 'recovered';
  if (/probe failed/.test(message)) return 'probe_failed';
  if (/container is RUNNING/.test(message)) return 'tunnel_fault';
  if (/confirmed container not running/.test(message)) return 'container_down';
  if (/NOT armed/.test(message)) return 'disarmed';
  if (/REFUSING/.test(message)) return 'refused';
  if (/restart command succeeded/.test(message)) return 'restarted';
  if (/restart command failed/.test(message)) return 'restart_failed';
  if (/restarting via/.test(message)) return 'restarting';
  return 'event';
}

export function parseWatchdogLog(value) {
  const events = [];
  for (const line of String(value ?? '').split('\n')) {
    const match = line.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\s+([^:]+):\s+(.*)$/);
    if (!match) continue;
    const at = Date.parse(match[1]);
    if (!Number.isFinite(at)) continue;
    const ring = text(match[2], 64);
    const message = text(match[3], 400);
    if (!ring || !message) continue;
    events.push({at, ring, message, kind: watchdogEventKind(message)});
  }
  return events;
}

export function readWatchdogState({metadata, runtimeDir, now = Date.now()}) {
  const config = metadata?.watchdog ?? {};
  const stateDir = path.resolve(runtimeDir, config.state_dir ?? 'ring-watchdog');
  const armFile = path.resolve(runtimeDir, config.arm_file ?? 'ring-watchdog.armed');
  const pausedFile = config.paused_file ? path.resolve(runtimeDir, config.paused_file) : null;
  const intervalMs = integer(config.interval_ms) ?? 120000;
  const events = parseWatchdogLog(readTail(path.join(stateDir, config.log_file ?? 'watchdog.log')));
  const armed = exists(armFile);
  const paused = pausedFile !== null && exists(pausedFile);
  const protection = paused ? 'canary_paused' : armed ? 'armed' : exists(stateDir) ? 'disarmed' : 'unknown';
  const rings = {};
  let latestProbe = null;
  for (const ring of metadata?.rings ?? []) {
    const failuresPath = path.join(stateDir, `${ring.id}.failures`);
    const failures = readInteger(failuresPath);
    const lastProbeAt = mtime(failuresPath);
    const restartSeconds = readInteger(path.join(stateDir, `${ring.id}.last_restart`));
    const lastRestartAt = Number.isSafeInteger(restartSeconds) ? restartSeconds * 1000 : null;
    const ringEvents = events.filter(event => event.ring === ring.id);
    const lastEvent = ringEvents.at(-1) ?? null;
    const lastResult = [...ringEvents].reverse().find(event => ['restarted', 'restart_failed', 'refused', 'disarmed'].includes(event.kind)) ?? null;
    const stale = lastProbeAt === null || now - lastProbeAt > Math.max(intervalMs * 3, 300000);
    if (lastProbeAt !== null) latestProbe = Math.max(latestProbe ?? 0, lastProbeAt);
    rings[ring.id] = {
      protection,
      armed,
      paused,
      interval_ms: intervalMs,
      last_probe_at: lastProbeAt,
      failures,
      last_restart_at: lastRestartAt,
      last_event: lastEvent,
      last_result: lastResult,
      stale,
      launchd_label: config.launchd_label ?? null,
    };
  }
  return {
    protection,
    armed,
    paused,
    launchd_label: config.launchd_label ?? null,
    interval_ms: intervalMs,
    last_probe_at: latestProbe,
    stale: Object.values(rings).length > 0 && Object.values(rings).every(ring => ring.stale),
    mode_aware: config.mode_aware === true,
    supported_modes: Array.isArray(config.supported_modes) ? config.supported_modes : [],
    rings,
  };
}

function workerForDisplay(raw) {
  if (!raw) return {present: false};
  const capacity = isObject(raw.execution_capacity) ? raw.execution_capacity : {};
  const admission = isObject(raw.admission) ? raw.admission : {};
  const kv = isObject(admission.kv_gate) ? admission.kv_gate : {};
  const longChat = isObject(admission.long_chat) ? admission.long_chat : {};
  return {
    present: true,
    is_healthy: raw.is_healthy === true,
    drained: raw.drained === true,
    archived: raw.archived === true,
    quarantine: raw.quarantine && typeof raw.quarantine === 'object'
      ? {reason: text(raw.quarantine.reason, 80), at: timestamp(raw.quarantine.at)}
      : null,
    operator_paused: raw.operator_paused === true,
    load: integer(raw.load),
    queued: integer(raw.queued),
    assigned_sessions: integer(raw.assigned_sessions),
    served_model: text(raw.served_model, 120),
    context_length: integer(raw.context_length),
    max_concurrent_requests: integer(raw.max_concurrent_requests),
    last_probe: timestamp(raw.last_probe),
    probe_error: text(raw.probe_error, 80),
    execution_capacity: {
      running: number(capacity.running),
      waiting: number(capacity.waiting),
      effective_dispatch: integer(capacity.effective_dispatch),
      engine_execution: integer(capacity.engine_execution),
      source: text(capacity.source, 48),
      mismatch: capacity.mismatch === true,
    },
    admission: {
      kv_gate: {
        enabled: kv.enabled === true,
        pool_tokens: integer(kv.pool_tokens),
        output_reserve_tokens: integer(kv.output_reserve_tokens),
        peer_slots: integer(kv.peer_slots),
        output_discount: number(kv.output_discount),
      },
      kv_cache_usage: number(admission.kv_cache_usage),
      headroom_tokens: integer(admission.headroom_tokens),
      reason: text(admission.reason, 80),
      telemetry_at: timestamp(admission.telemetry_at),
      long_chat: {
        enabled: longChat.enabled === true,
        min_prompt_tokens: integer(longChat.min_prompt_tokens),
        slots: integer(longChat.slots),
        in_flight: integer(longChat.in_flight),
      },
    },
  };
}

const DISK_WARN_BYTES = 80 * 1024 ** 3;
function hardwareForDisplay(raw) {
  const empty = {hardware_state: 'unknown', temperature_c: null, gpu_temperature_c: null, acpi_temperature_c: null, cpu_temperature_c: null, thermal_gap_c: null, thermal_warning: false, thermal_note: 'No thermal-zone sample is available.', clock_mhz: null, power_watts: null, memory_used_bytes: null, memory_total_bytes: null, disk_free_bytes: null, disk_total_bytes: null, disk_scope: null, disk_warning: false, accelerator_activity_pct: null, last_sample_at: null};
  if (!raw) return empty;
  const current = isObject(raw.current) ? raw.current : {};
  const diskFree = integer(current.disk_free_bytes);
  const diskTotal = integer(current.disk_total_bytes);
  const diskWarning = diskFree !== null && diskFree < DISK_WARN_BYTES;
  const temperatures = (Array.isArray(raw.temperature_current?.temperatures) ? raw.temperature_current.temperatures : [])
    .filter(row => row && typeof row === 'object' && typeof row.sensor === 'string' && Number.isFinite(row.celsius))
    .slice(0, 8)
    .map(row => ({sensor: row.sensor, scope: row.scope, celsius: row.celsius, critical_celsius: number(row.critical_celsius)}));
  const gpu = temperatures.find(row => row.scope === 'gpu') ?? null;
  const acpi = temperatures.filter(row => row.sensor.startsWith('acpitz')).reduce((best, row) => !best || row.celsius > best.celsius ? row : best, null);
  const cpu = temperatures.filter(row => row.scope === 'cpu').reduce((best, row) => !best || row.celsius > best.celsius ? row : best, null);
  const hot = acpi ?? cpu;
  const gap = hot && gpu ? hot.celsius - gpu.celsius : null;
  const critical = hot ? (number(acpi?.critical_celsius) ?? number(cpu?.critical_celsius)) : null;
  const margin = hot && critical !== null ? critical - hot.celsius : null;
  const warning = hot !== null && margin !== null && margin <= 5;
  const note = hot === null
    ? 'No ACPI or CPU temperature is available; this is not a cool reading.'
    : critical === null
      ? `Kernel thermal zone (${hot.sensor}, ${hot.scope}); no critical trip point is exposed, so this is not treated as a warning. This is not a labelled CPU package sensor.`
      : `Kernel thermal zone (${hot.sensor}, ${hot.scope}); critical trip ${critical} °C, ${margin.toFixed(1)} °C margin. This is a generic ACPI/board zone, not a labelled CPU package sensor. The GPU is ${gpu ? `${gpu.celsius} °C` : 'unknown'}.`;
  return {
    hardware_state: text(raw.state, 40) ?? 'unknown',
    temperature_c: number(gpu?.celsius),
    gpu_temperature_c: number(gpu?.celsius),
    acpi_temperature_c: number(acpi?.celsius),
    cpu_temperature_c: number(cpu?.celsius),
    thermal_gap_c: number(gap),
    thermal_critical_c: critical,
    thermal_margin_c: number(margin),
    thermal_warning: warning,
    thermal_note: note,
    clock_mhz: number(current.clock_mhz),
    clock_scope: text(current.clock_scope, 24),
    power_watts: number(current.power_watts),
    power_scope: text(current.power_scope, 24),
    memory_used_bytes: integer(current.memory_used_bytes),
    memory_total_bytes: integer(current.memory_total_bytes),
    memory_scope: text(current.memory_scope, 24),
    disk_free_bytes: diskFree,
    disk_total_bytes: diskTotal,
    disk_scope: text(current.disk_scope, 24),
    disk_warning: diskWarning,
    accelerator_activity_pct: number(current.accelerator_activity_pct),
    accelerator_scope: text(current.accelerator_scope, 24),
    last_sample_at: timestamp(raw.last_sample_at) ?? number(current.time),
    temperature_at: timestamp(raw.temperature_at),
    thermal_throttling: typeof raw.temperature_current?.thermal_throttling === 'boolean' ? raw.temperature_current.thermal_throttling : null,
  };
}

function nodeForDisplay(node, hardware, clockCeiling = null) {
  return {
    name: node.name,
    recipe_name: node.recipe_name,
    ssh: node.ssh,
    role: node.role,
    hardware: node.hardware,
    ...hardwareForDisplay(hardware),
    ...(Number.isSafeInteger(clockCeiling) && clockCeiling > 0 ? {clock_ceiling_mhz: clockCeiling} : {}),
  };
}

function alignmentRow(key, label, live, recipe, state, note) {
  return {key, label, live, recipe, state, note};
}

function healthFor(ring, worker) {
  if (!worker.present) return {state: 'unknown', label: 'Not registered', reason: 'No gateway worker uses this ring id.'};
  if (worker.archived) return {state: 'archived', label: 'Archived', reason: 'Registered but hidden from the fleet.'};
  if (worker.drained) return {
    state: 'paused',
    label: 'Paused',
    reason: worker.operator_paused
      ? `Gateway routing is paused by the operator${worker.probe_error ? `; last probe: ${worker.probe_error}` : ''}.`
      : `Gateway routing is paused${worker.probe_error ? `; last probe: ${worker.probe_error}` : ''}.`,
  };
  if (!worker.is_healthy) return {state: 'degraded', label: 'Unavailable', reason: worker.probe_error ? `Last probe: ${worker.probe_error}` : 'Endpoint readiness is unavailable.'};
  return {state: 'healthy', label: 'Healthy', reason: 'Endpoint ready; routing is enabled.'};
}

function cacheFor(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const work = isObject(raw.work_last_hour) ? raw.work_last_hour : {};
  return {
    completed: integer(work.completed),
    tokens: integer(work.tokens),
    prompt_tokens: integer(work.prompt_tokens),
    cached_tokens: integer(work.cached_tokens),
    completion_tokens: integer(work.completion_tokens),
    cache_hit: number(work.cache_hit),
    cache_health: ['green', 'amber', 'unknown'].includes(work.cache_health) ? work.cache_health : 'unknown',
  };
}

function prefillTokens(cache) {
  if (!cache || !Number.isSafeInteger(cache.prompt_tokens) || !Number.isSafeInteger(cache.cached_tokens) || cache.cached_tokens < 0 || cache.cached_tokens > cache.prompt_tokens) return null;
  return cache.prompt_tokens - cache.cached_tokens;
}
function decodeWork(cache) {
  if (!cache) return {tokens: null, evidence: null};
  if (Number.isSafeInteger(cache.completion_tokens) && cache.completion_tokens >= 0) return {tokens: cache.completion_tokens, evidence: 'reported'};
  // Older gateway snapshots expose total and prompt tokens but not completion
  // tokens. The total is prompt + completion, so the difference is the decode
  // count for the rows that reported a total. It is labelled derived, never
  // presented as a reported measurement.
  if (Number.isSafeInteger(cache.tokens) && Number.isSafeInteger(cache.prompt_tokens) && cache.tokens >= cache.prompt_tokens) {
    return {tokens: cache.tokens - cache.prompt_tokens, evidence: 'derived'};
  }
  return {tokens: null, evidence: null};
}
function workShareFor(cache, kind) {
  const prefill = prefillTokens(cache), decode = decodeWork(cache).tokens;
  if (prefill === null || decode === null || prefill + decode <= 0) return null;
  return kind === 'prefill' ? prefill / (prefill + decode) : decode / (prefill + decode);
}
function telemetryFor(ring, worker, cache, workShare, gatewayReady, production) {
  const admission = gatewayReady && isObject(worker.admission) ? worker.admission : {};
  const longChat = isObject(admission.long_chat) ? admission.long_chat : {};
  const capacity = gatewayReady && isObject(worker.execution_capacity) ? worker.execution_capacity : {};
  return {
    window: '1h',
    serving: production,
    gateway_ready: gatewayReady,
    admission_evidence: gatewayReady ? 'live' : 'not_serving',
    evidence: gatewayReady && cache && cache.completed !== null && cache.completed > 0 ? 'measured' : 'unknown',
    completed: cache?.completed ?? null,
    tokens: cache?.tokens ?? null,
    prompt_tokens: cache?.prompt_tokens ?? null,
    cached_tokens: cache?.cached_tokens ?? null,
    completion_tokens: cache?.completion_tokens ?? null,
    prefill_tokens: prefillTokens(cache),
    decode_tokens: decodeWork(cache).tokens,
    decode_evidence: decodeWork(cache).evidence,
    prefill_share: workShareFor(cache, 'prefill'),
    decode_share: workShareFor(cache, 'decode'),
    token_work_basis: 'last_hour_completed',
    cache_hit: cache?.cache_hit ?? null,
    cache_health: cache?.cache_health ?? 'unknown',
    work_share: number(workShare),
    active: worker.load ?? null,
    queued: worker.queued ?? null,
    assigned_sessions: worker.assigned_sessions ?? null,
    engine_running: capacity.running ?? null,
    engine_waiting: capacity.waiting ?? null,
    kv_cache_usage: gatewayReady ? number(admission.kv_cache_usage) : null,
    headroom_tokens: gatewayReady ? integer(admission.headroom_tokens) : null,
    long_chat_in_flight: gatewayReady ? integer(longChat.in_flight) : null,
    long_chat_slots: gatewayReady ? integer(longChat.slots) : null,
    recipe_revision: ring.recipe.revision ?? null,
    image: ring.recipe.image ?? null,
    image_role: ring.recipe.image_role ?? null,
  };
}

const TRENDS=new Set(['up','down','steady','insufficient']);
const PREFILL_BUCKET_IDS=new Set(['lt8k','8-32k','32-64k','64-128k','128-256k','gte256k']);
function rateHistoryFor(raw){
  if(!isObject(raw))return null;
  const mean=number(raw.mean_tps),solo=number(raw.solo_tps);
  if(mean===null&&solo===null)return null;
  // Only measured values cross the display boundary. Counts explain how much
  // evidence stands behind the number; they are never filled in as zero.
  return {
    window_ms:integer(raw.window_ms),mean_tps:mean,median_tps:number(raw.median_tps),p90_tps:number(raw.p90_tps),
    solo_tps:solo,solo_samples:integer(raw.solo_samples)??0,solo_active_seconds:number(raw.solo_active_seconds)??0,
    samples:integer(raw.samples)??0,active_seconds:number(raw.active_seconds)??0,
    recent_mean_tps:number(raw.recent_mean_tps),recent_solo_tps:number(raw.recent_solo_tps),
    previous_mean_tps:number(raw.previous_mean_tps),change_pct:number(raw.change_pct),
    trend:TRENDS.has(raw.trend)?raw.trend:'insufficient',partial_history:raw.partial_history===true,status:text(raw.status,16)??'unknown',
  };
}
// Prompt-length prefill profile from the gateway's completed-request finish
// rows. It is a client-observed first-token speed, kept separate from the
// engine's own prefill histogram; the two are never mixed in one number.
function prefillProfileFor(raw){
  if(!isObject(raw))return null;
  const buckets=(Array.isArray(raw.buckets)?raw.buckets:[]).slice(0,8).map(bucket=>({
    id:text(bucket?.id,16),label:text(bucket?.label,16),n:integer(bucket?.n)??0,
    cache_known:integer(bucket?.cache_known)??0,
    computed_tps:number(bucket?.computed_tps),cache_pct:number(bucket?.cache_pct),median_ttft_ms:number(bucket?.median_ttft_ms),
  })).filter(bucket=>PREFILL_BUCKET_IDS.has(bucket.id)&&bucket.label&&bucket.n>0);
  if(!buckets.length)return null;
  return {window_ms:integer(raw.window_ms),requests:buckets.reduce((total,bucket)=>total+bucket.n,0),
    basis:'dispatch_to_first_response_byte',computed_tps:number(raw.computed_tps),cache_pct:number(raw.cache_pct),
    median_ttft_ms:number(raw.median_ttft_ms),partial_history:raw.partial_history===true,buckets};
}
// Engine session averages describe the whole engine process; live values are
// one poll interval of throughput. Neither is a windowed decode measurement, so
// both are kept beside the completed-request history instead of replacing it.
function ratesFor(raw,history) {
  const measured=isObject(raw)?{decode:number(raw.decode_tps),prefill:number(raw.prefill_tps),liveDecode:number(raw.live_decode_tps),livePrefill:number(raw.live_prefill_tps)}:{decode:null,prefill:null,liveDecode:null,livePrefill:null};
  return {
    decode_tps: measured.decode,
    prefill_tps: measured.prefill,
    decode_live_tps: measured.liveDecode,
    prefill_live_tps: measured.livePrefill,
    decode_scope: measured.decode!==null?'session average':'unknown',
    prefill_scope: measured.prefill!==null?'session average':'unknown',
    decode_history: rateHistoryFor(history?.decode),
    prefill_history: rateHistoryFor(history?.prefill),
    phase: isObject(raw)?text(raw.phase, 32):null,
    connected: isObject(raw)&&raw.connected === true,
    observed_at: isObject(raw)&&Number.isFinite(raw.at) ? new Date(raw.at).toISOString() : null,
    error: isObject(raw)?text(raw.error, 120):'No engine rate sample.',
  };
}
export function ringConsoleForDisplay({metadata, gateway, hardwareMachines, watchdog, devices, speed = null, prefill = null, clockCeiling = null, now = Date.now()}) {
  if (!metadata?.available) {
    return {available: false, read_only: true, generated_at: now, error: metadata?.error ?? 'Ring metadata is unavailable.'};
  }
  const workers = new Map((Array.isArray(gateway?.workers) ? gateway.workers : []).filter(row => row && typeof row.id === 'string').map(row => [row.id, row]));
  const hardware = new Map((Array.isArray(hardwareMachines) ? hardwareMachines : []).filter(row => row && typeof row.id === 'string').map(row => [row.id, row.hardware]));
  const deviceRates = new Map((Array.isArray(devices) ? devices : []).filter(row => row && typeof row.id === 'string').map(row => [row.id, row.endpoint_metrics]));
  const transplant = isObject(gateway?.session_transplant) ? gateway.session_transplant : null;
  const transplantRings = new Map((Array.isArray(transplant?.rings) ? transplant.rings : []).filter(row => row && typeof row.id === 'string').map(row => [row.id, row]));
  const workByRing = new Map();
  let totalWorkTokens = 0;
  for (const ring of metadata.rings) {
    const cache = cacheFor(transplantRings.get(ring.id));
    workByRing.set(ring.id, cache);
    if (Number.isSafeInteger(cache?.tokens) && cache.tokens > 0) totalWorkTokens += cache.tokens;
  }
  const displayName = metadata.recipe.display_name ?? metadata.recipe.model ?? metadata.recipe.name ?? 'Unknown model';
  const recipeIdentity = {...metadata.recipe, display_name: displayName, revision: metadata.recipe.revision ?? metadata.recipe.baseline ?? null};
  const supportedModes = watchdog?.supported_modes?.length ? watchdog.supported_modes : ['recipe'];
  const watchdogModeAware = watchdog?.mode_aware === true;
  const poolContext = integer(gateway?.context_length);
  const turns = integer(gateway?.conversation_turns);
  const queueTimeout = integer(gateway?.queue_timeout_ms);
  const rings = metadata.rings.map(ring => {
    const worker = workerForDisplay(workers.get(ring.id));
    // The gateway drain is the only paused/readiness state. There is no
    // separate recipe-work annotation to reconcile.
    const mode = worker.drained ? 'paused' : ring.mode;
    const health = healthFor(ring, worker);
    const serving = worker.present && worker.is_healthy && !worker.drained && !worker.archived;
    const production = serving;
    const ringWatchdog = watchdog?.rings?.[ring.id] ?? {protection: 'unknown', armed: false, paused: false, interval_ms: null, last_probe_at: null, failures: null, last_restart_at: null, last_event: null, last_result: null, stale: true, launchd_label: null};
    const cache = workByRing.get(ring.id);
    const workShare = cache && cache.completed !== null && cache.completed > 0 && totalWorkTokens > 0 ? cache.tokens / totalWorkTokens : null;
    const telemetry = telemetryFor(ring, worker, cache, workShare, serving, production);
    const modeCompatible = mode === 'paused' || supportedModes.includes(mode);
    const nominal = ring.nominal;
    const liveLong = worker.admission?.long_chat;
    const liveKv = worker.admission?.kv_gate;
    const alignment = [
      alignmentRow(
        'context', 'Context',
        formatTokens(poolContext), formatTokens(nominal.context_length),
        poolContext === null || nominal.context_length === null ? 'unknown' : poolContext < nominal.context_length ? 'by-design' : poolContext === nominal.context_length ? 'match' : 'review',
        poolContext === null || nominal.context_length === null ? 'Pool context or worker capability is unavailable.' : `Pool cap is ${formatTokens(poolContext)}; the worker advertises ${formatTokens(worker.context_length ?? nominal.context_length)}. ${ring.context_policy ?? 'The pool cap is retained deliberately.'}`,
      ),
      alignmentRow(
        'sequences', 'Gateway slots',
        formatTokens(worker.max_concurrent_requests), formatTokens(nominal.max_num_seqs),
        worker.max_concurrent_requests !== null && nominal.max_num_seqs !== null && worker.max_concurrent_requests === nominal.max_num_seqs ? 'match' : 'review',
        'Gateway admission capacity compared with the recipe sequence count.',
      ),
      alignmentRow(
        'long_chat', 'Long-chat admission',
        liveLong?.enabled ? `${formatTokens(liveLong.slots)} slots @ ${formatTokens(liveLong.min_prompt_tokens)}` : 'off',
        `${formatTokens(nominal.max_parallel_prefills)} prefill @ ${formatTokens(nominal.long_prefill_token_threshold)}`,
        liveLong?.enabled && liveLong.slots === nominal.max_parallel_prefills && liveLong.min_prompt_tokens === nominal.long_prefill_token_threshold ? 'match' : 'review',
        'Admission slots and engine prefill are different limits; several long prompts can serialize behind one prefill.',
      ),
      alignmentRow(
        'kv_gate', 'KV gate',
        formatTokens(liveKv?.pool_tokens), formatTokens(nominal.kv_gate_tokens),
        liveKv?.pool_tokens != null && nominal.kv_gate_tokens != null && liveKv.pool_tokens >= nominal.kv_gate_tokens * 0.9 ? 'match' : 'review',
        'The gateway gate reserves output headroom; it is not an extra execution slot.',
      ),
      alignmentRow(
        'turns', 'Conversation turns',
        formatTokens(turns), formatTokens(nominal.max_num_seqs),
        turns !== null && nominal.max_num_seqs !== null && turns > nominal.max_num_seqs ? 'review' : 'match',
        'A turn allowance above the recipe sequence count can pin request slots.',
      ),
      alignmentRow(
        'queue', 'Queue timeout',
        formatDuration(queueTimeout), '—', 'review',
        `The recipe serves ${formatTokens(nominal.max_num_seqs)} sequences. A long queue wait is a policy choice, not extra capacity.`,
      ),
      alignmentRow(
        'prefix_cache', 'Prefix retention',
        'not exposed', formatTokens(nominal.prefix_cache_retention_interval), 'unknown',
        'The engine setting is not exposed by the gateway; no live comparison is claimed.',
      ),
    ];
    const nodes = ring.nodes.map(node => nodeForDisplay(node, hardware.get(node.hardware), clockCeiling));
    const alerts = [];
    if (!worker.drained && !production) alerts.push({level: 'warn', text: `${ring.label} is not serving production traffic.`});
    if (worker.assigned_sessions !== null && worker.assigned_sessions > 0 && !production) alerts.push({level: 'warn', text: `${formatTokens(worker.assigned_sessions)} conversation-affinity assignments are recorded for ${ring.label} while it is not serving production.`});
    if (ringWatchdog.protection === 'disarmed') alerts.push({level: 'warn', text: `The watchdog is disarmed; ${ring.label} will not be restarted automatically.`});
    if (ringWatchdog.stale) alerts.push({level: 'warn', text: `The watchdog probe for ${ring.label} is stale or missing.`});
    if (!modeCompatible) alerts.push({level: 'warn', kind: 'watchdog_mode', text: `${ring.label} is in ${mode} mode, but the watchdog manages ${supportedModes.join('/') || 'no modes'}. Do not switch this ring until the watchdog is mode-aware.`});
    if (mode === 'dev') alerts.push({level: 'info', text: `${ring.label} is in dev mode; the recipe watchdog must not restart it.`});
    if (transplant?.paused) alerts.push({level: 'info', text: `Conversation transplant is paused: ${transplant.paused_reason ?? 'automatic moves stopped'}.`});
    for (const node of nodes) {
      if (!node.thermal_warning) continue;
      const hot = node.acpi_temperature_c ?? node.cpu_temperature_c;
      alerts.push({level: 'warn', kind: 'thermal', text: `${node.name}: ${hot} °C ACPI/CPU vs ${node.gpu_temperature_c ?? 'unknown'} °C GPU. ${node.thermal_note}`});
    }
    return {
      id: ring.id,
      label: ring.label,
      shape: ring.shape,
      head: ring.head,
      nodes,
      recipe: ring.recipe,
      nominal,
      mode,
      mode_note: ring.mode_note,
      media: ring.media,
      context_policy: ring.context_policy,
      worker,
      health,
      production,
      telemetry,
      rates: ratesFor(deviceRates.get(ring.id), typeof speed === 'function' ? speed(ring.id) : null),
      prefill_profile: prefillProfileFor(typeof prefill === 'function' ? prefill(ring.id) : null),
      watchdog: {
        ...ringWatchdog,
        supported_modes: supportedModes,
        mode_aware: watchdogModeAware,
        mode_compatible: modeCompatible,
        mode_note: modeCompatible ? null : `The watchdog manages ${supportedModes.join('/') || 'no modes'}; ${mode} is not covered.`,
      },
      cache,
      transplant: transplant ? {enabled: transplant.enabled === true, mode: transplant.mode ?? null, paused: transplant.paused === true, reason: transplant.paused_reason ?? null} : null,
      alignment,
      alerts,
    };
  });
  const counts = {total: rings.length, healthy: 0, production: 0, recipe: 0, media: 0, dev: 0, paused: 0, down: 0, unknown: 0, thermal: 0};
  for (const ring of rings) {
    if (ring.health.state === 'healthy') counts.healthy++;
    if (ring.production) counts.production++;
    if (ring.mode === 'recipe') counts.recipe++;
    if (ring.mode === 'media') counts.media++;
    if (ring.mode === 'dev') counts.dev++;
    if (ring.mode === 'paused') counts.paused++;
    if (['down', 'degraded'].includes(ring.health.state)) counts.down++;
    if (ring.health.state === 'unknown') counts.unknown++;
    counts.thermal += ring.nodes.filter(node => node.thermal_warning).length;
  }
  const notes = [];
  for (const ring of rings) {
    if (ring.worker.assigned_sessions !== null && ring.worker.assigned_sessions > 0 && !ring.production) notes.push({level: 'warn', text: `${ring.label} has ${formatTokens(ring.worker.assigned_sessions)} assigned sessions while not serving production.`});
    for (const alert of ring.alerts) if (['thermal', 'watchdog_mode'].includes(alert.kind)) notes.push(alert);
  }
  const candidateRings = rings.filter(ring => ring.recipe.image_role === 'candidate');
  if (candidateRings.length) notes.push({level: 'info', text: `${candidateRings.map(ring => ring.label).join(', ')} running a candidate image; telemetry is tagged by image and is not mixed with the baseline.`});
  if (watchdog?.protection === 'disarmed') notes.push({level: 'warn', text: 'The ring watchdog is disarmed; a dark ring will not be restarted automatically.'});
  else if (watchdog?.paused) notes.push({level: 'warn', text: 'The ring watchdog is paused for a canary; restart protection is not active.'});
  if (transplant?.paused) notes.push({level: 'warn', text: `Conversation transplant is paused: ${transplant.paused_reason ?? 'automatic moves stopped'}.`});
  return {
    available: true,
    read_only: true,
    generated_at: now,
    recipe: recipeIdentity,
    watchdog: watchdog ? {
      protection: watchdog.protection,
      armed: watchdog.armed,
      paused: watchdog.paused,
      launchd_label: watchdog.launchd_label,
      interval_ms: watchdog.interval_ms,
      last_probe_at: watchdog.last_probe_at,
      stale: watchdog.stale,
      mode_aware: watchdogModeAware,
      supported_modes: supportedModes,
      note: watchdogModeAware ? null : 'The current ring watchdog probes recipe endpoints only; media/dev modes need a mode-aware watchdog.',
    } : null,
    rings,
    counts,
    notes,
  };
}

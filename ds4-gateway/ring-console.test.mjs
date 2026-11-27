import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseWatchdogLog,
  readRingMetadata,
  readWatchdogState,
  ringConsoleForDisplay,
  sanitizeRingMetadata,
  watchdogEventKind,
} from './ring-console.mjs';

const ring = (id, overrides = {}) => ({
  id,
  label: id === 'ring1' ? 'Ring 1' : 'Ring 2',
  shape: 'tp3-triangle',
  head: 'Spark 6',
  nodes: [
    {name: 'Spark 4', recipe_name: 'gx10-6a4e', role: 'worker', hardware: 'spark4'},
    {name: 'Spark 5', recipe_name: 'gx10-7000', role: 'worker', hardware: 'spark5'},
    {name: 'Spark 6', recipe_name: 'gx10-4417', ssh: 'Spark6-lan', role: 'head', hardware: 'spark6'},
  ],
  recipe: {checkout: 'spark-ds41f-c10', profile: 'config/site-c10-ring1.local.json', image: 'spark-ds41f:demo'},
  nominal: {
    context_length: 1048576,
    max_num_seqs: 8,
    max_num_batched_tokens: 8192,
    long_prefill_token_threshold: 4048,
    max_parallel_prefills: 1,
    prefix_cache_retention_interval: 512,
    kv_cache_memory_gb: 5.27,
    kv_gate_tokens: 4765898,
  },
  ...overrides,
});

const metadata = sanitizeRingMetadata({
  schema: 1,
  recipe: {name: 'spark-ds41f', display_name: 'DeepSeek-V4.1-Flash', repository: 'christopherowen/spark-ds41f', baseline: 'r6x', revision: 'r6x', vllm_tree: 'tree-a', image_cap: 'off', model: 'DeepSeek-V4.1-Flash-1017', served_model: 'deepseek-v4.1-flash', topology: 'tp3-triangle'},
  watchdog: {launchd_label: 'com.example.ring-watchdog', state_dir: 'ring-watchdog', arm_file: 'ring-watchdog.armed', paused_file: 'ring-watchdog.armed.canary-paused', interval_ms: 120000, mode_aware: false, supported_modes: ['recipe']},
  rings: [
    ring('ring1'),
    ring('ring2', {shape: 'tp4-ring', head: 'Spark 1', nodes: [
      {name: 'Spark 1', recipe_name: 'spark1', ssh: 'Spark', role: 'head', hardware: 'spark1'},
      {name: 'Spark 2', recipe_name: 'spark2', role: 'worker', hardware: 'spark2'},
      {name: 'Spark 3', recipe_name: 'spark3', role: 'worker', hardware: 'spark3'},
      {name: 'Spark 4', recipe_name: 'spark4', role: 'worker', hardware: 'spark4'},
    ]}),
    {id: '', label: 'Invalid'},
  ],
});

test('ring metadata keeps 3- and 4-node shapes and bounded values', () => {
  assert.equal(metadata.available, true);
  assert.equal(metadata.rings.length, 2);
  assert.equal(metadata.rings[0].nodes.length, 3);
  assert.equal(metadata.rings[1].nodes.length, 4);
  assert.equal(metadata.rings[1].shape, 'tp4-ring');
  assert.equal(metadata.rings[1].nominal.max_num_seqs, 8);
  assert.equal(metadata.rings[1].head, 'spark1');
  assert.equal(sanitizeRingMetadata({schema: 2}).available, false);
  assert.equal(sanitizeRingMetadata({schema: 1, rings: 'not-an-array'}).rings.length, 0);
});

test('node identity is the recipe name and ssh is transport', () => {
  const md = sanitizeRingMetadata({
    schema: 1,
    rings: [{
      id: 'ring2',
      head: 'spark1',
      nodes: [
        {name: 'spark1', ssh: 'Spark', role: 'head', hardware: 'spark1'},
        {name: 'spark2', role: 'worker', hardware: 'spark2'},
      ],
    }],
  });
  assert.equal(md.rings[0].head, 'spark1');
  assert.equal(md.rings[0].nodes[0].name, 'spark1');
  assert.equal(md.rings[0].nodes[0].ssh, 'Spark');
  assert.equal(md.rings[0].nodes[1].name, 'spark2');
  assert.equal(md.rings[0].nodes[1].ssh, null);
});

test('watchdog log parsing distinguishes probe, tunnel, restart and disarm events', () => {
  const log = [
    '2026-10-30T07:35:35 ds41f-ring2: probe failed (1 consecutive)',
    '2026-10-30T07:37:35 ds41f-ring2: confirmed container not running on 192.0.2.1 (state=\'absent\')',
    '2026-10-30T07:37:35 ds41f-ring2: ring is dark and the watchdog is NOT armed; not restarting',
    '2026-10-30T07:39:35 ds41f-ring: answering again after 2 failure(s)',
    '2026-10-30T07:41:35 ds41f-ring: restart command succeeded',
    '2026-10-30T07:43:35 ds41f-ring: restart command failed (rc=1); see restart.log',
    'not a watchdog line',
  ].join('\n');
  const events = parseWatchdogLog(log);
  assert.equal(events.length, 6);
  assert.equal(events[0].kind, 'probe_failed');
  assert.equal(events[1].kind, 'container_down');
  assert.equal(events[2].kind, 'disarmed');
  assert.equal(events[3].kind, 'recovered');
  assert.equal(events[4].kind, 'restarted');
  assert.equal(events[5].kind, 'restart_failed');
  assert.equal(watchdogEventKind('API unreachable but the container is RUNNING on host'), 'tunnel_fault');
  assert.equal(watchdogEventKind('REFUSING to restart — profile drifted'), 'refused');
});

test('watchdog state reads failures, last restart, protection and staleness without touching the process', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ring-console-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const state = path.join(root, 'ring-watchdog');
  fs.mkdirSync(state, {recursive: true});
  fs.writeFileSync(path.join(state, 'watchdog.log'), [
    '2026-10-30T07:35:35 ring1: probe failed (1 consecutive)',
    '2026-10-30T07:37:35 ring2: confirmed container not running on 192.0.2.1 (state=\'absent\')',
    '2026-10-30T07:37:35 ring2: ring is dark and the watchdog is NOT armed; not restarting',
  ].join('\n'));
  fs.writeFileSync(path.join(state, 'ring1.failures'), '0\n');
  fs.writeFileSync(path.join(state, 'ring2.failures'), '10\n');
  fs.writeFileSync(path.join(state, 'ring1.last_restart'), '1792763554\n');
  fs.writeFileSync(path.join(state, 'ring2.last_restart'), '1792749739\n');
  fs.writeFileSync(path.join(root, 'ring-watchdog.armed.canary-paused'), '');
  const now = Date.now();
  const snapshot = readWatchdogState({metadata, runtimeDir: root, now});
  assert.equal(snapshot.protection, 'canary_paused');
  assert.equal(snapshot.armed, false);
  assert.equal(snapshot.paused, true);
  assert.equal(snapshot.rings.ring1.failures, 0);
  assert.equal(snapshot.rings.ring2.failures, 10);
  assert.equal(snapshot.rings.ring1.last_restart_at, 1792763554000);
  assert.equal(snapshot.rings.ring2.last_event.kind, 'disarmed');
  assert.equal(snapshot.rings.ring2.last_result.kind, 'disarmed');
  assert.equal(snapshot.rings.ring1.stale, false);
  assert.ok(snapshot.last_probe_at > 0);
  const old = new Date(now - 10 * 60 * 1000);
  fs.utimesSync(path.join(state, 'ring1.failures'), old, old);
  const stale = readWatchdogState({metadata, runtimeDir: root, now});
  assert.equal(stale.rings.ring1.stale, true);
  assert.equal(stale.rings.ring2.stale, false);
});

test('ring console keeps production, maintenance and unknown states separate and exposes recipe drift', () => {
  const gateway = {
    context_length: 524288,
    conversation_turns: 10,
    queue_timeout_ms: 604800000,
    workers: [
      {id: 'ring1', is_healthy: true, drained: false, load: 2, queued: 0, assigned_sessions: 5, context_length: 1048576, max_concurrent_requests: 8, served_model: 'deepseek-v4.1-flash', execution_capacity: {running: 2, waiting: 0}, admission: {kv_gate: {enabled: true, pool_tokens: 3885523}, kv_cache_usage: 0.1, headroom_tokens: 3000000, long_chat: {enabled: true, min_prompt_tokens: 64000, slots: 4, in_flight: 1}}},
      {id: 'ring2', is_healthy: false, drained: true, assigned_sessions: 210, context_length: 1048576, max_concurrent_requests: 8, served_model: 'deepseek-v4.1-flash'},
    ],
    session_transplant: {enabled: true, mode: 'active', paused: true, paused_reason: 'second_turn_regressed', rings: [{id: 'ring1', work_last_hour: {completed: 10, tokens: 1000, prompt_tokens: 900, cached_tokens: 800, completion_tokens: 300, cache_hit: 0.88, cache_health: 'green'}}]},
  };
  const hardware = ['spark1', 'spark2', 'spark3', 'spark4', 'spark5', 'spark6'].map(id => ({
    id,
    hardware: {state: 'connected', current: {clock_mhz: 1500}, temperature_current: {temperatures: [{sensor: 'nvidia_gpu', scope: 'gpu', celsius: 70}, {sensor: 'acpitz0', scope: 'board', celsius: id === 'spark4' ? 103 : 86, critical_celsius: 104.8}]}, last_sample_at: '2026-10-30T07:50:00Z'},
  }));
  const watchdog = {
    protection: 'canary_paused', armed: false, paused: true, launchd_label: 'com.example.ring-watchdog', interval_ms: 120000, last_probe_at: Date.now(), stale: false,
    rings: {
      ring1: {protection: 'canary_paused', armed: false, paused: true, last_probe_at: Date.now(), failures: 0, last_restart_at: null, last_event: null, last_result: null, stale: false, launchd_label: 'com.example.ring-watchdog'},
      ring2: {protection: 'canary_paused', armed: false, paused: true, last_probe_at: Date.now(), failures: 10, last_restart_at: null, last_event: null, last_result: null, stale: false, launchd_label: 'com.example.ring-watchdog'},
    },
  };
  const devices = [{id: 'ring1', endpoint_metrics: {connected: true, live_decode_tps: 133.1, decode_tps: 34.7, live_prefill_tps: null, prefill_tps: 4292.2, phase: 'decode', at: Date.now()}}];
  const console = ringConsoleForDisplay({metadata, gateway, hardwareMachines: hardware, devices, watchdog, now: Date.now()});
  assert.equal(console.available, true);
  assert.equal(console.read_only, true);
  assert.equal(console.counts.total, 2);
  assert.equal(console.counts.production, 1);
  assert.equal(console.counts.paused, 1);
  assert.equal(console.rings[0].health.state, 'healthy');
  assert.equal(console.rings[0].production, true);
  assert.equal(console.rings[0].nodes.length, 3);
  assert.equal(console.rings[0].head, 'gx10-4417');
  assert.equal(console.rings[0].nodes.find(node => node.role === 'head').name, 'gx10-4417');
  assert.equal(console.rings[0].nodes.find(node => node.role === 'head').ssh, 'Spark6-lan');
  assert.equal(console.rings[1].head, 'spark1');
  assert.equal(console.rings[1].nodes.find(node => node.role === 'head').name, 'spark1');
  assert.equal(console.rings[1].nodes.find(node => node.role === 'head').ssh, 'Spark');
  assert.equal(console.rings[0].nodes[0].temperature_c, 70);
  assert.equal(console.rings[0].nodes[0].gpu_temperature_c, 70);
  assert.equal(console.rings[0].nodes[0].acpi_temperature_c, 103);
  assert.equal(console.rings[0].nodes[1].acpi_temperature_c, 86);
  assert.equal(console.rings[0].nodes[0].thermal_warning, true);
  assert.equal(console.rings[0].nodes[0].thermal_critical_c, 104.8);
  assert.equal(Number(console.rings[0].nodes[0].thermal_margin_c.toFixed(1)), 1.8);
  assert.equal(console.rings[0].nodes[1].thermal_warning, false);
  assert.ok(console.rings[0].alerts.some(alert => alert.kind === 'thermal'));
  assert.ok(console.notes.some(note => /ACPI\/CPU/i.test(note.text)));
  assert.equal(console.recipe.display_name, 'DeepSeek-V4.1-Flash');
  assert.equal(console.recipe.vllm_tree, 'tree-a');
  assert.equal(console.recipe.image_cap, 'off');
  assert.equal(console.rings[0].mode, 'recipe');
  assert.equal(console.rings[0].telemetry.cache_hit, 0.88);
  assert.equal(console.rings[0].rates.decode_tps, 34.7);
  assert.equal(console.rings[0].rates.decode_scope, 'session average');
  assert.equal(console.rings[0].rates.decode_live_tps, 133.1);
  assert.equal(console.rings[0].rates.prefill_tps, 4292.2);
  assert.equal(console.rings[0].rates.prefill_scope, 'session average');
  assert.equal(console.rings[0].rates.connected, true);
  assert.equal(console.rings[0].telemetry.work_share, 1);
  assert.equal(console.rings[0].watchdog.mode_compatible, true);
  assert.equal(console.rings[0].cache.cache_hit, 0.88);
  assert.equal(console.rings[0].alignment.find(row => row.key === 'context').state, 'by-design');
  assert.equal(console.rings[0].alignment.find(row => row.key === 'long_chat').state, 'review');
  assert.equal(console.rings[0].alignment.find(row => row.key === 'kv_gate').state, 'review');
  assert.equal(console.rings[0].alignment.find(row => row.key === 'turns').state, 'review');
  assert.equal(console.rings[1].health.state, 'paused');
  assert.equal(console.rings[1].mode, 'paused');
  assert.equal(console.rings[1].production, false);
  assert.equal(console.rings[1].nodes.length, 4);
  assert.equal(console.rings[1].worker.assigned_sessions, 210);
  assert.ok(console.notes.some(note => /transplant is paused/i.test(note.text)));
  assert.ok(console.notes.some(note => /watchdog is paused/i.test(note.text)));
  assert.ok(console.notes.some(note => /210 assigned sessions/i.test(note.text)));
  assert.doesNotMatch(JSON.stringify(console), /NaN|undefined/);
});

test('ring modes and watchdog coverage are explicit, and media mode is not claimed as covered', () => {
  const modeMetadata = sanitizeRingMetadata({
    schema: 1,
    recipe: {name: 'spark-ds41f', display_name: 'DeepSeek-V4.1-Flash', repository: 'repo', baseline: 'r6x', revision: 'r6x', model: 'model', served_model: 'served', topology: 'tp3-triangle'},
    watchdog: {launchd_label: 'label', mode_aware: false, supported_modes: ['recipe']},
    rings: [
      ring('ring1', {mode: 'recipe', recipe: {checkout: 'c', profile: 'p', revision: 'r6x', image: 'image-a', image_role: 'candidate'}}),
      ring('ring2', {mode: 'media', media: {engine: 'video', state: 'ready', target: 'ring2'}}),
    ],
  });
  const gateway = {
    context_length: 524288,
    workers: [
      {id: 'ring1', is_healthy: true, drained: false, load: 1, queued: 0, assigned_sessions: 1, context_length: 1048576, max_concurrent_requests: 8, execution_capacity: {running: 1, waiting: 0}, admission: {kv_gate: {enabled: true, pool_tokens: 3885523}, kv_cache_usage: 0.1, headroom_tokens: 3000000, long_chat: {enabled: true, min_prompt_tokens: 64000, slots: 4, in_flight: 1}}},
      {id: 'ring2', is_healthy: true, drained: false, load: 0, queued: 0, assigned_sessions: 0, context_length: 1048576, max_concurrent_requests: 8},
    ],
    session_transplant: {rings: [{id: 'ring1', work_last_hour: {completed: 2, tokens: 1000, prompt_tokens: 900, cached_tokens: 800, completion_tokens: 300, cache_hit: 0.88, cache_health: 'green'}}]},
  };
  const watchdog = {protection: 'armed', armed: true, paused: false, launchd_label: 'label', interval_ms: 120000, last_probe_at: 1000, stale: false, mode_aware: false, supported_modes: ['recipe'], rings: {
    ring1: {protection: 'armed', armed: true, paused: false, last_probe_at: 1000, failures: 0, last_restart_at: null, last_event: null, last_result: null, stale: false, launchd_label: 'label'},
    ring2: {protection: 'armed', armed: true, paused: false, last_probe_at: 1000, failures: 0, last_restart_at: null, last_event: null, last_result: null, stale: false, launchd_label: 'label'},
  }};
  const result = ringConsoleForDisplay({metadata: modeMetadata, gateway, hardwareMachines: [], watchdog, now: 2000});
  assert.equal(result.recipe.display_name, 'DeepSeek-V4.1-Flash');
  assert.equal(result.rings[0].mode, 'recipe');
  assert.equal(result.rings[0].watchdog.mode_compatible, true);
  assert.equal(result.rings[0].telemetry.work_share, 1);
  assert.equal(result.rings[0].telemetry.prefill_tokens, 100);
  assert.equal(result.rings[0].telemetry.decode_tokens, 300);
  assert.equal(result.rings[0].telemetry.prefill_share, 0.25);
  assert.equal(result.rings[0].telemetry.decode_share, 0.75);
  assert.equal(result.rings[1].mode, 'media');
  assert.equal(result.rings[1].media.engine, 'video');
  assert.equal(result.rings[1].watchdog.mode_compatible, false);
  assert.ok(result.rings[1].alerts.some(alert => alert.kind === 'watchdog_mode'));
  assert.equal(result.counts.recipe, 1);
  assert.equal(result.counts.media, 1);
  assert.equal(result.watchdog.mode_aware, false);
  assert.deepEqual(result.watchdog.supported_modes, ['recipe']);
});

test('a drained ring is paused without a separate annotation', () => {
  const plain = sanitizeRingMetadata({
    schema: 1,
    recipe: {name: 'spark-ds41f', display_name: 'DeepSeek-V4.1-Flash'},
    watchdog: {supported_modes: ['recipe']},
    rings: [ring('ring2', {mode: 'recipe'})],
  });
  const gateway = {
    workers: [{id: 'ring2', is_healthy: false, drained: true, operator_paused: true, probe_error: 'ECONNRESET', load: 0, queued: 0, assigned_sessions: 0, context_length: 1048576, max_concurrent_requests: 8}],
  };
  const result = ringConsoleForDisplay({metadata: plain, gateway, hardwareMachines: [], watchdog: null, now: 1000});
  assert.equal(result.rings[0].health.state, 'paused');
  assert.equal(result.rings[0].health.label, 'Paused');
  assert.equal(result.rings[0].mode, 'paused');
  assert.equal(result.rings[0].maintenance, undefined);
  assert.equal(result.rings[0].watchdog.mode_compatible, true);
  assert.ok(!result.rings[0].alerts.some(alert => /recipe work|annotation/i.test(alert.text)));
  assert.ok(!result.rings[0].alerts.some(alert => alert.kind === 'watchdog_mode'));
});

test('ring console reports unknown hardware and missing metadata honestly', () => {
  const single = sanitizeRingMetadata({schema: 1, rings: [ring('ring1', {nodes: [{name: 'Spark 4', role: 'worker', hardware: 'missing'}]})]});
  const result = ringConsoleForDisplay({metadata: single, gateway: {workers: []}, hardwareMachines: [], watchdog: null, now: 1000});
  assert.equal(result.rings[0].health.state, 'unknown');
  assert.equal(result.rings[0].nodes[0].hardware_state, 'unknown');
  assert.equal(result.rings[0].nodes[0].temperature_c, null);
  assert.equal(result.rings[0].nodes[0].gpu_temperature_c, null);
  assert.equal(result.rings[0].nodes[0].acpi_temperature_c, null);
  assert.equal(result.rings[0].nodes[0].thermal_warning, false);
  assert.equal(result.rings[0].watchdog.protection, 'unknown');
  assert.equal(result.watchdog, null);
  const missing = readRingMetadata(path.join(os.tmpdir(), 'ring-console-does-not-exist.json'));
  assert.equal(missing.available, false);
  assert.match(missing.error, /not configured/i);
  const invalidPath = path.join(os.tmpdir(), `ring-console-invalid-${process.pid}.json`);
  fs.writeFileSync(invalidPath, '{"schema": 2}');
  const invalid = readRingMetadata(invalidPath);
  fs.rmSync(invalidPath, {force: true});
  assert.equal(invalid.available, false);
  assert.match(invalid.error, /schema/i);
});

test('derives decode tokens when the gateway omits completion tokens', () => {
  const gateway = {
    workers: [{id: 'ring1', is_healthy: true, drained: false, load: 1, queued: 0, assigned_sessions: 1, context_length: 1048576, max_concurrent_requests: 8}],
    session_transplant: {rings: [{id: 'ring1', work_last_hour: {completed: 2, tokens: 500, prompt_tokens: 450, cached_tokens: 400}}]},
  };
  const result = ringConsoleForDisplay({metadata, gateway, hardwareMachines: [], watchdog: null, now: 1000});
  const telemetry = result.rings[0].telemetry;
  assert.equal(telemetry.prefill_tokens, 50);
  assert.equal(telemetry.decode_tokens, 50);
  assert.equal(telemetry.decode_evidence, 'derived');
  assert.equal(telemetry.prefill_share, 0.5);
  assert.equal(telemetry.decode_share, 0.5);
});

test('ring console exposes measured decode history without a comparison verdict', () => {
  const gateway = {workers: [
    {id: 'ring1', is_healthy: true, drained: false, load: 1, queued: 0, assigned_sessions: 1, context_length: 1048576, max_concurrent_requests: 8},
    {id: 'ring2', is_healthy: true, drained: false, load: 2, queued: 0, assigned_sessions: 1, context_length: 1048576, max_concurrent_requests: 8},
  ]};
  const history = (mean, solo, soloSamples, samples) => ({decode: {window_ms: 21600000, mean_tps: mean, median_tps: mean, solo_tps: solo, solo_samples: soloSamples, samples, active_seconds: 900, trend: 'steady', status: 'ready'}});
  const value = ringConsoleForDisplay({metadata, gateway, hardwareMachines: [], watchdog: null, now: 1000, speed: id => history(id === 'ring1' ? 100 : 140, id === 'ring1' ? 62 : 55, id === 'ring1' ? 12 : 9, 30)});
  assert.equal(value.rings[0].rates.decode_history.solo_tps, 62);
  assert.equal(value.rings[0].rates.decode_history.mean_tps, 100);
  assert.equal(value.rings[1].rates.decode_history.mean_tps, 140);
  assert.equal('decode_compare' in value, false, 'the dashboard no longer renders a cross-ring verdict');

  const single = ringConsoleForDisplay({metadata, gateway, hardwareMachines: [], watchdog: null, now: 1000, speed: id => id === 'ring1' ? history(100, 60, 4, 12) : null});
  assert.equal(single.rings[0].rates.decode_history.mean_tps, 100);
  assert.equal(single.rings[1].rates.decode_history, null);
});

test('ring console carries a bounded prompt-length prefill profile and drops unknown buckets', () => {
  const gateway = {workers: [
    {id: 'ring1', is_healthy: true, drained: false, load: 1, queued: 0, assigned_sessions: 1, context_length: 1048576, max_concurrent_requests: 8},
    {id: 'ring2', is_healthy: true, drained: false, load: 1, queued: 0, assigned_sessions: 1, context_length: 1048576, max_concurrent_requests: 8},
  ]};
  const profile = {
    window_ms: 21600000, requests: 2, basis: 'dispatch_to_first_response_byte',
    computed_tps: 25000, cache_pct: 50, median_ttft_ms: 4000, partial_history: false,
    buckets: [{id: '128-256k', label: '128-256k', n: 2, cache_known: 2, computed_tps: 25000, cache_pct: 50, median_ttft_ms: 4000}],
  };
  const value = ringConsoleForDisplay({metadata, gateway, hardwareMachines: [], watchdog: null, now: 1000, prefill: id => id === 'ring1' ? profile : null});
  assert.equal(value.rings[0].prefill_profile.requests, 2);
  assert.equal(value.rings[0].prefill_profile.buckets[0].computed_tps, 25000);
  assert.equal(value.rings[0].prefill_profile.buckets[0].cache_pct, 50);
  assert.equal(value.rings[1].prefill_profile, null);

  const rejected = ringConsoleForDisplay({metadata, gateway, hardwareMachines: [], watchdog: null, now: 1000,
    prefill: () => ({window_ms: 21600000, requests: 3, buckets: [{id: 'unreviewed', label: 'unreviewed', n: 3}, {id: 'lt8k', label: '< 8k', n: 0}]})});
  assert.equal(rejected.rings[0].prefill_profile, null, 'unknown or empty buckets cannot cross the display boundary');
  assert.equal('prefill_profile' in rejected, false);
});

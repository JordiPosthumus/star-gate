import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSidecarRuntime } from '../lib/runtime.mjs';

function fakePi() {
  const entries = [];
  const messages = [];
  return {
    entries,
    messages,
    appendEntry: (customType, data) => entries.push({ customType, data }),
    sendMessage: (message, options) => messages.push({ message, options }),
    exec: async () => ({ stdout: '', stderr: '', code: 0 }),
  };
}

function fakeContext(cwd = '/repo') {
  return {
    cwd,
    hasUI: false,
    ui: { setStatus() {}, notify() {} },
    sessionManager: { getBranch: () => [] },
  };
}

function statusWith(ringOverrides = {}) {
  return {
    source: 'test',
    stale: false,
    fetched_at: Date.now(),
    rings: [{
      id: 'ds41f-ring2',
      label: 'Ring 2',
      present: true,
      healthy: true,
      drained: false,
      mode: 'recipe',
      capacity: 8,
      load: 2,
      running: 2,
      in_use: 2,
      queued: 0,
      engine_waiting: 0,
      free: 6,
      route: 'sidecar-ring2',
      served_model: 'deepseek-v4.1-flash',
      ...ringOverrides,
    }],
  };
}

function config(sandbox) {
  return {
    sandbox,
    stargate_url: 'http://127.0.0.1:30000/v1',
    api_key: 'test-key',
    model: 'deepseek-v4.1-flash',
    min_free_slots: 2,
    sustain_ms: 0,
    cooldown_ms: 0,
    max_reviews_per_hour: 10,
    helper_timeout_ms: 5_000,
    status_timeout_ms: 1_000,
    capacity_poll_ms: 60_000,
    review_debounce_ms: 0,
    max_brief_chars: 10_000,
    max_note_chars: 2_400,
    max_findings: 3,
    model_context: 1_048_576,
    model_max_tokens: 32_768,
    helper_thinking: 'low',
    allow_last_slot: true,
    ring_routes: {},
  };
}

const reviewJson = JSON.stringify({ summary: 'One issue', findings: [{ severity: 'warning', title: 'Frame mismatch', evidence: 'src/camera.js:42', why: 'world vs local', check: 'trace it' }] });

test('assist delivery sends a visible custom message without starting a turn', async t => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-runtime-'));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
  const pi = fakePi();
  const ctx = fakeContext();
  const runtime = createSidecarRuntime({
    pi,
    config: config(sandbox),
    deps: {
      fetchStatus: async () => statusWith(),
      discoverModel: async () => 'deepseek-v4.1-flash',
      readGit: async () => ({ available: true, status: ' M src/camera.js', diff: '-local\n+world', diffStat: '1 file', log: '' }),
      runHelper: async () => ({ text: reviewJson }),
    },
  });
  runtime.attach(ctx);
  runtime.setMode('eager');
  const result = await runtime.reviewNow({ manual: true });
  runtime.shutdown();
  assert.equal(result.ok, true);
  assert.equal(result.findings, 1);
  assert.equal(pi.entries.filter(entry => entry.customType === 'sidecar-note').length, 0);
  assert.equal(pi.messages.length, 1);
  assert.equal(pi.messages[0].message.customType, 'sidecar-note');
  assert.equal(pi.messages[0].options.triggerTurn, false);
  assert.match(pi.messages[0].message.content, /Frame mismatch/);
  assert.equal(pi.messages[0].message.details.pinned, true);
});

test('observe delivery stores a durable entry instead of model context', async t => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-runtime-'));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
  const pi = fakePi();
  const runtime = createSidecarRuntime({
    pi,
    config: config(sandbox),
    deps: {
      fetchStatus: async () => statusWith(),
      discoverModel: async () => 'deepseek-v4.1-flash',
      readGit: async () => ({ available: true, status: ' M src/camera.js', diff: '+world', diffStat: '1 file', log: '' }),
      runHelper: async () => ({ text: reviewJson }),
    },
  });
  runtime.attach(fakeContext());
  runtime.setDelivery('observe');
  runtime.setMode('eager');
  const result = await runtime.reviewNow({ manual: true });
  runtime.shutdown();
  assert.equal(result.ok, true);
  assert.equal(pi.messages.length, 0);
  assert.equal(pi.entries.filter(entry => entry.customType === 'sidecar-note').length, 1);
  assert.match(pi.entries.find(entry => entry.customType === 'sidecar-note').data.text, /Frame mismatch/);
});

test('auto stays asleep when the only ring has queued work or no spare slot', async t => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-runtime-'));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
  const pi = fakePi();
  const runtime = createSidecarRuntime({
    pi,
    config: config(sandbox),
    deps: {
      fetchStatus: async () => statusWith({ queued: 1, free: 7 }),
      discoverModel: async () => 'deepseek-v4.1-flash',
      readGit: async () => ({ available: false, reason: 'not git' }),
      runHelper: async () => { throw new Error('must not run'); },
    },
  });
  runtime.attach(fakeContext());
  runtime.setMode('auto');
  const result = await runtime.reviewNow({ manual: false });
  runtime.shutdown();
  assert.equal(result.ok, false);
  assert.match(result.reason, /queued/);
  assert.equal(pi.messages.length, 0);
});

test('provider response identifies the main ring and the next review prefers the other ring', async t => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-runtime-'));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
  const pi = fakePi();
  const seenInvocations = [];
  const runtime = createSidecarRuntime({
    pi,
    config: config(sandbox),
    deps: {
      fetchStatus: async () => ({
        source: 'test', stale: false, fetched_at: Date.now(), rings: [
          { ...statusWith().rings[0], id: 'r1', label: 'Ring 1', route: 'sidecar-ring1', free: 6 },
          { ...statusWith().rings[0], id: 'r2', label: 'Ring 2', route: 'sidecar-ring2', free: 5 },
        ],
      }),
      discoverModel: async () => 'deepseek-v4.1-flash',
      readGit: async () => ({ available: true, status: '', diff: '+x', diffStat: '1 file', log: '' }),
      runHelper: async invocation => { seenInvocations.push(invocation); return { text: reviewJson }; },
    },
  });
  runtime.attach(fakeContext());
  runtime.onProviderResponse({ 'x-ds4-node': 'r1' });
  runtime.setMode('eager');
  const result = await runtime.reviewNow({ manual: true });
  runtime.shutdown();
  assert.equal(result.ring, 'r2');
  assert.equal(seenInvocations[0].env.SIDECAR_ROUTE, 'sidecar-ring2');
  assert.match(seenInvocations[0].env.SIDECAR_SESSION_KEY, /^sidecar:/);
});

test('automatic reviews respect cooldown and deduplicate the same finding', async t => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-runtime-'));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
  const pi = fakePi();
  let calls = 0;
  const runtime = createSidecarRuntime({
    pi,
    config: { ...config(sandbox), cooldown_ms: 60_000 },
    deps: {
      fetchStatus: async () => statusWith(),
      discoverModel: async () => 'deepseek-v4.1-flash',
      readGit: async () => ({ available: true, status: ' M src/camera.js', diff: '+world', diffStat: '1 file', log: '' }),
      runHelper: async () => { calls++; return { text: reviewJson }; },
    },
  });
  runtime.attach(fakeContext());
  runtime.setMode('eager');
  const first = await runtime.reviewNow({ manual: false });
  assert.equal(first.ok, true);
  const second = await runtime.reviewNow({ manual: false });
  assert.equal(second.ok, false);
  assert.match(second.reason, /cooldown/);
  assert.equal(calls, 1);
  const manual = await runtime.reviewNow({ manual: true });
  runtime.shutdown();
  assert.equal(manual.ok, true);
  assert.equal(manual.findings, 0);
  assert.equal(calls, 2);
});

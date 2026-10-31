import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { parseSidecarConfig, SIDECAR_DEFAULTS } from '../lib/config.mjs';

test('SideCar config defaults to the local Door and a private home sandbox', () => {
  const { ok, errors, config } = parseSidecarConfig({}, { home: '/tmp/example-home' });
  assert.equal(ok, true);
  assert.deepEqual(errors, []);
  assert.equal(config.stargate_url, SIDECAR_DEFAULTS.stargate_url);
  assert.equal(config.status_url, SIDECAR_DEFAULTS.status_url);
  assert.equal(config.sandbox, path.join('/tmp/example-home', 'SideCar'));
  assert.equal(config.capacity_scope, 'ring');
  assert.equal(config.min_free_slots, 2);
  assert.equal(config.allow_last_slot, true);
});

test('SideCar config reads explicit capacity and route settings', () => {
  const { ok, errors, config } = parseSidecarConfig({
    SIDECAR_STARGATE_URL: 'http://127.0.0.1:30000/v1/',
    SIDECAR_STATUS_URL: 'http://127.0.0.1:30010/api/status',
    SIDECAR_API_KEY: 'local-key',
    SIDECAR_MODEL: 'deepseek-v4.1-flash',
    SIDECAR_CAPACITY_SCOPE: 'slot',
    SIDECAR_MIN_FREE_SLOTS: '3',
    SIDECAR_SUSTAIN_MS: '0',
    SIDECAR_EAGER_LAST_SLOT: '0',
    SIDECAR_RING_ROUTES: '{"ds41f-ring2":"sidecar-ring2"}',
    SIDECAR_SANDBOX: '/tmp/sidecar-test',
  }, { home: '/tmp/example-home' });
  assert.equal(ok, true);
  assert.deepEqual(errors, []);
  assert.equal(config.stargate_url, 'http://127.0.0.1:30000/v1');
  assert.equal(config.capacity_scope, 'slot');
  assert.equal(config.min_free_slots, 3);
  assert.equal(config.sustain_ms, 0);
  assert.equal(config.allow_last_slot, false);
  assert.deepEqual(config.ring_routes, { 'ds41f-ring2': 'sidecar-ring2' });
  assert.equal(config.sandbox, '/tmp/sidecar-test');
});

test('SideCar config reports malformed values instead of silently clamping', () => {
  const { ok, errors, config } = parseSidecarConfig({
    SIDECAR_MIN_FREE_SLOTS: '0',
    SIDECAR_EAGER_LAST_SLOT: 'maybe',
    SIDECAR_CAPACITY_SCOPE: 'whole-ring',
    SIDECAR_RING_ROUTES: '[]',
    SIDECAR_STARGATE_URL: 'file:///tmp/model',
  }, { home: '/tmp/example-home' });
  assert.equal(ok, false);
  assert.equal(config.capacity_scope, 'ring');
  assert.equal(config.min_free_slots, 2);
  assert.equal(config.allow_last_slot, true);
  assert.deepEqual(config.ring_routes, {});
  assert.match(errors.join('\n'), /SIDECAR_MIN_FREE_SLOTS/);
  assert.match(errors.join('\n'), /SIDECAR_EAGER_LAST_SLOT/);
  assert.match(errors.join('\n'), /SIDECAR_CAPACITY_SCOPE/);
  assert.match(errors.join('\n'), /SIDECAR_RING_ROUTES/);
  assert.match(errors.join('\n'), /SIDECAR_STARGATE_URL/);
});

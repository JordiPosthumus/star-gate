import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateRing, normalizeStatus, selectRing } from '../lib/capacity.mjs';

const ring = (overrides = {}) => ({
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
  ...overrides,
});

test('capacity normalization uses the tightest gateway/engine limit and never invents free slots', () => {
  const status = normalizeStatus({
    ring_console: { rings: [{ id: 'r1', label: 'Ring 1', healthy: true, mode: 'recipe', worker: {
      is_healthy: true, load: 3, queued: 0, max_concurrent_requests: 8,
      execution_capacity: { running: 5, waiting: 0, engine_execution: 6, effective_dispatch: 8 },
    } }] },
    gateway: { model_routes: { 'sidecar-ring1': ['r1'] } },
  }, { fetchedAt: 1000, now: 1000 });
  assert.equal(status.rings[0].capacity, 6);
  assert.equal(status.rings[0].in_use, 5);
  assert.equal(status.rings[0].free, 1);
  assert.equal(status.rings[0].route, 'sidecar-ring1');
  assert.equal(status.stale, false);
  const unknown = normalizeStatus({ ring_console: { rings: [{ id: 'r2', healthy: true, mode: 'recipe', worker: { is_healthy: true, queued: 0 } }] } }, { fetchedAt: 1000, now: 1000 });
  assert.equal(unknown.rings[0].free, null);
});

test('whenfree in slot mode needs the comfort threshold, zero queue and no engine wait', () => {
  assert.equal(evaluateRing(ring(), { mode: 'whenfree', scope: 'slot', minFreeSlots: 2 }).eligible, true);
  assert.equal(evaluateRing(ring({ free: 1 }), { mode: 'whenfree', scope: 'slot', minFreeSlots: 2 }).eligible, false);
  assert.equal(evaluateRing(ring({ drained: true }), { mode: 'whenfree', scope: 'slot', minFreeSlots: 2 }).eligible, false);
  assert.equal(evaluateRing(ring({ mode: 'media' }), { mode: 'whenfree', scope: 'slot', minFreeSlots: 2 }).eligible, false);
  assert.equal(evaluateRing(ring({ queued: 1 }), { mode: 'whenfree', scope: 'slot', minFreeSlots: 2 }).eligible, false);
  assert.equal(evaluateRing(ring({ engine_waiting: 1 }), { mode: 'whenfree', scope: 'slot', minFreeSlots: 2 }).eligible, false);
  assert.equal(evaluateRing(ring({ free: null }), { mode: 'whenfree', scope: 'slot', minFreeSlots: 2 }).eligible, false);
});

test('on is normal traffic: it accepts an active or queued ring but still refuses paused or media', () => {
  assert.equal(evaluateRing(ring({ free: 1 }), { mode: 'on' }).eligible, true);
  assert.equal(evaluateRing(ring({ free: 0, queued: 3, in_use: 8 }), { mode: 'on' }).eligible, true);
  assert.equal(evaluateRing(ring({ drained: true }), { mode: 'on' }).eligible, false);
  assert.equal(evaluateRing(ring({ mode: 'media' }), { mode: 'on' }).eligible, false);
  assert.equal(evaluateRing(ring({ healthy: false }), { mode: 'on' }).eligible, false);
});

test('whenfree ring scope requires a completely idle recipe ring, not merely a free slot', () => {
  assert.equal(evaluateRing(ring({ in_use: 0, free: 8 }), { mode: 'whenfree', scope: 'ring' }).eligible, true);
  const active = evaluateRing(ring({ in_use: 1, free: 7 }), { mode: 'whenfree', scope: 'ring' });
  assert.equal(active.eligible, false);
  assert.match(active.reasons.join(' '), /active request/);
  assert.equal(evaluateRing(ring({ in_use: null, free: 7 }), { mode: 'whenfree', scope: 'ring' }).eligible, false);
  assert.equal(evaluateRing(ring({ in_use: 0, free: 8, queued: 1 }), { mode: 'whenfree', scope: 'ring' }).eligible, false);
});

test('whenfree prefers another ring and waits for the sustain window; on does not wait', () => {
  const rings = [ring({ id: 'r1', label: 'Ring 1', free: 7 }), ring({ id: 'r2', label: 'Ring 2', free: 5 })];
  const now = 100_000;
  const whenfree = selectRing(rings, {
    mode: 'whenfree', scope: 'slot', lastRing: 'r1', minFreeSlots: 2, spareSince: new Map([['r1', 0], ['r2', 0]]), now, sustainMs: 60_000,
  });
  assert.equal(whenfree.ring.id, 'r2');
  const notYet = selectRing(rings, {
    mode: 'whenfree', scope: 'slot', lastRing: 'r1', minFreeSlots: 2, spareSince: new Map([['r1', 0], ['r2', 90_000]]), now, sustainMs: 60_000,
  });
  assert.equal(notYet.ring.id, 'r1');
  const on = selectRing(rings, { mode: 'on', lastRing: 'r1', now });
  assert.equal(on.ring.id, 'r2');
  assert.match(on.reason, /may queue/);
});

test('selection reports why whenfree stayed asleep', () => {
  const result = selectRing([ring({ id: 'r1', drained: true, free: 0 })], { mode: 'whenfree', scope: 'slot', lastRing: 'r1', minFreeSlots: 2, now: 1 });
  assert.equal(result.ring, null);
  assert.match(result.reason, /drained|free/);
});

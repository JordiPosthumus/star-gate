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

test('auto needs the comfort threshold, a recipe ring, zero queue and no engine wait', () => {
  assert.equal(evaluateRing(ring(), { mode: 'auto', scope: 'slot', minFreeSlots: 2 }).eligible, true);
  assert.equal(evaluateRing(ring({ free: 1 }), { mode: 'auto', scope: 'slot', minFreeSlots: 2 }).eligible, false);
  assert.equal(evaluateRing(ring({ drained: true }), { mode: 'auto', scope: 'slot', minFreeSlots: 2 }).eligible, false);
  assert.equal(evaluateRing(ring({ mode: 'media' }), { mode: 'auto', scope: 'slot', minFreeSlots: 2 }).eligible, false);
  assert.equal(evaluateRing(ring({ queued: 1 }), { mode: 'auto', scope: 'slot', minFreeSlots: 2 }).eligible, false);
  assert.equal(evaluateRing(ring({ engine_waiting: 1 }), { mode: 'auto', scope: 'slot', minFreeSlots: 2 }).eligible, false);
  assert.equal(evaluateRing(ring({ free: null }), { mode: 'auto', scope: 'slot', minFreeSlots: 2 }).eligible, false);
});

test('eager may take the last free slot but still refuses a queue or a paused ring', () => {
  assert.equal(evaluateRing(ring({ free: 1 }), { mode: 'eager', scope: 'slot', minFreeSlots: 2, allowLastSlot: true }).eligible, true);
  assert.equal(evaluateRing(ring({ free: 1 }), { mode: 'eager', scope: 'slot', minFreeSlots: 2, allowLastSlot: false }).eligible, false);
  assert.equal(evaluateRing(ring({ free: 1, queued: 1 }), { mode: 'eager', scope: 'slot', minFreeSlots: 2, allowLastSlot: true }).eligible, false);
  assert.equal(evaluateRing(ring({ free: 1, drained: true }), { mode: 'eager', scope: 'slot', minFreeSlots: 2, allowLastSlot: true }).eligible, false);
});

test('ring scope requires a completely idle recipe ring, not merely a free slot', () => {
  assert.equal(evaluateRing(ring({ in_use: 0, free: 8 }), { mode: 'auto', scope: 'ring' }).eligible, true);
  const active = evaluateRing(ring({ in_use: 1, free: 7 }), { mode: 'auto', scope: 'ring' });
  assert.equal(active.eligible, false);
  assert.match(active.reasons.join(' '), /active request/);
  assert.equal(evaluateRing(ring({ in_use: null, free: 7 }), { mode: 'auto', scope: 'ring' }).eligible, false);
  assert.equal(evaluateRing(ring({ in_use: 0, free: 8, queued: 1 }), { mode: 'auto', scope: 'ring' }).eligible, false);
});

test('selection prefers another ring and auto waits for the sustain window', () => {
  const rings = [ring({ id: 'r1', label: 'Ring 1', free: 7 }), ring({ id: 'r2', label: 'Ring 2', free: 5 })];
  const now = 100_000;
  const auto = selectRing(rings, {
    mode: 'auto', scope: 'slot', lastRing: 'r1', minFreeSlots: 2, spareSince: new Map([['r1', 0], ['r2', 0]]), now, sustainMs: 60_000,
  });
  assert.equal(auto.ring.id, 'r2');
  const notYet = selectRing(rings, {
    mode: 'auto', scope: 'slot', lastRing: 'r1', minFreeSlots: 2, spareSince: new Map([['r1', 0], ['r2', 90_000]]), now, sustainMs: 60_000,
  });
  assert.equal(notYet.ring.id, 'r1');
  const eager = selectRing(rings, { mode: 'eager', scope: 'slot', lastRing: 'r1', minFreeSlots: 2, allowLastSlot: true, now });
  assert.equal(eager.ring.id, 'r2');
  assert.match(eager.reason, /Ring 2/);
});

test('selection reports why it stayed asleep', () => {
  const result = selectRing([ring({ id: 'r1', drained: true, free: 0 })], { mode: 'auto', scope: 'slot', lastRing: 'r1', minFreeSlots: 2, now: 1 });
  assert.equal(result.ring, null);
  assert.match(result.reason, /drained|free/);
});

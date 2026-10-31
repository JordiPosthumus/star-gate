import test from 'node:test';
import assert from 'node:assert/strict';
import {SlotHistory} from './slot-history.mjs';

const worker = (id, rows) => ({id, slot_activity: rows});
const row = (slot, state, phase = null) => ({slot, state, phase});

test('slot history records transitions, not every poll', () => {
  let now = 1000000;
  const history = new SlotHistory({now: () => now});
  history.observe([worker('ring-a', [row(0, 'active', 'prefill'), row(1, 'idle')])], now);
  history.observe([worker('ring-a', [row(0, 'active', 'prefill'), row(1, 'idle')])], now + 2000);
  history.observe([worker('ring-a', [row(0, 'active', 'decode'), row(1, 'reserved')])], now + 4000);
  const value = history.snapshot(now + 6000);
  const ring = value.workers.find(entry => entry.id === 'ring-a');
  assert.equal(ring.slots.length, 2);
  assert.deepEqual(ring.slots[0].samples.map(sample => sample.phase), ['prefill', 'decode']);
  assert.deepEqual(ring.slots[1].samples.map(sample => sample.state), ['idle', 'reserved']);
  assert.equal(ring.stale, false);
  assert.equal(value.window_ms, 900000);
});

test('slot history prunes samples outside the fifteen-minute window', () => {
  let now = 1000000;
  const history = new SlotHistory({now: () => now});
  history.observe([worker('ring-a', [row(0, 'idle')])], now);
  now += 16 * 60 * 1000;
  history.observe([worker('ring-a', [row(0, 'active', 'decode')])], now);
  const ring = history.snapshot(now).workers.find(entry => entry.id === 'ring-a');
  assert.deepEqual(ring.slots[0].samples.map(sample => sample.state), ['idle', 'active']);
  assert.ok(ring.slots[0].samples[0].at < now - 15 * 60 * 1000, 'one pre-window transition is retained for the left edge');
});

test('slot history marks a missing recent sample stale without inventing a phase', () => {
  let now = 1000000;
  const history = new SlotHistory({now: () => now});
  history.observe([worker('ring-a', [row(0, 'active', 'prefill')])], now);
  now += 16000;
  const ring = history.snapshot(now).workers.find(entry => entry.id === 'ring-a');
  assert.equal(ring.stale, true);
  assert.deepEqual(ring.slots[0].samples, [{at: 1000000, state: 'active', phase: 'prefill'}]);
});

test('slot history ignores malformed workers and bounds slot indexes', () => {
  const history = new SlotHistory({now: () => 1000});
  history.observe([null, {}, {id: 'ring-a', slot_activity: [{slot: -1, state: 'idle'}, {slot: 64, state: 'idle'}, {slot: 0, state: 'idle'}]}], 1000);
  const ring = history.snapshot(1000).workers[0];
  assert.deepEqual(ring.slots.map(slot => slot.slot), [0]);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {slotActivity, slotPhase} from './slot-activity.mjs';

test('slot phase is prefill until the first semantic token, then decode', () => {
  assert.equal(slotPhase({dispatched: 123, requestStream: true, observer: {firstSemanticAt: null}}), 'prefill');
  assert.equal(slotPhase({dispatched: 123, requestStream: true, observer: {firstSemanticAt: 12}}), 'decode');
  assert.equal(slotPhase({dispatched: 123, requestStream: false, observer: {firstSemanticAt: null}}), 'unknown');
  assert.equal(slotPhase({dispatched: 123, requestStream: null, observer: {firstSemanticAt: 12}}), 'unknown');
  assert.equal(slotPhase({dispatched: 123, requestStream: true}), 'unknown');
  assert.equal(slotPhase({dispatched: 0, requestStream: true, observer: {firstSemanticAt: 12}}), 'unknown');
});

test('slot activity exposes only index, state and phase', () => {
  const rows = slotActivity([
    {active: {dispatched: true, requestStream: true, observer: {firstSemanticAt: 1}}},
    {active: null, turnAllocation: {key: 'private-session'}},
    {active: null},
    {active: {dispatched: 123, requestStream: true, observer: {firstSemanticAt: null}}},
  ], 4);
  assert.deepEqual(rows, [
    {slot: 0, state: 'active', phase: 'decode'},
    {slot: 1, state: 'reserved', phase: null},
    {slot: 2, state: 'idle', phase: null},
    {slot: 3, state: 'active', phase: 'prefill'},
  ]);
  assert.doesNotMatch(JSON.stringify(rows), /private-session|request_id|prompt/);
});

test('slot activity is bounded by the worker capacity', () => {
  const rows = slotActivity([{active: null}, {active: null}, {active: null}], 2);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(row => row.slot), [0, 1]);
});

test('slots the gateway has not materialized yet are reported idle', () => {
  const rows = slotActivity([{active: null}], 4);
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map(row => row.state), ['idle', 'idle', 'idle', 'idle']);
});

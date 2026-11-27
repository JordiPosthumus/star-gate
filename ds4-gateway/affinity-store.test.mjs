import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {AffinityStore, pruneExpiredSessions} from './affinity-store.mjs';

const keyOf = n => n.toString(16).padStart(64, '0');

test('pruneExpiredSessions removes untouched entries older than ttlMs and keeps recent ones', () => {
  const now = Date.parse('2026-11-27T12:00:00Z');
  const sessions = {
    [keyOf(1)]: {node: 'ring1', assigned_at: '2026-11-01T00:00:00Z'},
    [keyOf(2)]: {node: 'ring2', assigned_at: '2026-11-26T00:00:00Z', move_count: 1},
    [keyOf(3)]: {node: 'ring1'}, // missing timestamp stays safe
  };
  const {sessions: kept, pruned} = pruneExpiredSessions(sessions, {now, ttlMs: 14 * 86400 * 1000});
  assert.equal(pruned, 1);
  assert.equal(kept[keyOf(1)], undefined);
  assert.equal(kept[keyOf(2)].node, 'ring2');
  assert.equal(kept[keyOf(2)].move_count, 1);
  assert.equal(kept[keyOf(3)].node, 'ring1');
});

test('AffinityStore compacts expired sessions on startup without losing recent entries', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsg-aff-prune-'));
  const file = path.join(dir, 'affinity.json');
  const now = Date.parse('2026-11-27T12:00:00Z');
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    sessions: {
      [keyOf(10)]: {node: 'ring1', assigned_at: '2026-09-10T00:00:00Z'},
      [keyOf(11)]: {node: 'ring2', assigned_at: '2026-11-26T10:00:00Z'},
    },
  }));
  const store = new AffinityStore(file, {now: () => now, sessionTtlMs: 14 * 86400 * 1000});
  try {
    assert.equal(store.prunedCount, 1);
    assert.equal(store.get(keyOf(10)), undefined);
    assert.equal(store.get(keyOf(11)).node, 'ring2');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(Object.keys(saved.sessions), [keyOf(11)]);
  } finally {
    store.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

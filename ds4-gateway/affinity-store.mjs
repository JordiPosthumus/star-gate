// Durable metadata store for conversation affinity and operator worker state.
// No prompts, model outputs, or KV data live here.
// Atomic replace + fsync; an unreadable/corrupt store fails startup, never resets.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {queueTimeout} from './deadline.mjs';
import {validateGenieCapabilities} from './fleet-feature-config.mjs';

const validContext = value => Number.isSafeInteger(value) && value > 0;

export const validOperatorAction = action => action && typeof action === 'object' && /^[a-f0-9-]{36}$/.test(action.id) && ['pause', 'resume'].includes(action.action) && Array.isArray(action.workers) && action.workers.length > 0 && action.workers.length <= 128 && action.workers.every(id => typeof id === 'string' && /^[a-zA-Z0-9][\w-]{0,63}$/.test(id)) && typeof action.control_channel === 'string' && /^[a-z][a-z0-9_]{0,31}$/.test(action.control_channel) && typeof action.time === 'string' && Number.isFinite(Date.parse(action.time));

export const DEFAULT_SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const PRUNE_SESSION_THRESHOLD = 500;

// PID alone is not an identity: after reboot it may belong to an unrelated process.
const processStartedAt = pid => {
  const value = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
    encoding: 'utf8', timeout: 3000, env: {...process.env, LC_ALL: 'C', TZ: 'UTC'},
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  if (!value) throw new Error(`Cannot establish state-lock owner identity for PID ${pid}`);
  return value;
};
let ownProcessStartedAt;

export function pruneExpiredSessions(sessions, {now = Date.now(), ttlMs = DEFAULT_SESSION_TTL_MS} = {}) {
  if (!sessions || typeof sessions !== 'object' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    return {sessions: sessions ?? {}, pruned: 0};
  }
  const cutoff = now - ttlMs;
  let pruned = 0;
  const kept = {};
  for (const [key, item] of Object.entries(sessions)) {
    const ts = Date.parse(item?.assigned_at ?? '');
    if (Number.isFinite(ts) && ts < cutoff) {
      pruned++;
      continue;
    }
    kept[key] = item;
  }
  return {sessions: kept, pruned};
}

export class AffinityStore {
  constructor(filename, {sessionTtlMs = DEFAULT_SESSION_TTL_MS, now = () => Date.now()} = {}) {
    this.filename = filename;
    this.sessionTtlMs = sessionTtlMs;
    this.now = now;
    this.prunedCount = 0;
    fs.mkdirSync(path.dirname(filename), {recursive: true, mode: 0o700});
    this.lock = `${filename}.lock`;
    const startedAt = ownProcessStartedAt ??= processStartedAt(process.pid);
    const acquire = () => fs.openSync(this.lock, 'wx', 0o600);
    let fd;
    try { fd = acquire(); } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const old = JSON.parse(fs.readFileSync(this.lock, 'utf8'));
      if (!Number.isInteger(old.pid) || old.pid <= 1) throw new Error('Invalid state lock; inspect manually');
      if (old.process_started_at !== undefined && (typeof old.process_started_at !== 'string' || !old.process_started_at.trim())) throw new Error('Invalid state lock identity; inspect manually');
      let alive = true;
      try { process.kill(old.pid, 0); }
      catch (probe) { if (probe.code !== 'ESRCH') throw probe; alive = false; }
      // Legacy live-PID locks and unreadable identities remain protected.
      if (alive && (!old.process_started_at || old.process_started_at === processStartedAt(old.pid))) throw new Error(`State already locked by PID ${old.pid}`);
      fs.unlinkSync(this.lock);
      fd = acquire();
    }
    fs.writeFileSync(fd, JSON.stringify({pid: process.pid, process_started_at: startedAt}));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    try {
      let data = {version: 1, sessions: {}};
      if (fs.existsSync(filename)) data = JSON.parse(fs.readFileSync(filename, 'utf8'));
      if (data.version !== 1 || !data.sessions || Array.isArray(data.sessions)) throw new Error('Invalid affinity store');
      if (data.pool_context_length !== undefined && !validContext(data.pool_context_length)) throw new Error('Invalid saved pool context limit');
      if (data.conversation_turns !== undefined && (!Number.isSafeInteger(data.conversation_turns) || data.conversation_turns < 1)) throw new Error('Invalid saved conversation turn allowance');
      if (data.queue_timeout_ms !== undefined) { if (typeof data.queue_timeout_ms !== 'number') throw new Error('Invalid saved queue allowance'); queueTimeout(data.queue_timeout_ms); }
      if (data.direct_reserve_enabled !== undefined && typeof data.direct_reserve_enabled !== 'boolean') throw new Error('Invalid saved direct-reserve toggle');
      if (data.quarantined !== undefined && (!data.quarantined || typeof data.quarantined !== 'object' || Array.isArray(data.quarantined))) throw new Error('Invalid saved quarantine state');
      if (data.archived !== undefined && (!data.archived || typeof data.archived !== 'object' || Array.isArray(data.archived) || Object.values(data.archived).some(v => typeof v !== 'boolean'))) throw new Error('Invalid saved archived state');
      if (data.protections !== undefined && (!data.protections || typeof data.protections !== 'object' || Array.isArray(data.protections) || Object.keys(data.protections).some(k => k !== 'vision_jpeg') || (data.protections.vision_jpeg !== undefined && typeof data.protections.vision_jpeg !== 'boolean'))) throw new Error('Invalid saved protection state');
      if (data.operator_actions !== undefined && (!Array.isArray(data.operator_actions) || data.operator_actions.length > 256 || data.operator_actions.some(action => !validOperatorAction(action)))) throw new Error('Invalid saved operator action history');
      if (data.operator_action_heads !== undefined && (!data.operator_action_heads || typeof data.operator_action_heads !== 'object' || Array.isArray(data.operator_action_heads) || Object.entries(data.operator_action_heads).some(([id, action]) => !validOperatorAction(action) || !action.workers.includes(id)))) throw new Error('Invalid saved current operator actions');
      for (const entry of Object.values(data.quarantined ?? {})) if (!entry || !['fatal_accelerator_error', 'accelerator_checkpoint_failure', 'repeated_inference_failures'].includes(entry.reason) || typeof entry.request_id !== 'string' || !Number.isFinite(Date.parse(entry.at))) throw new Error('Invalid saved quarantine entry');
      for (const [key, item] of Object.entries(data.sessions)) {
        if (!/^[a-f0-9]{64}$/.test(key) || typeof item.node !== 'string') throw new Error('Invalid affinity entry');
        if (item.move_count !== undefined && (!Number.isSafeInteger(item.move_count) || item.move_count < 1)) throw new Error('Invalid affinity move count');
        if (item.moved_at !== undefined && (typeof item.moved_at !== 'string' || !Number.isFinite(Date.parse(item.moved_at)))) throw new Error('Invalid affinity move time');
        if (item.moved_from !== undefined && typeof item.moved_from !== 'string') throw new Error('Invalid affinity move source');
      }
      data.genie_capabilities = validateGenieCapabilities(data.genie_capabilities);
      // Compact expired sessions (>14 days untouched) on startup so affinity.json
      // stays small and fast to fsync instead of growing unboundedly for months.
      const {sessions, pruned} = pruneExpiredSessions(data.sessions, {now: this.now(), ttlMs: this.sessionTtlMs});
      this.data = pruned > 0 ? {...data, sessions} : data;
      this.prunedCount = pruned;
      if (pruned > 0 && fs.existsSync(filename)) this.save(this.data);
    } catch (e) { this.close(); throw e; }
  }

  get(key) { return this.data.sessions[key]; }

  count(node) { return Object.values(this.data.sessions).filter(s => s.node === node).length; }

  set(key, node) {
    const previous = this.data.sessions[key];
    let sessions = {...this.data.sessions, [key]: {...(previous ?? {}), node, assigned_at: new Date(this.now()).toISOString()}};
    if (Object.keys(sessions).length > PRUNE_SESSION_THRESHOLD) {
      const compacted = pruneExpiredSessions(sessions, {now: this.now(), ttlMs: this.sessionTtlMs});
      sessions = compacted.sessions;
      this.prunedCount += compacted.pruned;
    }
    this.save({...this.data, sessions});
  }

  // Change only the durable home of an existing conversation. This is the one
  // mutation used by a conversation transplant: no request is moved, replayed,
  // cancelled or delayed. The atomic save either records the new home or leaves
  // the old one intact. move_count is the one-way guard the policy reads.
  transplant(key, node, {moved_at, moved_from, move_count} = {}) {
    if (!/^[a-f0-9]{64}$/.test(key) || typeof node !== 'string' || !node) throw new Error('Invalid transplant target');
    if (!Number.isSafeInteger(move_count) || move_count < 1) throw new Error('Invalid transplant move count');
    if (typeof moved_at !== 'string' || !Number.isFinite(Date.parse(moved_at))) throw new Error('Invalid transplant time');
    if (typeof moved_from !== 'string' || !moved_from) throw new Error('Invalid transplant source');
    const previous = this.data.sessions[key] ?? {};
    this.save({...this.data, sessions: {...this.data.sessions, [key]: {...previous, node, assigned_at: new Date(this.now()).toISOString(), moved_at, moved_from, move_count}}});
  }

  setDrained(ids, drained) {
    const next = {...this.data, drained: {...this.data.drained}};
    for (const id of ids) next.drained[id] = drained;
    this.save(next);
  }

  // Archive is presentation-only: it keeps the registration (so sessions, scripts
  // and history survive) and hides the worker from the main Fleet view. It never
  // replaces draining — a worker must already be routing-paused to be archived.
  setArchived(ids, archived) {
    const next = {...this.data, archived: {...this.data.archived}};
    for (const id of ids) { if (archived) next.archived[id] = true; else delete next.archived[id]; }
    this.save(next);
  }

  setWorkers(workers, drained = this.data.drained ?? {}) {
    this.save({...this.data, workers, drained});
  }

  save(next) {
    const tmp = `${this.filename}.${randomUUID()}.tmp`;
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(next)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, this.filename);
    const dir = fs.openSync(path.dirname(this.filename), 'r');
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    this.data = next;
  }

  close() { if (this.lock) { fs.unlinkSync(this.lock); this.lock = null; } }
}

import {SLOT_PHASES, SLOT_STATES} from './slot-activity.mjs';

const WINDOW_MS = 15 * 60 * 1000;
const STALE_MS = 15000;
const MAX_SAMPLES = 1024;

const finite = (value, fallback) => Number.isFinite(value) ? value : fallback;

/**
 * In-memory 15-minute transition history for gateway admission slots. It keeps
 * one sample per state/phase change, not one per poll, and never persists
 * prompts, request IDs or session keys. The history starts when the dashboard
 * starts; it does not backfill from request logs.
 */
export class SlotHistory {
  constructor({windowMs = WINDOW_MS, now = () => Date.now()} = {}) {
    this.windowMs = Math.max(60000, Math.min(60 * 60 * 1000, finite(windowMs, WINDOW_MS)));
    this.now = now;
    this.workers = new Map();
  }

  observe(workers, at = this.now()) {
    const time = finite(at, this.now());
    for (const worker of Array.isArray(workers) ? workers : []) {
      if (!worker || typeof worker.id !== 'string' || !Array.isArray(worker.slot_activity)) continue;
      let state = this.workers.get(worker.id);
      if (!state) {
        state = {slots: new Map(), lastAt: null};
        this.workers.set(worker.id, state);
      }
      for (const row of worker.slot_activity.slice(0, 64)) {
        if (!row || !Number.isSafeInteger(row.slot) || row.slot < 0 || row.slot >= 64) continue;
        const phase = SLOT_PHASES.includes(row.phase) ? row.phase : null;
        const slotState = SLOT_STATES.includes(row.state) ? row.state : 'unknown';
        const samples = state.slots.get(row.slot) ?? [];
        const last = samples.at(-1);
        if (!last || last.state !== slotState || last.phase !== phase) samples.push({at: time, state: slotState, phase});
        if (samples.length > MAX_SAMPLES) samples.splice(0, samples.length - MAX_SAMPLES);
        state.slots.set(row.slot, samples);
      }
      state.lastAt = time;
    }
    this.prune(time);
  }

  prune(at) {
    for (const [id, state] of this.workers) {
      for (const [slot, samples] of state.slots) {
        const cutoff = at - this.windowMs;
        // Keep one transition before the window so the band can render the
        // state that was already in force at the left edge.
        let first = samples.findIndex(sample => sample.at >= cutoff);
        if (first === -1) first = samples.length - 1;
        else if (first > 0) first--;
        const kept = samples.slice(first);
        if (kept.length) state.slots.set(slot, kept);
        else state.slots.delete(slot);
      }
      if (!state.slots.size && state.lastAt !== null && at - state.lastAt > this.windowMs) this.workers.delete(id);
    }
  }

  snapshot(at = this.now()) {
    const time = finite(at, this.now());
    this.prune(time);
    return {
      schema: 1,
      window_ms: this.windowMs,
      generated_at: time,
      workers: [...this.workers.entries()].map(([id, state]) => ({
        id,
        last_sample_at: state.lastAt,
        stale: state.lastAt === null || time - state.lastAt > STALE_MS,
        slots: [...state.slots.entries()].sort((a, b) => a[0] - b[0]).map(([slot, samples]) => ({
          slot,
          status: samples.length ? 'ready' : 'empty',
          samples: samples.map(sample => ({at: sample.at, state: sample.state, phase: sample.phase})),
        })),
      })),
    };
  }
}

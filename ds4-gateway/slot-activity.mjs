// Read-only gateway slot evidence. A slot is one admission slot, not a
// conversation: the same conversation can use different slots on different
// turns. Phase is derived from the gateway's own request lifecycle, never from
// a guessed engine state.
export const SLOT_STATES = Object.freeze(['active', 'idle', 'reserved']);
export const SLOT_PHASES = Object.freeze(['prefill', 'decode', 'unknown']);

/**
 * A streaming request is prefilling until its first semantic token arrives and
 * decoding afterwards. Non-streaming or unobserved requests stay unknown: the
 * gateway cannot prove their phase from the first-token signal.
 */
export function slotPhase(job) {
  if (!job || !job.dispatched) return 'unknown';
  if (job.requestStream !== true || !job.observer) return 'unknown';
  return job.observer.firstSemanticAt == null ? 'prefill' : 'decode';
}

/**
 * Bounded, privacy-safe projection of a worker's slots. No request IDs, session
 * keys, prompts or response text leave the gateway.
 */
export function slotActivity(slots, capacity = null) {
  const rows = Array.isArray(slots) ? slots : [];
  const limit = Number.isSafeInteger(capacity) && capacity > 0 ? Math.min(capacity, 64) : Math.min(rows.length, 64);
  return Array.from({length: limit}, (_, index) => {
    const slot = rows[index];
    return {
      slot: index,
      state: slot?.active ? 'active' : slot?.turnAllocation ? 'reserved' : 'idle',
      phase: slot?.active ? slotPhase(slot.active) : null,
    };
  });
}

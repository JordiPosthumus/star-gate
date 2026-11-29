# Conversation transplants

A conversation transplant changes **where a conversation's next turn will be
admitted**. It does not move, replay, cancel, or delay the request that is
already running. The current request finishes on its current worker; only the
durable affinity home changes. This is deliberately smaller than queued
handover and much smaller than request migration.

The feature exists because a warm affinity home is good for cache reuse but can
leave one ring carrying almost all token work for hours while the other ring is
healthy and idle. Moving one established conversation is a bounded way to give
the quiet ring useful work without bouncing individual requests between rings.

## What the policy requires

All of these must be true before a move is proposed:

- exactly two configured rings, both healthy, unpaused, and not quarantined or
  recovering;
- the busy ring has at least `min_busy_finishes` completed requests in the last
  hour, with token usage known for at least that many;
- the quiet ring has at least one free dispatch slot: it may already be serving
  other requests, but it has no queued or parked work, no turn reservation and no
  direct-reserve hold;
- the quiet ring's token work is below `min_share` of the busy ring's token
  work over the same hour — **or**, when `session_transplant_concurrency_threshold`
  is set (for example `3` on `spark-ds41f` TP3 rings), the busy ring has at
  least that many active streams while the quiet ring is at least
  `session_transplant_concurrency_gap` streams quieter (default `2`, so `3 vs 1`,
  `4 vs 2`, and `5 vs 2` trigger while `3 vs 2` does not) — or, if
  `session_transplant_concurrency_target` is explicitly set, has at most that
  absolute active count — allowing real-time rebalancing off the decode cliff
  without waiting an hour;
- the candidate conversation has a request **currently in flight** on the busy
  ring on `/v1/chat/completions`, `/v1/completions`, or `/v1/messages`, at least
  `min_previous_turns` completed turns of history, and a known active prompt no
  larger than `max_prompt_tokens`;
- the candidate has no other active request, no queued or parked work, and no
  same-conversation work anywhere else;
- the destination's model route allows the candidate;
- the conversation has never been transplanted before (`move_count < 1`);
- the cooldown since the last move has elapsed and the rolling 24-hour cap has
  not been reached;
- the same candidate is seen on `confirmations` evaluations, ignoring transient
  destination-capacity skips;

The last condition is the debounce. The first evaluation records a proposal;
the next evaluation applies it only if the same conversation is still active on
the same source and the destination still has a free dispatch slot. A single
busy sample does not discard the proposal; a destination that stays full for the
proposal window does. Observe mode stops after the proposal and never writes.

## The only mutation

The gateway calls `AffinityStore.transplant(key, destination, ...)`. That writes
one affinity entry with `moved_at`, `moved_from`, and `move_count`. The atomic
store save either records the new home or leaves the old home intact. A normal
`set()` preserves `move_count`, so ordinary routing cannot erase the one-way
guard.

No request body is copied, no upstream connection is touched, and no queued
request is moved. The request that was in flight at move time finishes on the
source and is ignored by the receipt watchdog.

## Receipts and the watchdog

Each applied move writes a receipt to `runtime/session-transplants.json` (private,
gitignored). The Load balancing tab reads it through the gateway status. The
states are:

| State | Meaning |
| --- | --- |
| `applied` | The durable home changed; the next turn has not been seen yet. |
| `observed` | A post-move request finished on the destination; waiting for the second turn. |
| `paid_back` | The second turn reused a prefix and did not regress on per-token service time. |
| `regressed` | The second turn's cache hit was below `cache_hit_floor`, or per-token service time was worse than the source baseline by `service_regression_factor`. |
| `failed` | The next turn failed, or it appeared on a ring other than the destination. |
| `wasted` | No post-move turn returned within `watchdog_ms`. This is not a success. |
| `unverified` | The conversation returned but the usage evidence needed to judge it is missing. This is not a success. |

A cold first turn is expected: the destination has to prefill the conversation
once. The second turn is the paid-back test. `wasted` and `unverified` are
labeled as gaps, never silently counted as healthy.

A `regressed` or `failed` receipt pauses automatic moves with a visible reason.
The pause survives until an operator clears it:

```sh
# POST over the private control socket; body is ignored.
curl --unix-socket runtime/control.sock -X POST http://localhost/session-transplant-resume
```

A restart also starts unpaused. The ledger remains.

## Configuration

All flags are read once at boot. Changing any of them requires a gateway
restart. The kill switch is `session_transplant_enabled: false` (or
`session_transplant_mode: "observe"`).

```json
{
  "session_transplant_enabled": true,
  "session_transplant_mode": "active",
  "session_transplant_rings": ["ring-a", "ring-b"],
  "session_transplant_min_share": 0.35,
  "session_transplant_min_busy_finishes": 20,
  "session_transplant_max_prompt_tokens": 65536,
  "session_transplant_min_previous_turns": 2,
  "session_transplant_cooldown_ms": 3600000,
  "session_transplant_max_per_day": 2,
  "session_transplant_interval_ms": 60000,
  "session_transplant_confirmations": 2,
  "session_transplant_watchdog_ms": 7200000,
  "session_transplant_cache_hit_floor": 0.5,
  "session_transplant_service_regression_factor": 2
}
```

`session_transplant_mode` is `observe` or `active`. The default is `observe`.
`session_transplant_max_per_day` is a rolling 24-hour cap. `min_share` compares
token work (prompt + completion), not request count, so a ring serving a few
huge prompts is not mistaken for an idle ring.

## Limits and honest gaps

- The census is in memory and resets on restart. The durable one-way guard and
  the receipt ledger survive; the last-hour work counters do not.
- The gateway does not inspect the destination's engine cache or exact prefix
  equality. The second-turn cache hit is the observable proxy.
- Per-token service time normalizes compute work (`completion + uncached_prompt / 50`
  when cache usage is known) so a warm-cache turn with a long answer is not
  falsely flagged against a short-answer baseline. The cache-hit floor remains
  the primary regression signal.
- A conversation is moved at most once, ever. This prevents flip-flop but can
  leave a conversation on the quiet ring after the load pattern reverses.
- If the engine does not report cached tokens, the cache light is `unknown`, not
  zero. The receipt's second turn is `unverified` when the evidence is missing.
- A move is never forced. If no conversation satisfies every condition, the tab
  shows the last abstention reason and an empty ledger. That is the correct
  behavior, not a failure.

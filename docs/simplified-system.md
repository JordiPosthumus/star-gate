# The simplified Star Gate system

Star Gate provides one local entry point to compatible model servers. Its job is
to keep requests attached to the right worker, preserve continuity during gateway
maintenance, and explain observed fleet activity. The engine owns model execution
and KV caches; clients own their conversations, tools and decisions to start turns.

## What remains

| Component | Responsibility |
| --- | --- |
| Continuity Door | Keeps the client-facing port available during planned gateway-core maintenance; holds new arrivals while admitted work drains. |
| Gateway | Checks compatibility, keeps conversation affinity and explicit queue priorities, and respects health, ownership, pauses and maintenance holds. |
| Safe queued handover | Can move eligible work before dispatch under the existing independent checks. It does not replay already-dispatched requests or transfer KV files. |
| Current Jobs | Shows observed request previews, state, worker placement and waiting/running times; allows explicit priority edits for waiting requests. |
| Operational evidence | Records request outcomes, reported cache reuse, observed cache misses/restores, measured prefill/decode rates and attribution uncertainty. |
| Hardware telemetry | Shows available memory, activity, measured power, accumulated energy and temperature, with freshness and measurement-scope labels. |
| Scoped controls and recovery | Preserve operator pauses, agent ownership, named maintenance locks and separately enrolled recovery policies. |
| Optional client continuity / Agent Watch | Support certified non-dispatch waiting and advisory client status without submitting a new user turn. |

Normal request dispatch never waits for a model-authored review. The gateway has
no embedded assistant; operator controls, watchdogs and the dashboard are the
only decision surfaces.

## Current Jobs and queue priority

The local dashboard reads `GET /api/current-jobs`, backed by the gateway's local
control-socket `GET /current-jobs`. With controls enabled, the separate
`POST /api/current-jobs/priority` action changes one waiting request’s explicit
priority through the local control socket. See [queue priority](queue-priority.md).
General
inference status, diagnostics and request journals exclude these previews.

The gateway extracts a supported user-text excerpt from the original request and
keeps a whitespace-normalized preview of at most 160 Unicode characters, plus an
ellipsis when truncated. It clears that preview when the request ends or after
ten minutes. System messages, assistant text, tool output and thinking are not
used as preview text. Short continuation replies may include earlier user-task
context from the same request body. Unsupported or unavailable text stays
unidentified; the dashboard does not invent a title.

Queued inspection retains the existing shared 64 MiB buffering allowance and
8 MiB per-request inspection bound. These are observation limits, not request,
context or output limits: larger and incomplete uploads are forwarded intact.
No classifier, priority score or separate model call is involved.

## What was retired

- **XGB and embeddings:** model training, learned prediction/placement, promotion,
  feature encoders and their model/data artifacts were removed.
- **Priority Lens:** manual and automatic priorities, saved preferences,
  correction proposals, weighted selection, aging policy, classification calls
  and Pi intent-sharing adapters were removed. Current Jobs remains.
- **Proactive Resume / Session Rescue:** optional continuation review,
  enrollment and controller adapters were removed. Agent Watch remains advisory.

Historical designs and source remain in Git history. Private deployment backups
and operational receipts are retained separately from published documentation.

## Load balancing

New conversations use the eligible worker with the smallest number of active
plus queued requests. Ties go to fair rotation, then fewer assigned
conversations, then stable worker-ID order. Eligibility includes the existing
model/context, health, pause and ownership safeguards.

When paired with `spark-ds41f` rings, three opt-in recipe-aware settings improve
decode speed and prefix reuse without breaking the contract:

- `recipe_soft_decode_slots` (for example `2` on TP3 GB10 triangles): prefers
  workers whose active plus queued load is below the fast-decode ceiling before
  stacking additional streams onto a ring above the MoE bandwidth cliff, and
  avoids colliding active prefills (`max_parallel_prefills = 1`) or landing
  large cold prefills on an actively decoding ring while an idle peer exists.
- `prefix_affinity_enabled`: keeps two bounded in-memory SHA-256 hint caches
  (30-minute TTL, zero text retained): a Level-1 conversation prefix (system
  plus first user turn) for keyless multi-turn clients, and a Level-2 harness
  prefix (substantial system prompt plus tool definitions, `≥ 256` chars) so
  brand-new agent sessions sharing the same workspace start with turn-1 prefix
  reuse while still spilling to a peer before crossing `recipe_soft_decode_slots`.
- `session_ttl_ms`: compacts untouched affinity entries older than the TTL
  (default 14 days) so durable state stays small and fast to commit.

Existing conversations prefer their assigned worker for cache locality. Requests
run in ordinary FIFO order. If a worker becomes unavailable, the existing
session/ownership checks govern reassignment or waiting.

An optional per-worker KV admission gate can hold a request before dispatch when
the worker's vLLM `kv_cache_usage_perc` gauge, the request's text-and-image
prompt estimate and its output/peer reserve would exceed the worker's token pool.
The reserve follows the request's numeric `max_tokens` when known, so a large
requested output waits longer rather than being refused. Held work stays in the
existing queue and is retried when telemetry refreshes or another request
completes. Missing or stale metrics, unknown upload lengths and disabled gates
fail open. Prefix-cache blocks count as free; the gate protects allocated
in-flight KV, not the reusable prefix cache. The only refusal is a request whose
prompt plus reserve cannot fit even in an empty pool; because the queue allowance
is effectively unbounded, that refusal is immediate and happens before queue
entry. See [per-worker KV admission](kv-admission.md).

The core can move a safe undispatched queue head from a busy worker to a
completely idle eligible worker. New or unaffined work can move immediately;
established conversations have a five-minute affinity window by default
(`automatic_affinity_rebalance_min_wait_ms`, or `false` for strict affinity).
Operator controls use the same exact-offer checks. Active or competing
same-conversation work prevents a move. Handover retains the original client
stream and deadline; it does not move running inference or copy KV files.
Destination cache reuse is unknown and a cold prefill may be needed.

An optional routing-v2 lane estimator can replace the request-count planner when
`routing_v2_enabled` is set. It measures observed lane speed, rejects implausible
samples, and falls back to the legacy planner when evidence is insufficient. It
is experimental; see [routing estimator](routing-estimator.md). None of these
routing rules depends on the retired XGB models, priority classifier, four-path
comparator or calibration preflight.

## Cache comparison and calibration — retired

The experimental comparison of waiting hot, restoring locally, acquiring a
remote cache or rebuilding cold has been removed, together with its calibration
preflight and dashboard status. No calibration job or cache-transfer protocol
was active; this retirement does not change the routing rules above.

Passive measurements from ordinary requests remain: reported cache reuse,
observed misses, disk-load spans and prefill/decode speed. Unknown cause or
missing coverage stays unknown. Fleet gauge scale fitting is also retained;
its internal `calibration` field only sizes charts from observed rates and
never submits synthetic work. See the [cache audit](cache-continuity-audit.md).

## Operation and validation

Changing dashboard or gateway source does not authorize an engine restart, cache
clear or model-setting change. Preserve a timestamped source/configuration
backup, drain admitted gateway work through the Door, update only affected
services, and verify effective settings and worker identity afterward.

The retirement release passes the gateway/dashboard, continuity, syntax,
publication-privacy and synthetic browser checks. Gateway fixtures verify FIFO
order, exact body forwarding, large/partial uploads and preview privacy. Browser
checks cover the read-only Jobs table, retained fleet controls and narrow
layouts. Private live activation receipts remain outside Git.

See [setup](../README.md), [service commands](../README.md#quick-start),
[worker recovery](worker-recovery.md), [Agent Watch](agent-watch.md) and
[Direction](roadmap.md).

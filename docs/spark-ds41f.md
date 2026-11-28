# Star Gate and spark-ds41f

Star Gate is the **continuity, routing and operations companion** to
[Christopher Owen's `spark-ds41f`](https://github.com/christopherowen/spark-ds41f)
recipe. It is not a second recipe, and it does not replace the recipe's image,
kernels, topology or benchmark authority.

The two repositories answer different questions:

| Repository | Owns |
| --- | --- |
| [`spark-ds41f`](https://github.com/christopherowen/spark-ds41f) | The model image, vLLM/kernel build, TP3/TP4 topology, context and KV sizing, startup and stop procedure, site profiles, and the promotion benchmarks. |
| Star Gate | The stable client endpoint, durable conversation affinity, admission and queues, the Continuity Door, ring-level routing evidence, the Rings console, watchdog integration, and the media-mode transition. |

Star Gate reads the recipe as a contract. It does not silently change the
recipe's context, image, kernel, topology or service state.

## Credits

- **`spark-ds41f`** is by [Christopher Owen](https://github.com/christopherowen)
  and is licensed under the Apache License 2.0. The recipe, its experiments and
  its baselines remain his work.
- **Star Gate** is by [Jordi Posthumus](https://github.com/JordiPosthumus) and is
  licensed under the MIT License.
- The recipe and Star Gate both build on upstream projects whose own copyright
  and license notices remain in force.

Star Gate is an independent companion. A link or credit here does not imply that
Christopher endorses Star Gate or that Star Gate is part of his repository.

## Why the pairing is deliberately tight

A generic gateway has to guess what a backend is. Star Gate is built to know the
recipe:

- **The ring is the serving unit.** A TP3 triangle or TP4 ring is treated as one
  logical ring with a head and members, not as three or four unrelated workers.
- **The recipe supplies the vocabulary.** Context, sequence count, batched
  prefill, long-prefill threshold, prefix retention, KV budget and the promoted
  image are recorded once and compared with live behavior.
- **Telemetry is recipe-aware.** Decode and prefill rates, cache reuse, KV
  headroom, long-chat occupancy and queue state are shown per ring. The console
  labels a live sample differently from a session average or a stale sample.
  Below the rates, one row per gateway admission slot shows prefill, decode,
  idle and unknown over the last fifteen minutes. A slot is a connection, not a
  conversation: the same conversation can use a different slot on its next turn.
- **Thermal evidence has a real limit.** Spark ACPI zones are generic board
  zones, not a labelled CPU package. The console shows the kernel's critical
  trip point and the remaining margin instead of inventing a CPU threshold.
- **Drain is the only paused state.** A drained ring is shown as paused. The
  watchdog observes a paused ring without warning or restart.
- **Restarts are planned.** The recipe's startup and stop semantics, the
  watchdog, and the gateway's drain/admission rules are part of the same
  operational model. A ring is not restarted because a generic health check
  guessed.
- **Media mode is a ring transition.** A box cannot serve the recipe and a media
  engine at the same time. The intended shape is one explicit ring-mode
  transition, with the recipe stopped, the media engine verified, and the other
  ring left serving.

The benefit is not just a nicer dashboard. It is fewer places to guess, fewer
silent mismatches, and evidence that can be tied back to one recipe revision and
one image.

## How Star Gate builds on the recipe's serving behavior

Because Star Gate knows the backend is `spark-ds41f`, placement and admission
decisions are tuned directly to how DeepSeek-V4.1-Flash behaves on TP3/TP4
DGX Spark rings:

- **Fast-decode `c < 2` protection (`recipe-routing.mjs`).** A single active
  stream on a ring runs near peak decode speed; stacking a second concurrent
  turn onto the same ring while a peer ring is idle cuts per-stream decode speed
  unnecessarily. New sessions and overflow prefer an idle ring first.
- **Two-tier prompt-prefix soft affinity (`recipe-routing.mjs`).** Keyless
  requests reuse prefix hints (Level 1), and brand-new coding sessions sharing
  a workspace harness / system+tools prompt inherit the warmest ring (Level 2) —
  always yielding to busy-ring protection when a ring is already active.
- **KV admission gate (`kv-gate.mjs`).** Reads vLLM `/metrics`
  `kv_cache_usage_perc` directly against the ring's configured KV pool budget so
  prompts are queued rather than thrashing KV cache, while failing open if
  metrics are absent.
- **Warm short-delta LongChat fast path & compaction re-homing (`long-chat.mjs`, `recipe-routing.mjs`).**
  Heavy cold prompts (`≥ 64K` tokens) are bounded by LongChat slots so they do
  not pile up together, while warm follow-up turns on the same ring adding
  `≤ 6,144` estimated tokens within 15 minutes bypass heavy slots completely.
  When a coding harness compacts a long conversation (`< 85%` of a `≥ 16K`
  prior prompt) on a busy ring, Star Gate can opportunistically re-home it onto
  a quieter ring while the old prefix is already invalidated.
- **Live 1-second ring telemetry & Spark host health (`ring-console.mjs`, `hardware-telemetry.mjs`).**
  Tracks live decode/prefill phase pulses, zoomable 2m/15m per-slot activity
  timelines, 6-hour prompt-length prefill profiles, real kernel ACPI trip-point
  margins, GPU clock ceilings, and per-node root filesystem headroom over the
  existing SSH channel.

## The contract

Star Gate records the recipe identity in private runtime metadata:

```json
{
  "recipe": {
    "name": "spark-ds41f",
    "display_name": "DeepSeek-V4.1-Flash",
    "repository": "christopherowen/spark-ds41f",
    "baseline": "promoted-baseline",
    "revision": "promoted-baseline",
    "vllm_tree": "recorded-vllm-tree",
    "image_cap": "off (recorded ceiling; no per-prompt cap)",
    "model": "DeepSeek-V4.1-Flash-1017",
    "served_model": "deepseek-v4.1-flash",
    "topology": "tp3-triangle or tp4-ring"
  }
}
```

The private file also records each ring's shape, head, recipe nodes, profile,
image, and nominal context/sequence/KV values. Recipe node
names are the identity; gateway SSH aliases are transport only and are shown
separately. The public example is
[`examples/rings.example.json`](../examples/rings.example.json); private node
names, addresses, images and site profiles stay out of Git.

The boundary is intentional:

- Star Gate may **read** recipe identity, health and engine telemetry.
- Star Gate may **drain or resume** its own routing to a ring.
- Star Gate may **plan** a media transition.
- Star Gate does **not** change the recipe's image, kernel, context, KV sizing
  or topology.
- Star Gate does **not** restart a ring without an explicit operator action and
  the recipe's own preflight checks.

## Development pattern

Star Gate is adopting the working discipline that makes `spark-ds41f`
reviewable:

1. **One source of truth.** The recipe's promoted configuration and baseline
   manifest are authoritative. Star Gate's private ring metadata is the
   companion's source of truth, with a public example and schema.
2. **One causal variable per experiment.** Record the base commit, the exact
   command, the workload, every run, the errors and the conclusion. Do not
   discard an unfavorable run.
3. **Promotion is a record.** A candidate is not "the new baseline" because a
   dashboard looked good. It needs a dated promotion record and an immutable
   baseline.
4. **Plan, then apply.** Read-only commands are the default. A change that
   touches a serving ring is explicit, named and authorized; it is never a
   side effect of opening a page.
5. **Clean, published commits.** Do not deploy a dirty working tree. Update the
   code, tests and docs in the same change. Do not add agent or tool attribution
   to commits.
6. **Private data stays private.** Site names, addresses, credentials, images
   and local profiles are configuration, not repository content.
7. **Name the evidence.** `measured`, `session average`, `stale`, `unknown` and
   `by design` are different claims. Keep them different.

## Where to read next

- [`spark-ds41f` README](https://github.com/christopherowen/spark-ds41f)
- [`spark-ds41f` AGENTS.md](https://github.com/christopherowen/spark-ds41f/blob/main/AGENTS.md)
- [Ring console](ring-console.md)
- [Hardware telemetry](hardware-telemetry.md)
- [Conversation transplants](conversation-transplants.md)
- [Ring modes](ring-modes.md)

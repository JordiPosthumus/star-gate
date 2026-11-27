# Ring console

The dashboard's **Rings** tab is a view of logical rings. A ring is one serving
unit with a head and a fixed number of nodes; it is not one gateway worker per
node. The same card renders a three-node `tp3-triangle` or a
four-node `tp4-ring`.

## What it reads

- gateway worker health, drain state, queue, sessions, execution capacity and admission;
- the conversation-transplant ring evidence, when that policy is enabled;
- per-node hardware telemetry;
- the existing `runtime/ring-watchdog/` files and the launchd job state;
- the static recipe and ring identity in `runtime/rings.json`.

The tab does not start, stop, drain, resume or re-arm anything. It also does not
change the pool context, the model routes, the watchdog, the fan or the engine.

## Ring metadata

Copy `examples/rings.example.json` to `runtime/rings.json` and fill in the
private node names and recipe identity. `runtime/` is gitignored. The schema is
intentionally small:

```json
{
  "schema": 1,
  "recipe": {
    "name": "spark-ds41f",
    "display_name": "DeepSeek-V4.1-Flash",
    "repository": "christopherowen/spark-ds41f",
    "baseline": "promoted-baseline",
    "revision": "promoted-baseline",
    "model": "DeepSeek-V4.1-Flash-1017",
    "served_model": "deepseek-v4.1-flash",
    "topology": "tp3-triangle"
  },
  "watchdog": {
    "launchd_label": "com.example.ring-watchdog",
    "state_dir": "ring-watchdog",
    "arm_file": "ring-watchdog.armed",
    "paused_file": "ring-watchdog.armed.canary-paused",
    "interval_ms": 120000,
    "mode_aware": false,
    "supported_modes": ["recipe"]
  },
  "rings": [
    {
      "id": "ring-a",
      "label": "Ring A",
      "shape": "tp3-triangle",
      "head": "spark-c",
      "nodes": [
        {"name": "spark-a", "ssh": "spark-a-lan", "role": "worker", "hardware": "spark-a"},
        {"name": "spark-b", "ssh": "spark-b-lan", "role": "worker", "hardware": "spark-b"},
        {"name": "spark-c", "ssh": "spark-c-lan", "role": "head", "hardware": "spark-c"}
      ],
      "mode": "recipe",
      "media": {
        "engine": "h3",
        "target": "spark-c",
        "state": "configured",
        "note": "Example: the ring head runs the media engine; the recipe is stopped during media mode."
      },
      "recipe": {
        "checkout": "spark-ds41f",
        "profile": "config/site-ring-a.local.json",
        "revision": "promoted-baseline",
        "vllm_tree": "recorded-vllm-tree",
        "image_cap": "off (recorded ceiling; no per-prompt cap)",
        "image": "spark-ds41f:recorded-image",
        "image_role": "candidate"
      },
      "nominal": {
        "context_length": 1048576,
        "max_num_seqs": 8,
        "max_num_batched_tokens": 6144,
        "long_prefill_token_threshold": 6096,
        "max_parallel_prefills": 1,
        "prefix_cache_retention_interval": 512,
        "kv_gate_tokens": 5366846
      }
    }
  ]
}
```

The gateway's `drained` state is the only paused state. A drained ring is shown
**Paused**. Drain and resume through the existing gateway control socket. A
paused ring is expected to be dark, so the watchdog observes it without warning
or restart.

The recipe node map is the node identity. `name` is the recipe node name, taken
from the recipe's `config/nodes-<ring>.local.json`; `ssh` is the gateway's
transport alias and is shown as `ssh ...` next to the node. The two naming
systems are different by design, so the console never renames a recipe node to
its SSH alias. `head` is also a recipe node name.

The recipe image and vLLM tree are recorded identities, not live container
fingerprints. The console says **image unknown** when it has not been recorded.
`image_role` is `baseline` or `candidate`; a candidate is not presented as the
promoted baseline.

`mode` is one of `recipe`, `media`, `dev` or `paused`; a drained ring is shown
as `paused`. The mode is a label today, not a switch. A media target
can be recorded under `media`:

```json
"media": {"engine": "video", "state": "not_configured", "target": "ring-a"}
```

## Recipe-aware telemetry

Each card puts the engine's **decode** and **prefill** rates first. Both are
**windowed phase means** over the last six hours: summed tokens divided by
summed engine phase seconds. That is a duration-weighted ratio of sums, not a
mean of per-request speeds — a long request weighs more than a short one — and
not aggregate throughput. Decode counts generation tokens over decode seconds.
Prefill counts newly computed prompt tokens over prefill seconds, so cached
prompt tokens are excluded; the hover title reports the cache reuse measured
separately on the gateway's completed streaming requests, because a higher cache
hit rate means a larger share of the work buys tokens the numerator does not
count. Prefill falls back to the engine's session average when no
completed-request history exists. The card shows the number, its basis and the
sample count; there is no cross-ring comparison strip.

The six-hour phase mean is available from `runtime/dashboard` metric rows; the
prompt-length table below is computed separately from the gateway's completed
finish rows and never merged with the engine histogram, whose per-request
timings vLLM publishes only as totals.

Behind **Ring details**, a prompt-length table shows completed streaming
requests bucketed by total prompt tokens (`< 8k`, `8-32k`, `32-64k`, `64-128k`,
`128-256k`, `256k+`). Each row carries the request count, newly computed tokens
per second (prompt minus cached prefix, divided by dispatch-to-first-byte), the
share of prompt tokens served from cache, and the median time to first byte.
The rate is client-observed: it includes engine queueing, cache lookup and
transport, and a non-streaming response is excluded because its first byte
arrives after generation. It is labelled that way and is not the engine's
prefill timer. A bucket at or near 100% cache has almost no computed tokens, so
its rate approaches zero by construction; that is reuse, not a slow engine.

Below the card header, a **live activity strip** shows the current ring phase
(`PREFILLING`, `DECODING`, `PREFILL + DECODE`, `IDLE`, or `PAUSED`), active
slot phase counts, live interval rates when non-zero, and an inline KV occupancy
bar. Below the rates, a compact four-cell strip shows active, queued, cache and
assigned sessions, followed by the prompt-length strip and one row per gateway
admission slot showing prefill, decode, idle and unknown over a selectable
**`2m` or `15m`** window. Compact inline node pills sit above the action
buttons; last-hour totals, work share, KV headroom, long-chat occupancy,
watchdog and alignment remain behind **Ring details**.

These are observed values, not a prediction. A ring with no measured work says
**unknown** rather than implying zero load. A paused ring is not called stale;
the drain state is authoritative.

### Per-slot activity

Each ring shows one row per gateway admission slot, not one row per
conversation. A conversation can move to a different slot between turns, so
the slot is the stable unit for occupancy and phase. The gateway reports only
the slot index, `active`/`idle`/`reserved`, and a phase:

- **prefill** (orange) until the first semantic token of a streaming request;
- **decode** (green) after that first token;
- **idle** (dark) when the slot is not admitting work;
- **reserved** (brown) while a slot is held for a turn;
- **unknown** (hatched) for a non-streaming or unobserved request, or a gap in
  the sample stream.

The dashboard samples the gateway every second while visible and keeps state
transitions for fifteen minutes in memory (zoomable to two minutes in the UI).
It does not interpolate across a gap and does not invent a phase. The history
starts when the dashboard starts and does not backfill from request logs, so a
freshly restarted dashboard shows an empty band until samples arrive. A
dashboard restart clears the fifteen-minute history today. The gateway
materializes admission slots as concurrency grows; a slot index it has not
created yet is shown as idle, not unknown.

Slots are gateway admission slots. A client that talks directly to the engine is
not in these bands; when the engine reports more running work than the gateway
has active slots, the card says so instead of silently treating the extra work
as idle. An older gateway that does not publish `slot_activity` shows **slot
history is waiting** rather than a fabricated timeline.

### Machine summary

The Rings homepage reuses the compact **spark hardware** summary from the
Servers tab instead of drawing a second set of 24-hour trend charts. Each
machine card carries the hottest **GPU** and **CPU/board** reading, the current
SM/GPU clock against the declared ceiling, measured power with its scope, GPU
activity, and a 15-minute clock sparkline. A clock cap record appears when the
optional clock control is enrolled. Clicking a card opens the existing 1, 6 and
24-hour history dialog with the kernel critical-trip line.
GPU and CPU/board are separate sensors: the Spark CPU/board reading is a generic
kernel ACPI zone, not a labelled CPU package. The card shows the margin to the
reported critical trip; without one it says **limit unknown** rather than
inventing a normal range.

The much denser per-node 24-hour temperature chart was removed from this tab
because it duplicated the history dialog and made the summary harder to scan.
The read-only `GET /api/hardware/temperatures` bulk route remains available for
external checks; the history dialog uses the per-machine temperature route.

## Watchdog boundary

The ring watchdog remains the only process that may restart a ring. The console
reads its existing files:

- `<ring>.failures` and its modification time (the latest probe);
- `<ring>.last_restart` (epoch seconds);
- `watchdog.log` events;
- `ring-watchdog.armed` and the optional canary-pause marker.

A missing or stale probe is **unknown**, never green. A disarmed or canary-paused
watchdog is shown as a warning even when the ring is healthy. The console never
arms, disarms, starts, stops or reconfigures the watchdog. The **Use for media**
action opens a plan-only ring-media dialog; it does not drain or switch the ring.

The current watchdog probes recipe endpoints only. `mode_aware` and
`supported_modes` record that coverage. If a ring is marked `media` or `dev`
while the watchdog only supports `recipe`, the card raises a warning and the
media mode is not presented as safe. The watchdog must become mode-aware before
a ring can be switched. The deterministic decision contract is
[Ring watchdog policy](ring-watchdog-policy.md); it is tested but not yet wired
into the runtime watchdog.

## Thermal evidence

Spark hardware telemetry now includes the kernel ACPI thermal zones in addition
to the GPU temperature. The observer reads
`/sys/class/thermal/thermal_zone*/{type,temp,trip_point_0_type,trip_point_0_temp}`
read-only and accepts only `acpitz` zones with a `critical` trip point. The
kernel label is generic; the console calls it **ACPI/board** and does not claim
it is a labelled CPU package sensor.

The node detail shows the hottest zone, the critical trip point and the remaining
margin. A node is marked **thermal** only when the margin is 5 °C or less. If the
critical trip is absent, the reading is **limit unknown** and is not a warning.
The console does not change fan control or scheduling.

## Alignment rows

The card compares the live gateway settings with the ring's recorded recipe
values:

- pool context versus the worker's advertised context (a smaller pool cap is
  labelled **by design**, not as a fault);
- gateway slots versus `max_num_seqs`;
- long-chat slots and threshold versus `max_parallel_prefills` and
  `long_prefill_token_threshold`;
- KV gate tokens versus the recorded KV pool;
- conversation turns versus the sequence count;
- queue timeout;
- prefix retention, which the gateway does not expose.

A mismatch is evidence to review, not an automatic change. The console has no
ring-mode apply button. When local worker management is enabled, each card also
has the same **Pause ring** / **Readmit ring** control as the Servers view. That
control changes gateway routing only: Pause stops new admission, and Readmit runs
the gateway readiness check before resuming. It does not start, stop or restart
the model server or the watchdog.

## Readmission evidence

The **Readmit ring** button only asks the gateway to resume routing; it does not
start a stopped engine. The gateway's resume path must verify all of:

- the gateway reports the ring **not drained** after an explicit resume;
- `/health` returns 200, `/v1/models` returns 200, and a two-token completion
  returns 200;
- the recipe emits its **cluster ready** marker and the memory guards are active
  on every node (`+Ns`) after the API/JIT readiness gate and the switch from the
  4 GiB prelaunch guard to the 3 GiB steady guard.

A failed probe during boot is **not** a fault. Cold boot can take up to about
480 seconds; warm boot is roughly 76–131 seconds. A ring must not be restarted
or marked failed only because `/v1/models` is not ready while the engine is
still loading. The recipe agent's explicit safe-to-readmit signal is required;
health alone is not consent.

## Current limits

- No live container image, fan or cooling-device state.
- Pause/readmit is gateway routing control, not a ring-mode switch. Media/dev/
  paused modes remain labels until a ring-mode executor exists.
- The watchdog's existing script has a fixed ring list and is recipe-only. A new
  four-node ring needs its own watchdog entry and a shape-appropriate
  site-invariants profile; the console itself is shape-agnostic.
- Media execution is still enrolled per worker/pair. A ring-level media adapter
  and a mode-aware watchdog are prerequisites for a switch.
- The dashboard no longer exposes Brain, Memory or Soul.

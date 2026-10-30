# Ring console

The dashboard's **Rings** tab is a read-only view of logical rings. A ring is one
serving unit with a head and a fixed number of nodes; it is not one gateway
worker per node. The same card renders a three-node `tp3-triangle` or a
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
      },
      "maintenance": null
    }
  ]
}
```

`maintenance` is an annotation, not a switch. The gateway's `drained` state is
the single source of truth. The console shows **Recipe work** only when the
gateway reports the ring drained and the annotation exists. If the annotation
exists but the gateway is not drained, the console warns and keeps showing the
live mode; if the ring is drained without an annotation, it shows **Drained**.
A ring with recipe work still exposes its assigned-session count, watchdog state
and thermal evidence.

There is no ring-maintenance write API. Drain and resume through the existing
gateway control socket; clear the annotation when readmitting. The console only
reads the drain state and renders it.

The recipe node map is the node identity. `name` is the recipe node name, taken
from the recipe's `config/nodes-<ring>.local.json`; `ssh` is the gateway's
transport alias and is shown as `ssh ...` next to the node. The two naming
systems are different by design, so the console never renames a recipe node to
its SSH alias. `head` is also a recipe node name.

The recipe image and vLLM tree are recorded identities, not live container
fingerprints. The console says **image unknown** when it has not been recorded.
`image_role` is `baseline` or `candidate`; a candidate is not presented as the
promoted baseline.

`mode` is one of `recipe`, `media`, `dev` or `paused`; a drained ring with a
recipe-work annotation is shown as `maintenance`. The mode is a label today,
not a switch. A media target
can be recorded under `media`:

```json
"media": {"engine": "video", "state": "not_configured", "target": "ring-a"}
```

## Recipe-aware telemetry

Each card puts the engine's **decode** and **prefill** rates first. A live value
is the current sample; a session average is the last completed-request average,
and is labelled stale when the endpoint sample is disconnected. Below the rates,
a stacked bar shows the **last-hour token work**: newly processed prefill tokens
(`prompt_tokens - cached_tokens`) versus generated decode tokens
(`completion_tokens`). The percentages describe measured token work, not wall
time; cached prompt tokens are excluded from the prefill segment. If an older
gateway snapshot omits completion tokens, decode is derived from total minus
prompt tokens and labelled **derived**. The card then
shows a compact line for active, queued, cache and assigned sessions. Last-hour
totals, work share, KV headroom, long-chat occupancy, watchdog and alignment are
behind **Ring details**.

These are observed values, not a prediction. A ring with no measured work says
**unknown** rather than implying zero load. A ring under recipe work is not
called stale: recipe work is authoritative. If the gateway is still routing
traffic to it, that is a separate **routing conflict** and is shown as one
attention line with the active and last-hour counts.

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
See [Media jobs](media-jobs.md#ring-media).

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
apply button yet.

## Readmission evidence

The console does not readmit a ring. A future executor must require all of:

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

## Maintenance protocol

The recipe agent posts two one-line signals:

- `ring2 down for <purpose>, ETA <n> min`
- `ring2 readmitted <HH:MM>, verified: /health 200, /v1/models 200,
  2-token completion 200, cluster-ready marker on all nodes`

Star Gate drains the worker and writes the annotation on the first signal. On
the second, it verifies the gateway is not drained and clears the annotation.
The annotation does **not** auto-expire silently: if the worker is resumed
without a readmission signal, the console keeps the stale-annotation warning.
A generic health probe is not a recipe readmission; the recipe readiness gate
is separate.

## Current limits

- No live container image, fan or cooling-device state.
- No per-ring control surface yet. The Rings page is read-only; media/dev/paused
  modes are labels, not switches.
- The watchdog's existing script has a fixed ring list and is recipe-only. A new
  four-node ring needs its own watchdog entry and a shape-appropriate
  site-invariants profile; the console itself is shape-agnostic.
- Media execution is still enrolled per worker/pair. A ring-level media adapter
  and a mode-aware watchdog are prerequisites for a switch.
- The dashboard no longer exposes Brain, Memory or Soul. The Genie backend
  removal is a separate, staged change.

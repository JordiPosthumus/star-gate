# Ring console

The dashboard's **Rings** tab is a read-only view of logical rings. A ring is one
serving unit with a head and a fixed number of nodes; it is not one gateway
worker per node. The same card renders a three-node `tp3-triangle` or a
four-node `tp4-ring`.

## What it reads

- gateway worker health, queue, sessions, execution capacity and admission;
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
    "repository": "christopherowen/spark-ds41f",
    "baseline": "promoted-baseline",
    "model": "DeepSeek-V4.1-Flash-1017",
    "served_model": "deepseek-v4.1-flash"
  },
  "watchdog": {
    "launchd_label": "com.example.ring-watchdog",
    "state_dir": "ring-watchdog",
    "arm_file": "ring-watchdog.armed",
    "paused_file": "ring-watchdog.armed.canary-paused",
    "interval_ms": 120000
  },
  "rings": [
    {
      "id": "ring-a",
      "label": "Ring A",
      "shape": "tp3-triangle",
      "head": "spark-c",
      "nodes": [
        {"name": "spark-a", "role": "worker", "hardware": "spark-a"},
        {"name": "spark-b", "role": "worker", "hardware": "spark-b"},
        {"name": "spark-c", "role": "head", "hardware": "spark-c"}
      ],
      "recipe": {
        "checkout": "spark-ds41f",
        "profile": "config/site-ring-a.local.json",
        "image": "spark-ds41f:recorded-image"
      },
      "nominal": {
        "context_length": 1048576,
        "max_num_seqs": 8,
        "max_num_batched_tokens": 8192,
        "long_prefill_token_threshold": 4048,
        "max_parallel_prefills": 1,
        "prefix_cache_retention_interval": 512,
        "kv_gate_tokens": 4765898
      },
      "maintenance": null
    }
  ]
}
```

`maintenance` marks an intentional recipe-work or readmission window. It is shown
as **Recipe work**, not as a healthy ring and not as an outage. A ring with
maintenance still exposes its assigned-session count, watchdog state and thermal
evidence.

The recipe image is a recorded identity, not a live container fingerprint. The
console says **image unknown** when it has not been recorded.

## Watchdog boundary

The ring watchdog remains the only process that may restart a ring. The console
reads its existing files:

- `<ring>.failures` and its modification time (the latest probe);
- `<ring>.last_restart` (epoch seconds);
- `watchdog.log` events;
- `ring-watchdog.armed` and the optional canary-pause marker.

A missing or stale probe is **unknown**, never green. A disarmed or canary-paused
watchdog is shown as a warning even when the ring is healthy. The console never
arms, disarms, starts, stops or reconfigures the watchdog.

## Thermal evidence

Spark hardware telemetry now includes the kernel ACPI thermal zones in addition
to the GPU temperature. The observer reads
`/sys/class/thermal/thermal_zone*/{type,temp}` read-only and accepts only
`acpitz` zones. The kernel label is generic; the console calls it **ACPI/CPU**
and does not claim it is a labelled CPU package sensor.

A node is marked **thermal** when its hottest ACPI zone is at least 80 °C, or at
least 70 °C and 15 °C above the GPU. Those are display thresholds, not hardware
limits. They are deliberately visible because a GPU-only fan curve can hide a
hot CPU while the GPU is idle. The console does not change fan control or
scheduling.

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

## Current limits

- No live container image, fan or cooling-device state.
- No per-ring control surface yet; `production`, `dev` and `paused` are design
  work, not shipped controls.
- The watchdog's existing script has a fixed ring list. A new four-node ring needs
  its own watchdog entry and a shape-appropriate site-invariants profile; the
  console itself is shape-agnostic.

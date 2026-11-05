# Clock ceiling and efficiency — measurement and algorithm plan

Status: **plan and read-only recommendation first**. The manual clock ceiling
exists ([`hardware-telemetry.md`](hardware-telemetry.md#gpu-clock-ceiling-opt-in));
this page defines how to decide a useful ceiling and what must be measured
before any automatic action.

## What is known

- Decode is largely memory-bandwidth-bound; prefill is compute-bound. Lowering
  the SM ceiling can preserve decode while reducing voltage/frequency power, but
  it costs prefill and eventually decode once the SM stops feeding memory fast
  enough. NVIDIA's inference guidance makes the memory/compute distinction
  explicit: <https://developer.nvidia.com/blog/mastering-llm-techniques-inference-optimization/>.
- GPU power scales roughly with `V²f` plus leakage; real V/f curves are stepwise,
  so fit `P = P0 + k f^a` with `a` in roughly 1–3 rather than assuming 3. See
  <https://arxiv.org/abs/2006.12176> and
  <https://arxiv.org/abs/1610.01784>.
- `-lgc` sets a ceiling and leaves DVFS below it. `-pl` does not work on GB10;
  power-limit fields are N/A. `nvidia-smi` options:
  <https://docs.nvidia.com/deploy/nvidia-smi/index.html>.
- The lock is driver state only: a reboot or driver reload clears it, and there
  is no readback getter (<https://docs.nvidia.com/deploy/nvml-api/latest/api/group__nvmlDeviceCommands.html>).
- Community A/B results converge on a knee, not the minimum. One two-Spark vLLM
  A/B reported ~1,900 MHz retaining most two-stream decode and prefill while
  cutting run energy materially, and 1,600 MHz using more energy than 1,700:
  <https://github.com/evanwtf/local-llm/issues/1319>. A second fleet reported a
  ~2,200 MHz knee with lower peak power and temperature:
  <https://github.com/agjs/gb10-clock-cap>. These are priors, not vendor claims.

## What Star Gate can measure today

| Quantity | Source | Boundary |
|---|---|---|
| Decode tokens/s, per request or solo | completed-request histograms (`request_decode_time_seconds`, `request_generation_tokens`) | Completed requests only; per-request timer includes interleaving stalls |
| Prefill tokens/s | completed-request histogram (`request_prefill_*`) | Cached prompt tokens excluded |
| SM clock | `clocks.current.sm` every 10 s | Current value; no cap readback |
| Power | `module.power.draw.instant` or `power.draw` every 10 s | Compute-module or GPU rail, not wall |
| Temperature | GPU + ACPI zones once per minute | ACPI is a board zone, not a CPU package |
| Throttle flags | `clocks_event_reasons.*` once per minute | A `-lgc` cap sets no such flag |
| Active cap record | Star Gate's echo-confirmed receipt | Not proof of current driver state |

Not measurable with the current adapter: memory clock, ambient temperature, wall
power, per-request energy, fan state, and whether another process changed the
cap. Do not infer those.

## Metric definition

For one machine and one cap level, with a fixed workload:

```text
E_active  = ∫ P(t) dt over the measured interval      (trapezoidal, gaps > 60 s break)
J/token   = E_active / generated_tokens              (decode)
tokens/J  = generated_tokens / E_active
```

Keep decode and prefill separate. Report the power scope on every number. Never
substitute TDP, a configured cap or GPU-only power for whole-device energy.
Wall or system power is preferred when available; otherwise label the result as
GPU-rail or module efficiency and do not compare it with a different scope.

## Workload discipline

One causal variable per experiment. Hold constant: model, quantization, build,
TP topology, prompt set, output length (`ignore_eos`), temperature 0,
concurrency, prefix-cache state, starting temperature and queue continuity.
Continuous load matters because idle gaps let the GPU cool and boost, inflating
throughput (<https://docs.nvidia.com/deeplearning/tensorrt/10.x.x/performance/hw-sw-environment.html>).
Record base commit, exact commands, every run and the conclusion; keep
unfavorable runs.

## Phase 0 — read-only recommender (implementable now)

No hardware mutation. Per enrolled machine:

1. Build a 6-hour window of completed decode and prefill intervals (the fleet
   speed reader already stores them) joined to the 10-second power and clock
   series.
2. Compute total generated tokens, computed prompt tokens, summed phase seconds,
   `E_active`, `J/token`, `tokens/s` and the effective clock distribution.
3. Only if the window has at least 30 minutes of measured power and a single
   power scope, publish a table row:
   `machine · cap record · effective MHz (p50/p90) · decode t/s · prefill t/s ·
   W · J/token · coverage`.
4. Otherwise publish **insufficient evidence** with the missing reason. Never
   extrapolate a daily total from a short window.

The first useful output is a ranked efficiency table, not a recommendation to
change a clock. It lets an operator see whether a ring is already running above
or below the knee.

## Phase 1 — explicit sweep

An operator selects one machine, a workload and a cap set such as
`[uncapped, 2200, 1900, 1700]`. Each step has a dwell long enough for thermal
steady state (at least 10 minutes and at least 300 completed requests), then a
reset in `finally` semantics even if the run fails. Use the existing per-machine
cooldown, receipts and echo check. One machine at a time; never sweep a serving
ring unless it is explicitly authorized.

Accept a cap level only when:

- decode speed loss ≤ the operator's budget (for example 5%);
- prefill and queue delay remain acceptable for the workload;
- the thermal margin to the critical trip stays above the configured floor;
- measured power coverage is adequate and the scope did not change;
- the result repeats in a second dwell.

## Phase 2 — constrained optimizer (only after Phase 1 evidence)

Model, per machine and workload class:

```text
P(f)            = P0 + k f^a                     # fit measured steady-state windows
R_decode(f)     = min(R_mem, c_d f)              # plateau then compute-bound
R_prefill(f)    = c_p f                          # roughly proportional
efficiency(f)   = R(f) / P(f)
```

Preferred search is a safe online hill-climb over a small ordered set of caps:

```text
state: current cap c, best efficiency e*, consecutive violations
every window (>= 10 min, same workload class):
  if evidence insufficient: keep c, do nothing
  measure efficiency and decode/prefill loss at c
  if decode loss > budget or thermal margin < floor or load changed:
      step back toward the last safe cap (or reset); stop after one step
  else propose the adjacent lower cap only; require two confirmations
      before moving again
  never change more than one machine or one step at a time
  persist every step as an experiment receipt; reset is manual or explicit
```

Do not use a naive "lowest clock" rule: below the knee, fixed power and longer
runtime make J/token worse, and prefill-heavy traffic pays the full compute cost.

## Guardrails

- No automatic cap changes from page load, restart, boot or recovery.
- One writer per host; a stale receipt is marked stale on a driver/boot change,
  not silently trusted.
- Cooldown and single-flight per machine; no retry loop.
- Revert is `-rgc`, never a reboot. A wedged low-clock state needs AC power
  drain, not automation.
- Stamp every benchmark row with the cap record and effective clock; otherwise
  capped and uncapped rows are indistinguishable.
- Store aggregates only; no prompts, responses or request identifiers.

## Promotion

A cap becomes a baseline only through a dated promotion record with the
workload, the repeated runs, the error bars and the revert command, matching the
repository's experiment discipline. A dashboard trend is evidence to investigate,
not a promotion.

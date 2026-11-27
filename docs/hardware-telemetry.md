# Optional hardware telemetry

DSG can observe a small, low-rate hardware schema without changing DS4. This
feeds the compact per-server **RAM / GPU / POWER** strips and, when every current
server has sufficiently dense whole-device measurements, the fleet pulse's
estimated kWh and tokens/kWh.

The telemetry adapter is off until it is explicitly configured in the ignored
private `config.local.json`. Observation itself grants no routing, restart,
recovery, shell or model-setting power. A separate, explicitly enrolled
[GPU clock ceiling](#gpu-clock-ceiling-opt-in) can run one fixed command; it is
never enabled by hardware telemetry. Activating or changing observation needs
only a dashboard reload; the gateway core and DS4 servers do not need a restart.

## Operational measurements

Hardware collection feeds the dashboard, measured energy and performance
evidence. The former model-feature snapshot bridge has been removed.

The Servers machine cards show the hottest zone as the large reading, the
current SM/GPU clock, measured power with its scope, GPU temperature and
accelerator activity, plus a 15-minute clock sparkline. The Rings temperature
cards add the same clock and power tiles to the 24-hour GPU/CPU trend, so a
frequency change or a thermal trend is visible without opening another view.
Every value keeps its scope; GPU-only power is explicitly not energy.

## DGX Spark / NVIDIA Linux

An enrolled worker with an existing, host-key-verified `ssh` alias can use the
built-in NVIDIA Linux adapter:

```json
"hardware_telemetry": {
  "enabled": true,
  "interval_ms": 10000,
  "workers": {
    "spark1": { "adapter": "nvidia-linux" },
    "spark2": { "adapter": "nvidia-linux" }
  }
}
```

The base adapter opens a persistent batch-mode SSH observer and runs one fixed,
repository-owned command. Configuration cannot supply a command or SSH option.
It samples:

- `MemTotal` and `MemAvailable` from `/proc/meminfo`, labelled **unified host
  memory** rather than GPU RAM;
- root filesystem free and total space from `df -Pk /`, labelled `DISK` on
  machine cards (amber below `25 GiB`, red below `10 GiB`);
- `utilization.gpu`, labelled as the share of the sample period with GPU kernels
  executing;
- the current SM clock where supported;
- `module.power.draw.instant` where supported, labelled **compute module** power.

DSG deliberately does not use `nvidia-smi` framebuffer memory on DGX Spark as a
stand-in for unified memory: NVIDIA documents that reading as unsupported on
Spark in its [known issues](https://docs.nvidia.com/dgx/dgx-spark/known-issues.html).
For energy totals it does not substitute GPU-only power or TDP for module power.
GPU-only measurements can still be displayed with their narrower scope. See the
official [`nvidia-smi` field definitions](https://docs.nvidia.com/deploy/nvidia-smi/index.html).
Unsupported fields stay unknown. The observer uses a bounded line buffer, a
no-sample watchdog and reconnect delay. It does not invoke DS4 or touch its
service.

A second fixed read-only observer queries GPU temperature and the driver's
hardware/software thermal-slowdown flags once per minute. This preserves the
existing RAM/GPU/power/clock command and cadence. Temperature has independent
freshness (120 seconds) and a bounded 15-minute live history; a separate 24-hour
history backs the click-through charts. Neither refreshes stale power. Unsupported temperature or flags remain unknown. Closing or removing a
worker closes both observers. The compact temperature control opens sensor,
time and throttling evidence; temperature alone does not establish a cooling
fault. Compare GPU temperature, activity and clock under similar load; ambient
conditions and CPU temperatures cannot be assumed equivalent.

### Missing power despite working GPU and RAM readings

A supported query name does not guarantee a measurement: a driver can return
`[N/A]` for both module power fields while reporting utilization and clocks.
The narrower `power.draw` GPU reading is not interchangeable with module or
wall power. The adapter now uses it when module power is unavailable, explicitly
labelled **GPU only** and excluded from fleet kWh. If both are unavailable, power
stays unknown. RAM/GPU/clock charts can work while energy remains unavailable. Check the exact query
result before treating a blank power chart as a stopped collector. Do not use a
configured power limit or TDP as if it were a measured draw.

## Generic local JSONL adapter

### Built-in unprivileged Mac adapter

For a model server running on the **same Mac as the dashboard**, explicitly enroll
`"worker-a": { "adapter": "macos-local" }` in the workers map. It reads host
occupied RAM (`total memory − free memory`, including reclaimable caches) and
the single AGX driver's reported device-utilization percentage. RAM occupancy is
not memory pressure, and GPU activity is not request attribution. Missing or
ambiguous driver readings remain unknown. A fixed, unprivileged AppleSMC helper
reads system-total power (`PSTR`), one GPU temperature (`Tf14`) and one CPU
temperature (`Tf04`). It accepts only supported finite sensor values; missing keys
and zero sentinel values remain unknown. These sensor identities follow the
[Stats sensor definitions](https://github.com/exelban/stats/blob/master/Modules/Sensors/values.swift);
they are not a utility-meter calibration or a CPU/GPU package average.
The helper uses the existing Command Line Tools Python interpreter; no installation
prompt, sudo, powermetrics or SMC write operation is used. Missing interpreter or
SMC access leaves power/temperature unknown while RAM/GPU queries continue.
It does not estimate clocks or modify DS4. SSH-backed workers are rejected rather
than mistakenly assigned the dashboard host's readings. Queries are asynchronous,
bounded to four seconds each (4 MiB for AGX, 16 KiB for SMC), and polling calls never overlap. Closing the observer cancels its
pending query. Unsupported platforms remain explicitly unavailable.

### Existing numerical-file producer

For a Mac, external wall-power meter, or another platform-specific collector,
DSG can tail an already-existing local JSONL file:

```json
"hardware_telemetry": {
  "enabled": true,
  "interval_ms": 10000,
  "workers": {
    "worker-a": {
      "adapter": "jsonl-file",
      "path": "./runtime/hardware/worker-a.jsonl"
    }
  }
}
```

Each line is one numerical sample. Omit anything the producer cannot measure:

```json
{"time":1788523200000,"memory_used_bytes":103079215104,"memory_total_bytes":206158430208,"memory_scope":"host_unified","accelerator_activity_pct":61,"accelerator_scope":"accelerator","power_watts":74.2,"power_scope":"system","clock_mhz":1180,"clock_scope":"accelerator"}
```

Allowed scopes are:

- memory: `host` or `host_unified`;
- activity: `gpu_kernel_time` or `accelerator`;
- power: `compute_module`, `system`, or `gpu_only` (display only, excluded from fleet energy);
- clock: `sm` or `accelerator`.

DSG does not ship or silently launch a privileged macOS power collector. A
producer is a separate, deliberate operator enrollment. The file must be a
readable regular file, not a symlink. Reads, partial lines, sample history and
field ranges are bounded. Unknown keys and raw text are discarded; the file path
and source rows never enter status, diagnostics, the dashboard briefing or saved
metrics.

## ACPI thermal zones

The `nvidia-linux` adapter also reads the kernel ACPI thermal zones
(`/sys/class/thermal/thermal_zone*/{type,temp,trip_point_0_type,trip_point_0_temp}`)
on the same read-only SSH sample as the GPU temperature. Only `acpitz` zones with
a `critical` trip point are accepted. The `acpitz` label is treated as a generic
ACPI/board sensor, not as a labelled CPU package.

The Rings tab shows the hottest zone, its critical trip point and the remaining
margin. It warns only when the margin is 5 °C or less. If the kernel does not
expose a critical trip, the sample is shown as **limit unknown** and is not
treated as a warning. On the Sparks, every `acpitz` zone exposes one `critical`
trip at 104.8 °C; no lower passive or hot trip is exposed. That is the only hard
threshold we can prove, and it is not a labelled CPU package limit. The adapter
never changes fan control, scheduling or the watchdog.

## GPU clock ceiling (opt-in)

DGX Spark / GB10 accepts `nvidia-smi -lgc 0,<MHz>` as a **ceiling**, not a
fixed clock; DVFS still scales below it. This is observed working on GB10 but is
not documented by NVIDIA for DGX Spark, and the part exposes no power-limit
control (`-pl` fields report N/A). Treat it as an unsupported-but-available
mechanism.

The control is off unless both the dashboard's operator controls and the
private `clock_control` block are enabled. Enrolling a machine is explicit; no
worker or ring is enrolled automatically:

```json
"clock_control": {
  "enabled": true,
  "min_mhz": 300,
  "max_mhz": 2400,
  "cooldown_seconds": 60,
  "workers": {
    "spark1": { "ssh": "Spark1-lan", "max_mhz": 2400 },
    "spark2": { "ssh": "Spark2-lan", "max_mhz": 2400 }
  }
}
```

`min_mhz`, `max_mhz`, `cooldown_seconds` and `timeout_ms` are validated
integers. `workers` is the allowlist: the machine id shown in the hardware
panel, a host-key-verified SSH alias, and an optional per-machine maximum. No
command text, shell fragment or SSH option can come from configuration.

### Privilege

`-lgc` and `-rgc` require root. Install a narrowly scoped sudoers rule for the
dashboard user, or a fixed wrapper that validates the numeric argument and
execs `nvidia-smi`. Example rule:

```sudoers
# /etc/sudoers.d/dsg-gpu-clock   (root:root 0440)
dsg ALL=(root) NOPASSWD: /usr/bin/nvidia-smi -lgc *, /usr/bin/nvidia-smi -rgc *
```

Star Gate validates the integer against the enrolled range before it builds the
fixed argv. A wrapper is preferred because sudoers cannot range-check. A policy
that returns `sudo: a password is required` is reported as `sudo_required`; it
is not retried in a loop.

### What the UI does

The Rings tab has a **GPU clock ceiling** panel with one control per ring. It
applies one cap to every enrolled machine in that ring: number, `Set ring`,
`Reset ring`, and the last DSG record for each member. The machine cards show the
per-machine record read-only; they do not carry a separate input.

Set runs `sudo -n /usr/bin/nvidia-smi -lgc 0,<cap> -i 0` on each member; Reset
runs `sudo -n /usr/bin/nvidia-smi -rgc -i 0`. Both are confirmed before they run.
The whole ring is preflighted first: the action is refused before any command if
a member is unenrolled, outside its enrolled range, inside the per-machine
cooldown, or already changing. The commands then run concurrently, so the ring
does not sit for seconds with three different ceilings. A transport failure
still produces a partial result, reported machine by machine; Star Gate does not
roll a partial change back automatically.

Reset is available even when Star Gate has no applied record, so it can clear a
cap set outside Star Gate. Success requires exit zero **and** the driver echo
containing `gpuClkMax <cap>`. Exit zero without that echo is `unconfirmed`,
never `applied`. A failed action keeps the previous record and surfaces a reason:
`sudo_required`, `permission_denied`, `driver_rejected`, `timeout` or `failed`.
Each terminal receipt is saved under `runtime/genie/clock-actions/` (mode
`0600`) with worker id, action, requested/applied MHz, times and reason. No
command output beyond the parsed echo is stored.

### Limits you must not paper over

- **No readback exists.** NVML exposes no getter for the locked range. The
  displayed `applied` cap is Star Gate's own echo-confirmed record. A reboot, a
  driver reload, a `nvidia-persistenced` restart or another writer clears or
  changes it without any signal Star Gate can read.
- **Effective clock is the only enforcement evidence.** GB10 commonly lands
  slightly below the cap (for example 2,200 → 2,184 MHz). Compare the measured
  SM clock under sustained load; do not require equality, and do not call a
  cap "throttling" (`-lgc` sets no throttle-reason bit).
- **Host-global, last writer wins.** Two dashboards or an external cap tool can
  disagree. Treat one writer per host as the rule.
- **A ring action does not drain or pause.** Running inference stays where it is,
  and a partial failure can leave the ring at mixed ceilings until the operator
  retries or resets. On a TP ring, treat a cap change as an explicit maintenance
  action, not a background tweak.
- **Never auto-apply.** A cap changes thermal posture and latency; it is only
  an explicit operator action. There is no control loop, no automatic
  re-application and no retry storm.
- **Reset is `-rgc`.** If a machine is wedged at an abnormally low clock with
  no throttle reason, `-rgc` may not recover it; the documented community
  remedy is an AC power drain, not a reboot. Star Gate does not reboot a host
  as rollback.
- **No restart is needed on a live vLLM server**, and CUDA graphs describe
  launches rather than clocks. Avoid applying during the first seconds of a
  server start while graphs are still being captured.
- **Power is not wall power.** `GPU` and `compute module` readings remain
  narrower than system draw; the token/energy plan in
  [`clock-efficiency.md`](clock-efficiency.md) uses the same scopes.

Community measurements place the useful knee around 1,800–2,200 MHz for
decode-heavy work: single-stream decode changes little while prefill and energy
change materially. Use that as a prior to test, never as a spec. See
[`clock-efficiency.md`](clock-efficiency.md) for the measurement and algorithm
plan.

## Temperature history

The Rings homepage reuses the compact machine cards from the Servers tab: hot
GPU and CPU/board readings, current clock, power and activity. It no longer
draws a separate dense 24-hour chart. Clicking a card opens the read-only history
dialog with 1-hour, 6-hour and 24-hour windows. Both tabs render the same
summary and share that dialog. The source is the same thermal observer; no new
SSH command, inference call or control path is added.

Cards are ordered and grouped by ring, with a ring-coloured edge and label.
Machines not mapped into a ring stay neutral.

- One point per machine per minute, keeping the hottest reading from each sensor
  in that minute. The UI labels it **one-minute peak**; it is not an average.
- The chart draws the GPU sensor and the highest ACPI/board zone separately. The
  board chart says how many zones it is reducing; it does not call the ACPI zone a
  CPU package.
- A dashed line marks the kernel's critical trip point when the sensor reports
  one. If it does not, the chart says **kernel critical trip not reported** and
  makes no heat judgement. There is no invented normal band.
- Gaps longer than five minutes break the line. Missing samples are not
  interpolated, and a stale machine keeps its old history visible with the age
  stated.
- The history is bounded to 24 hours and persisted in the ignored private
  `runtime/dashboard/temperature-history.json` (mode `0600`). It stores only node
  IDs, timestamps, allowlisted sensor names/scopes, temperatures, critical trips
  and thermal flags. Paths, SSH aliases, raw command output and prompts never
  enter it.
- The local read-only routes are
  `GET /api/hardware/<machine>/temperature?hours=1|6|24` for one machine and
  `GET /api/hardware/temperatures?hours=1|6|24` for the homepage summary. The
  bulk route returns one hottest value per scope per bucket (one minute for 1h,
  five minutes for 6h, fifteen minutes for 24h) and only node IDs, scopes,
  timestamps, temperatures and critical trips. Neither route accepts other
  parameters; both are available only on the loopback dashboard.

The machine card itself shows the hottest ACPI/CPU sensor and its margin to the
kernel critical trip, not a generic 75/85 °C band. It turns critical only within
5 °C of that trip; without a critical trip it stays neutral and says **limit
unknown**. The GPU temperature remains in the card tooltip and in the history
dialog. Apple machines keep macOS's own thermal verdict because Apple publishes
no numeric throttle temperature.

## Honest energy boundary

Only `compute_module` and `system` watts are integrated. Samples more than one
minute apart are never bridged. DSG extrapolates a selected 1h/12h/24h fleet
total only after every current registered server has at least 80% measured power
coverage. Until then the UI says **energy awaiting power data**. This favors an
honest unknown over a visually satisfying but incomplete electricity estimate.

Run `npm run doctor` after editing configuration. It validates the adapter map
without connecting to any server, and warns about missing workers, SSH transports
or local files. Unit and browser fixtures cover partial/missing fields, stale
samples, path and route privacy, fixed SSH arguments, whole-device power scopes
and the compact UI.

## Source validation

The Mac adapter was directly exercised with three real samples 15 seconds apart:
172.35, 172.10 and 173.64 W, each collected in 27–43 ms while retaining RAM and GPU
activity. GPU sensor readings were 67.20–69.02 °C and CPU readings 62.41–65.47 °C.
The measured 30.075-second interval integrated to 0.001441509 kWh, agreeing with
an independent trapezoidal calculation to floating-point rounding. This short
check correctly produced no full-hour estimate. It validates local collection;
it does not demonstrate production enrollment or a restarted dashboard. No DS4
process, model setting or cache was changed for this check.

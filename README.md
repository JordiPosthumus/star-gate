# Star Gate

**The continuity, routing, and operations companion for [Christopher Owen's `spark-ds41f`](https://github.com/christopherowen/spark-ds41f).**

[Christopher Owen's `spark-ds41f`](https://github.com/christopherowen/spark-ds41f)
is the backend that empowers all of this: the custom vLLM and kernel build,
TP3/TP4 DGX Spark ring topologies, KV/context tuning, site profiles, and
disciplined promotion benchmarks that make DeepSeek-V4.1-Flash fly on local
Spark rings. Star Gate does none of that engine work — it exists purely to make
running Christopher's rings effortless day-to-day.

**Star Gate** (repo and code still use **DSG** internally) is a zero-dependency
Node.js companion built specifically to sit in front of one or more `spark-ds41f`
rings. It gives your coding agents and clients one stable OpenAI-compatible
endpoint (`http://127.0.0.1:30000/v1`), recipe-aware placement across rings,
zero-drop planned gateway restarts, and a live Rings console that understands a
TP3 triangle or TP4 ring as one serving unit.

<img src="ds4-gateway/ui/logo.svg" alt="Star Gate logo" width="200">

[MIT licensed](LICENSE) · Created by [Jordi Posthumus](https://github.com/JordiPosthumus) · Built for [`christopherowen/spark-ds41f`](https://github.com/christopherowen/spark-ds41f) (Apache 2.0).

> **Status: early, single-maintainer, and honest about it.** This started as a
> home-cluster tool for running multiple `spark-ds41f` rings side by side and is
> shared because it may help others running Christopher's recipe. Read
> [Caveats](#caveats) before you rely on it.

## Built to pair with `spark-ds41f`

Star Gate is a **companion** to [`spark-ds41f`](https://github.com/christopherowen/spark-ds41f),
never a fork or replacement. The ownership boundary is strict:

| Repository | Owns |
| --- | --- |
| [`christopherowen/spark-ds41f`](https://github.com/christopherowen/spark-ds41f) | Model image, vLLM & kernel builds, TP3/TP4 ring topology, context/KV sizing, startup/stop procedures, site profiles, and promotion benchmarks. |
| **Star Gate** | Stable client endpoint, durable conversation affinity, recipe-aware ring placement, KV & LongChat admission, the Continuity Door, live Rings console, watchdog visibility, and planned ring media transitions. |

Because Star Gate assumes `spark-ds41f` rings on the backend rather than
treating every server as an opaque black box, it can exploit the recipe's real
serving behavior:

- **Fast-decode `c < 2` protection.** Routes fresh sessions and overflow onto an
  idle ring before stacking a second concurrent turn onto a busy ring, keeping
  active coding streams on the fast part of the decode curve.
- **Two-tier prompt-prefix soft affinity.** Keyless requests and brand-new
  coding sessions sharing a workspace harness/system+tools prefix land on the
  ring with the warmest KV prefix cache — without overriding busy-ring
  protection.
- **vLLM KV gate + warm short-delta LongChat fast path.** Reads vLLM `/metrics`
  KV occupancy directly, caps concurrent cold heavy prompts (`≥ 64K` tokens) per
  ring, lets warm short-delta follow-up turns (`≤ 6,144` new tokens) bypass
  heavy slots, and opportunistically re-homes compacted conversations onto a
  quieter ring.
- **Conversation transplants.** When load skews across rings over an hour,
  safely moves eligible sticky sessions at turn boundaries and verifies
  cache-hit / latency payback before continuing.
- **Ring-native console.** Treats each TP3 triangle or TP4 ring as a single
  serving unit: live 1-second decode/prefill pulse, zoomable 2m/15m admission
  slot timelines, prompt-length prefill profiles, real DGX Spark ACPI trip-point
  thermal margins, GPU clock ceilings, per-node root disk headroom, and
  alignment against the recipe's nominal configuration.

Star Gate never silently edits your `spark-ds41f` image, kernel, context, or
service state. Read [Star Gate and spark-ds41f](docs/spark-ds41f.md) for the
full contract, credits, and shared experiment discipline.

## What else it does

- **One stable endpoint (`http://127.0.0.1:30000/v1`).** Clients talk to one
  address and one API key across all your rings.
- **Continuity Door.** A tiny front proxy holds new requests while the gateway
  core restarts, then forwards each held request exactly once — making planned
  gateway upgrades uneventful without restarting your rings.
- **Honest queues & zero silent replay.** Per-ring FIFO admission, explicit
  priority classes, ordered conversation turns, safe pre-dispatch handovers, and
  no automatic replay after ambiguous upstream failures.
- **Scoped agent access.** A versioned local Unix-socket API plus `agents.sh`
  lets a coding agent drain a named ring, do authorized work, and release only
  its own hold.
- **Standard OpenAI-compatible HTTP.** While `spark-ds41f` is the first-class
  target (and the only recipe the Rings console models), Star Gate still
  forwards cleanly to other OpenAI-compatible vLLM/SGLang servers if you add one
  alongside your rings.

## What it does not do

- It does not ship model weights, build vLLM/kernels, or replace `spark-ds41f`.
- It does not move KV caches between rings or promise cache hits.
- It does not replay requests after an ambiguous upstream failure.
- It is not a multi-tenant auth boundary, a scheduler for untrusted users, or a
  benchmark suite.
- It does not make a slow or broken backend fast. It protects the recipe's speed
  and makes the fleet legible.

## Caveats

1. **Single-operator origin.** Assumes one trusted operator who owns the Sparks,
   SSH keys, and config. There is no user model, no roles, and no isolation
   between clients beyond the shared API key.
2. **Built around `spark-ds41f`.** Tested primarily against DeepSeek-V4.1-Flash
   TP3/TP4 rings running Christopher Owen's recipe. Other OpenAI-compatible
   servers are best-effort.
3. **Tests are fixtures, not benchmarks.** `npm test` drives local HTTP fixtures
   and temporary state. It proves gateway protocol and routing behavior, not GPU
   throughput or soak stability. Follow `spark-ds41f` for promotion benchmarks.
4. **Configuration is private JSON, not a frozen public API.** Field names can
   evolve between revisions. Pin a commit if you need reproducibility.
5. **macOS service helpers; Linux works natively.** The gateway, door, and
   dashboard run anywhere Node 22.22.2+ runs; the `launchd` convenience scripts
   target macOS, while Linux hosts run under systemd or foreground processes.
6. **Documentation is uneven.** This README,
   [docs/spark-ds41f.md](docs/spark-ds41f.md), and
   [docs/simplified-system.md](docs/simplified-system.md) are the best current
   map; historical notes live in [`docs/archive/`](docs/archive/README.md).
7. **No warranty.** MIT licensed, provided as-is. You are the operator.

## Requirements

- **Node.js 22.22.2+** — zero runtime dependencies (Node standard library only;
  nothing to `npm install`).
- One or more running [`spark-ds41f`](https://github.com/christopherowen/spark-ds41f)
  rings (or another OpenAI-compatible model server).
- Host-key-verified SSH aliases to your Spark heads (used for tunnels, opt-in
  hardware/thermal/disk telemetry, and opt-in GPU clock caps).

## Already running `spark-ds41f`? Quick start

```sh
git clone https://github.com/JordiPosthumus/star-gate.git ~/DSG
cd ~/DSG
npm run setup -- --controls     # writes an ignored, mode-0600 config.local.json
npm run hooks:install           # optional: staged-file privacy + identity hook
cp examples/rings.example.json runtime/rings.json   # edit with your ring heads, SSH aliases & recipe nominals
npm run doctor                  # read-only checks; no inference, no SSH
npm start                       # gateway core (:30001)
# in another terminal, same checkout:
npm run door                    # Continuity Door (:30000, client-facing)
# and a third:
npm run ui                      # dashboard on http://127.0.0.1:30010
```

Then open `http://127.0.0.1:30010`, expand **Manage servers** in **Servers**,
register each ring's tunnel/endpoint, run the compatibility check, and enable
routing. Newly registered rings stay **paused** until you explicitly enable
them.

Want to inspect the UI without connecting a fleet? Run the synthetic demo:

```sh
npm run ui:demo                 # synthetic dashboard on http://127.0.0.1:30011
```

All screenshots below come from that synthetic demo, never a live cluster.

![Star Gate dashboard with synthetic telemetry](docs/images/dashboard-overview.png)

<details>
<summary>More synthetic views: evidence, activity, server management</summary>

![Synthetic evidence view](docs/images/dashboard-analytics.png)

![Synthetic continuity and request history](docs/images/dashboard-activity.png)

![Synthetic server management](docs/images/worker-management.png)

</details>

## How it fits together

```text
client ──▶ Continuity Door (:30000) ──▶ Gateway core (:30001) ──▶ spark-ds41f rings
                                          │
                                          ├─ private Unix socket ── operator CLI / agent API
                                          └─ dashboard (:30010) ── loopback, read-only by default
```

Three long-running Node processes:

| Process | Entry point | Job |
| --- | --- | --- |
| Gateway core | `ds4-gateway/gateway.mjs` | Admission, affinity, recipe-aware placement, queues, health, quarantine, control socket |
| Continuity Door | `ds4-gateway/door.mjs` | Stable client port; holds requests across a core restart |
| Dashboard | `ds4-gateway/dashboard.mjs` | Loopback Rings console and JSON views; no inference calls of its own |

The operator surface is a private Unix socket, never a LAN admin port. The
dashboard binds loopback and validates `Host`/`Origin`; server-management
controls stay off unless `ui_worker_management: true`.

## Feature status

| Area | State | Notes |
| --- | --- | --- |
| Request forwarding, SSE passthrough, durable affinity | Stable | Byte-exact forwarding; fixtures cover cancellation and streaming edge cases |
| Recipe-aware placement (`c < 2`, prefix & system+tools affinity) | Stable | Protects `spark-ds41f` fast-decode concurrency and warm prefix reuse |
| Per-ring KV admission gate & LongChat fast path | Stable | Reads vLLM `/metrics`; warm short-delta fast path and compaction re-homing |
| Conversation transplants | Opt-in | Rebalances skewed sticky sessions across rings with payback verification |
| Continuity Door | Stable | Planned zero-drop core restarts without touching running rings |
| Rings console + live telemetry | Stable | 1s live pulse, 2m/15m slot timeline, ACPI thermal margins, clock caps, root disk space |
| Agent API (`agents.sh`) | Stable | Scoped drains; local-account trust boundary |
| Routing v2 measurement guards | Experimental | Rejects implausible lane speeds; flag-gated via `routing_v2_enabled` |
| Generation quarantine + verified readmission | Stable | Requires a real generation probe before returning to service |
| Leased Ring Media Mode (`npm run studio`) | Experimental | Keeps a media ring warm across multi-shot H3 films (T2V/I2V/REF2V + stitcher) and auto-reclaims to `spark-ds41f` on idle, release, or LLM queue pressure |
| LAN sharing + Pi client sync | Opt-in | Optional home-LAN sharing helper |

## Configuration and private files

Everything private lives beside the checkout and is git-ignored:

```text
DSG/
  ds4-gateway/       source
  scripts/           setup, doctor, checks
  docs/              documentation
  examples/          public config & rings.example.json shapes
  config.local.json  PRIVATE: key, endpoints, policy (mode 0600)
  runtime/           PRIVATE: rings.json, affinity state, sockets, logs, evidence
```

`config.local.json` is selected by, in order: an explicit CLI argument,
`DWARF_GATE_CONFIG`, then `./config.local.json`. Relative local paths inside it
resolve against the config file's directory. See
[installation and private runtime](docs/installation.md) for the full contract.

Never commit `config.local.json`, `runtime/`, credentials, logs, model files, or
machine-specific notes. The repository's privacy hook checks staged blobs, but
it is a guardrail, not a proof.

## Security model

Read [SECURITY.md](SECURITY.md) and [docs/publication-policy.md](docs/publication-policy.md).

- Trusted operator, single inference key. Not multi-tenant.
- Loopback by default. Exposing the inference port beyond loopback needs your own
  authentication, TLS and network boundary.
- The dashboard is loopback-only and must not be reverse-proxied publicly.
- The operator socket is local-account authority. A scoped agent credential is an
  accident-prevention and attribution boundary, not a sandbox.
- Diagnostics are sanitized but still sensitive; review before sharing.

## Documentation

Start here:

- [Star Gate and spark-ds41f](docs/spark-ds41f.md) — the recipe pairing, credits, ownership boundary, recipe-aware routing, and shared development pattern.
- [Simplified system overview](docs/simplified-system.md) — what each part does.
- [Ring console](docs/ring-console.md) — the Rings home view: live decode/prefill rates, 2m/15m slot timelines, prompt-length prefill profile, recipe alignment, watchdog coverage, and per-node ACPI/disk/clock evidence.
- [Installation and private runtime](docs/installation.md) — config, paths, services.
- [Continuity Door contract](docs/continuity-door.md) — exactly what is held across core restarts.
- [Per-worker KV admission](docs/kv-admission.md) — formula, fail-open choices, and control API.
- [LongChat admission](docs/long-chat.md) — capping cold long prompts, warm short-delta fast path, and compaction re-homing.
- [Conversation transplants](docs/conversation-transplants.md) — moving the durable home without moving in-flight requests.
- [Queued handover](docs/queued-handover.md) — when waiting work may move.
- [Client continuity](docs/client-continuity.md) — waiting, errors, no replay.
- [Hardware telemetry](docs/hardware-telemetry.md) — Spark NVIDIA/ACPI/disk telemetry, temperature history, and opt-in GPU clock ceilings.
- [Ring watchdog policy](docs/ring-watchdog-policy.md) — deterministic recipe/media/dev/paused restart rules and the last-recipe guard.
- [Ring modes](docs/ring-modes.md) — the plan-only recipe/media/dev/paused transition contract and its guards.
- [Token ledger](docs/token-ledger.md) — observed generated and computed prompt tokens, coverage and exclusions.
- [Agent API](docs/agent-api.md) and [Agent Watch](docs/agent-watch.md).
- [Clock efficiency plan](docs/clock-efficiency.md) — measuring tokens per joule and sweeping GPU clock caps.
- [Worker recovery](docs/worker-recovery.md) and [New backend onboarding](docs/server-setup-guide.md).
- [Roadmap](docs/roadmap.md) — direction, not promises.

Historical notes live in the [archive](docs/archive/README.md).

## For AI agents

See [AGENTS.md](AGENTS.md) for orientation: commands, repo map, invariants,
`spark-ds41f` ownership rules, test procedure, and privacy rules.

## Development

```sh
npm run check          # syntax-check every .mjs and shell script
npm test               # main Node test suite (local fixtures)
npm run continuity:test
npm run data:test
npm run recovery:test  # also runs optional Python recovery adapters
npm run privacy-check  # tracked + working-copy privacy guard
npm run privacy:test
```

The suite needs no network, no GPU, and no real model server. CI runs it on
Linux and macOS. If you change behavior, add a fixture-based regression test;
if you change a guarantee or limitation, update this README.

Contributions: read [CONTRIBUTING.md](CONTRIBUTING.md) and keep the privacy
rules in [docs/publication-policy.md](docs/publication-policy.md).

## Credits

- **[`spark-ds41f`](https://github.com/christopherowen/spark-ds41f)** — the
  DeepSeek-V4.1-Flash recipe, custom vLLM/kernel work, TP3/TP4 ring topology,
  KV/context tuning, baselines, and benchmark discipline — is by
  **[Christopher Owen](https://github.com/christopherowen)** (Apache License 2.0).
  Star Gate is an independent companion built to celebrate and pair cleanly with
  his work; this credit does not imply his endorsement.
- **Star Gate** is by [Jordi Posthumus](https://github.com/JordiPosthumus) (MIT
  License).
- Star Gate coordinates engines; it does not replace them. It grew out of an
  earlier gateway for [DwarfStar / DS4](https://github.com/antirez/ds4) by
  [Salvatore “antirez” Sanfilippo](https://github.com/antirez), and relies on
  the upstream vLLM, DeepSeek, and open-source inference ecosystems. See
  [CREDITS.md](CREDITS.md).

## License

[MIT](LICENSE) © 2026 Jordi Posthumus. Model weights, engine binaries, and
upstream projects keep their own licenses; this repository's license does not
replace their terms.

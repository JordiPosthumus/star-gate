<p align="center">
  <img src="ds4-gateway/ui/logo.svg" alt="Star Gate" width="160">
</p>

<h1 align="center">Star Gate</h1>

<p align="center">
  <strong>Continuity door, recipe-aware router, and Rings console for <a href="https://github.com/christopherowen/spark-ds41f">Christopher Owen's <code>spark-ds41f</code></a>.</strong><br>
  Zero-dependency Node.js companion for running DeepSeek-V4.1-Flash across DGX Spark TP3/TP4 rings.
</p>

<p align="center">
  <a href="LICENSE">MIT License</a> ·
  <a href="docs/spark-ds41f.md">Pairing Contract</a> ·
  <a href="CREDITS.md">Credits</a> ·
  <a href="SECURITY.md">Security</a>
</p>

---

[Christopher Owen's **`spark-ds41f`**](https://github.com/christopherowen/spark-ds41f)
is the backend that powers everything here — the custom vLLM and kernel builds,
TP3/TP4 DGX Spark ring topologies, KV/context tuning, site profiles, and
promotion benchmarks. **Star Gate** does none of that engine work; it sits in
front of one or more `spark-ds41f` rings to give your coding agents one stable
endpoint, recipe-aware multi-ring placement, zero-drop gateway restarts, and a
live Rings console.

```text
clients ──▶ Continuity Door (:30000) ──▶ Gateway Core (:30001) ──▶ spark-ds41f rings
                                           │
                                           ├─ private Unix socket ── workers.sh / agents.sh
                                           ├─ Rings console (:30010, loopback)
                                           └─ Media Studio (:30020, optional leased H3 mode)
```

## What Star Gate adds to `spark-ds41f`

- **Fast-decode `c < 2` protection** — routes new sessions and overflow onto an
  idle ring before stacking a second concurrent turn onto a busy ring, keeping
  interactive coding turns on the fast part of the decode curve.
- **Two-tier prompt-prefix soft affinity** — routes keyless requests and
  brand-new sessions sharing a workspace/system+tools prefix onto the warmest
  ring without overriding busy-ring protection.
- **vLLM KV gate & warm LongChat fast path** — reads vLLM `/metrics` KV
  occupancy directly, caps concurrent cold heavy prompts (`≥ 64K`), lets warm
  short-delta follow-up turns (`≤ 6,144` new tokens) bypass heavy slots, and
  re-homes compacted sessions onto quieter rings.
- **Continuity Door & conversation transplants** — holds incoming client calls
  across planned gateway core restarts (zero drops, no ring restart), and
  optionally rebalances long-lived sticky sessions with cache/latency payback
  verification.
- **Live Rings console** — models each TP3 triangle or TP4 ring as one unit:
  1-second live decode/prefill pulse, zoomable 2m/15m slot timelines,
  prompt-length prefill profiles, real DGX Spark ACPI thermal margins, GPU clock
  ceilings, and per-node root disk headroom.
- **Leased Ring Media Mode (`npm run studio`, experimental)** — borrows one
  ring for warm multi-shot MiniMax H3 video generation (T2V, I2V/last-frame
  chaining, REF2V, `ffmpeg` stitcher) while peer rings keep serving LLM traffic,
  then automatically reclaims the ring back to `spark-ds41f` on release, idle
  timeout, or sustained LLM queue pressure.

## Ownership boundary

| Repository | Owns |
| --- | --- |
| [`christopherowen/spark-ds41f`](https://github.com/christopherowen/spark-ds41f) | Model image, vLLM & kernel builds, TP3/TP4 topology, context/KV sizing, startup/stop procedures, site profiles, promotion benchmarks. |
| **Star Gate** | Stable client endpoint (`:30000`), durable conversation affinity, recipe-aware placement, KV & LongChat admission, Continuity Door, Rings console, scoped agent drains, leased media mode. |

Star Gate reads the recipe as a contract and never silently edits your image,
kernel, context, or service state. See [docs/spark-ds41f.md](docs/spark-ds41f.md).

## Quick start

Requires **Node.js 22.22.2+** (standard library only — nothing to `npm install`)
and one or more running [`spark-ds41f`](https://github.com/christopherowen/spark-ds41f)
rings reachable over host-key-verified SSH.

```sh
git clone https://github.com/JordiPosthumus/star-gate.git ~/DSG
cd ~/DSG
npm run setup -- --controls                        # writes git-ignored, mode-0600 config.local.json
cp examples/rings.example.json runtime/rings.json  # fill in your ring heads, SSH aliases & nominals
npm run doctor                                     # read-only checks (no inference, no SSH)

# Start the three core processes (or ./start-dsg.sh on macOS):
npm start        # gateway core (:30001)
npm run door     # Continuity Door (:30000, client-facing)
npm run ui       # Rings console (http://127.0.0.1:30010)
```

Open `http://127.0.0.1:30010`, expand **Manage servers** under **Servers**, add
each ring endpoint, run the compatibility check, and enable routing.

Want to explore the dashboard without a live fleet?

```sh
npm run ui:demo  # synthetic dashboard on http://127.0.0.1:30011
```

<details>
<summary>Synthetic dashboard screenshots</summary>

![Star Gate overview](docs/images/dashboard-overview.png)
![Routing evidence](docs/images/dashboard-analytics.png)
![Activity and continuity](docs/images/dashboard-activity.png)
![Server management](docs/images/worker-management.png)

</details>

## Boundaries & security

- **Single-operator home-cluster tool.** One trusted operator, one shared API
  key, loopback by default. Never expose the dashboard (`:30010`) or private
  Unix control socket (`runtime/control.sock`) to a public network.
- **No silent replay.** Byte-exact HTTP/SSE forwarding; ambiguous upstream
  failures are reported honestly rather than retried behind your back.
- **Private files stay out of Git.** `config.local.json` and `runtime/` are
  git-ignored; install the staged-file privacy hook with `npm run hooks:install`.
- **Fixture tests, not benchmarks.** `npm test` drives local HTTP fixtures with
  no GPU or network. Follow `spark-ds41f` for promotion benchmarks.
- See [SECURITY.md](SECURITY.md) and [docs/publication-policy.md](docs/publication-policy.md).

## Documentation

- **Start here:** [Star Gate & `spark-ds41f`](docs/spark-ds41f.md) · [System overview](docs/simplified-system.md) · [Installation & runtime](docs/installation.md) · [Ring console](docs/ring-console.md)
- **Routing & admission:** [KV admission](docs/kv-admission.md) · [LongChat fast path](docs/long-chat.md) · [Conversation transplants](docs/conversation-transplants.md) · [Queued handover](docs/queued-handover.md) · [Continuity Door](docs/continuity-door.md)
- **Operations & telemetry:** [Hardware telemetry & clocks](docs/hardware-telemetry.md) · [Ring watchdog policy](docs/ring-watchdog-policy.md) · [Ring modes](docs/ring-modes.md) · [Token ledger](docs/token-ledger.md) · [Agent API](docs/agent-api.md)
- **Contributors & agents:** [AGENTS.md](AGENTS.md) · [CONTRIBUTING.md](CONTRIBUTING.md) · [Roadmap](docs/roadmap.md) · [Archive](docs/archive/README.md)

## Development

```sh
npm run check            # JS & shell syntax
npm test                 # main Node fixture suite
npm run continuity:test  # Continuity Door & client behavior
npm run data:test        # telemetry & ledger math
npm run recovery:test    # Node + Python recovery adapters
npm run privacy-check    # tracked + working-copy privacy guard
```

## Credits & license

- **[`spark-ds41f`](https://github.com/christopherowen/spark-ds41f)** is by
  **[Christopher Owen](https://github.com/christopherowen)** (Apache License 2.0).
  Star Gate is an independent companion built to pair with his recipe; this
  credit does not imply his endorsement.
- **Star Gate** is created by [Jordi Posthumus](https://github.com/JordiPosthumus)
  under the [MIT License](LICENSE). It grew out of an earlier gateway for
  [DwarfStar (`antirez/ds4`)](https://github.com/antirez/ds4) by
  [Salvatore “antirez” Sanfilippo](https://github.com/antirez) and relies on the
  upstream vLLM and DeepSeek ecosystems. See [CREDITS.md](CREDITS.md).

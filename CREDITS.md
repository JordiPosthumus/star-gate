# Star Gate credits

## Christopher Owen and `spark-ds41f`

Star Gate exists to pair with **[Christopher Owen](https://github.com/christopherowen)'s
[`spark-ds41f`](https://github.com/christopherowen/spark-ds41f)** recipe for
DeepSeek-V4.1-Flash on NVIDIA DGX Spark TP3 and TP4 rings.

The real inference performance — custom vLLM and CUDA/kernel builds, TP3
triangle and TP4 ring topology, KV cache and context sizing, container startup
and stop discipline, site profiles, and rigorous promotion benchmarks — is
Christopher's work. Star Gate sits in front of those rings to add one stable
endpoint, durable conversation affinity, recipe-aware routing, admission
guards, the Continuity Door, and a ring-native dashboard.

If Star Gate helps you run `spark-ds41f` rings smoothly, please visit
[`christopherowen/spark-ds41f`](https://github.com/christopherowen/spark-ds41f),
read his benchmark and experiment records, and direct credit for the serving
speed and engine engineering to his repository:

- [`spark-ds41f` repository & README](https://github.com/christopherowen/spark-ds41f)
- [`spark-ds41f` working discipline (`AGENTS.md`)](https://github.com/christopherowen/spark-ds41f/blob/main/AGENTS.md)
- [How Star Gate pairs with `spark-ds41f`](docs/spark-ds41f.md)

`spark-ds41f` is licensed under the Apache License 2.0. Star Gate is an
independent companion; linking to or crediting `spark-ds41f` does not imply
Christopher's endorsement or that Star Gate is part of his repository.

## Upstream inference engines and models

- **[vLLM](https://github.com/vllm-project/vllm)** and its contributors provide
  the serving engine, paged KV cache, prefix caching, and Prometheus telemetry
  that `spark-ds41f` builds on and Star Gate observes.
- **Model authors (DeepSeek and others)** create the underlying models and
  weights. A gateway coordinates requests and observes metrics; it never claims
  credit for model quality or engine kernels.

## Historical origins: Salvatore “antirez” Sanfilippo and DwarfStar (`ds4`)

Star Gate began as a gateway around
**[Salvatore “antirez” Sanfilippo](https://github.com/antirez)**'s
**[DwarfStar (`antirez/ds4`)](https://github.com/antirez/ds4)** project (which
in turn credits **Georgi Gerganov, [llama.cpp](https://github.com/ggml-org/llama.cpp),
and GGML**). That early work shaped Star Gate's zero-dependency philosophy,
byte-exact forwarding contract, and respect for honest local measurement — and
explains why the internal folder name is still `ds4-gateway/`.

Thank you, Salvatore, for building and sharing DS4 in the open and encouraging
people to understand and adapt their local systems.

## Community contributors

- **[`@urbanarson`](https://github.com/urbanarson)** — Designed and contributed the
  opt-in **Serve Dashboard on Local Network** architecture for headless gateway
  hosts (persisted `0600` toggle with corrupt-state protection, `api_key` hard
  gate, generalized DNS-rebinding `Host:` fence restricted strictly to physical
  non-tunnel private IPv4 interfaces, scriptless API-key sign-in page, 12-hour
  `HttpOnly; SameSite=Lax` opaque session cookie verified via constant-time
  SHA-256 comparison, and immediate request-time revocation on disable), ported
  into `stargate-rs` (`crates/stargate-core/src/dashboard_lan.rs`). Huge thank
  you for building and sharing such thoughtful security engineering!

## What this repository contributes

Star Gate is created and maintained by
[Jordi Posthumus](https://github.com/JordiPosthumus) and released under the
[MIT License](LICENSE). Retain its copyright and license notice when reusing it.

Star Gate contributes:
- One stable client endpoint with the Continuity Door for zero-drop planned
  gateway restarts.
- Recipe-aware multi-ring placement (fast-decode `c < 2` protection, two-tier
  prompt-prefix & system+tools soft affinity, warm short-delta LongChat fast
  path, compaction re-homing, and conversation transplants).
- Per-ring vLLM KV admission gating, FIFO queues, generation quarantine with
  verified readmission, and scoped agent drains.
- The loopback Rings console, live slot timeline, prompt-length prefill profile,
  token ledger, and opt-in DGX Spark thermal/disk/clock telemetry.

Credit for the serving recipe and inference kernels remains with Christopher
Owen and the upstream engine contributors. Gateway bugs belong in this
repository. No upstream affiliation or endorsement is claimed, and our separate
artwork is replaceable branding, not an upstream mark.

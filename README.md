<p align="center">
  <img src="ui/logo.svg" alt="Star Gate" width="160">
</p>

<h1 align="center">Star Gate (<code>stargate-rs</code> · v2.0)</h1>

<p align="center">
  <strong>Zero-dylib Rust continuity door, multi-persona GB10 physics router, leased Media Studio, and Rings console for <a href="https://github.com/christopherowen/spark-ds41f">Christopher Owen's <code>spark-ds41f</code></a>.</strong>
</p>

<p align="center">
  <a href="LICENSE">MIT License</a> ·
  <a href="docs/spark-ds41f.md">Pairing Contract</a> ·
  <a href="CREDITS.md">Credits</a> ·
  <a href="SECURITY.md">Security</a>
</p>

---

[Christopher Owen's **`spark-ds41f`**](https://github.com/christopherowen/spark-ds41f)
owns the backend inference engine — the custom vLLM and kernel builds, TP3/TP4
DGX Spark ring topologies, KV/context tuning, site profiles, and promotion
benchmarks. **Star Gate** sits in front of one or more `spark-ds41f` rings (or
heterogeneous recipe forks) as two self-contained Rust binaries (`stargate-door`
and `stargate-core`) to provide a single zero-drop client endpoint, silicon-aware
placement, multi-persona pool isolation, elastic media leasing, and a live Rings
console.

```text
clients ──▶ stargate-door (:30000) ──▶ stargate-core (:30001) ──▶ DGX Spark TP4 / TP3 rings
                 │                          │
                 ├─ continuity-door.sock    ├─ control.sock ── workers.sh / agents.sh
                 └─ /testing/v1/* canary    ├─ Rings console (:30010, --enable-dashboard)
                                            └─ Media Studio (:30020, leased H3 + ACE-Step)
```

## Why Star Gate Exists

1. **Across-the-Fleet Continuity (`stargate-door` · `:30000`)**
   - Byte-transparent HTTP/1.1 proxy that never parses or alters inference JSON or SSE chunks.
   - Certifies every error response with `x-dsg-dispatch-state: not_dispatched | unknown | dispatched` — zero silent replay of ambiguous failures.
   - Holds mutating calls and `GET /v1/models` cleanly across core hot-swaps (`POST /hold` → `POST /release` fenced by `if_hold_id` + live `/health` probe).
   - Self-contained native binary (`~10 MB` RSS) with zero Homebrew or Node dynamic library dependencies.

2. **GB10 MoE & Prefix-Cache Physics Router (`stargate-router`)**
   - **Band-0 Fast-Decode Protection:** Protects TP4 (`soft_decode_slots = 4`, `16` cap) and TP3 (`soft_decode_slots = 2`, `8` cap) from crossing the MoE decode cliff unnecessarily while favoring primary TP4 capacity within a `+0.15` normalized load margin.
   - **Two-Tier Pool-Scoped Prefix Affinity:** Conversation (`sys + dev + user[0]`) and shared `sys + tools` SHA-256 fingerprints (`30m` TTL, `1,024` LRU) scoped by `(model_pool, sha256)`.
   - **Exact KV & LongChat Gates:** Charges a flat `1,600` tokens per image part (never counting base64 bytes as tokens), refuses impossible prompts pre-queue (`400 kv_cannot_fit`), caps concurrent cold `>= 64K` prompts, lets `warm_short_delta <= 6,144` follow-up turns bypass heavy admission, and re-homes compacted conversations (`< 0.85x`).
   - **Fast Post-Media Session Transplants:** Pool-isolated sticky-session rebalancing with a `45s` `imbalance_cooldown_ms` (`180s` steady-state `work_share`) so a ring returning from Media Mode or fork testing absorbs active sessions rapidly.

3. **First-Class Multi-Persona Compute Rings (`PoolModel` + `NemoChonkFlash` + Media Mode)**
   - Treats each ring via a compile-time `RingMode` state machine (`ServingLlm`, `Transitioning`, `MediaActive`, `Quarantined`).
   - **Auto-Persona Detection from Live `/v1/models`:**
     - Rings serving `deepseek-v4.1-flash*` join the default `PoolModel` pool (`ds41f-ultra`).
     - A TP3 ring booted on a **`NemoChonk`** recipe fork automatically binds to the isolated `nemochonk-tp3` persona (`joins_default_pool = false`) and publishes **`NemoChonkFlash`**:
       - `PoolModel` traffic never leaks or transplants onto the `NemoChonkFlash` ring.
       - Requests carrying `"model": "NemoChonkFlash"` (OpenAI `/v1/chat/completions`, `/v1/responses`, `/v1/completions`, or native Anthropic `/v1/messages`) or `x-dsg-model: NemoChonkFlash` route strictly to that ring.
       - The Rings console badges heterogeneous rings side-by-side (`tp3-triangle · NemoChonkFlash` alongside `tp4-ring · TinyERC5 Ultra`).

4. **Leased Ring Media Studio (`studio/` & `stargate-studio` · `:30020`)**
   - Leases a secondary ring for warm `MiniMax H3` multi-shot video and `ACE-Step 1.5 XL` music generation (`sampler_mode = "heun"`, sequential `batch_size = 1` seed sweeps, `music-3x` profile, HTTP `206` `Range` clip streaming) while guaranteeing at least one peer ring remains healthy on the LLM recipe.

## Workspace Layout

- `crates/stargate-types` — `Evidence<T>`, `DispatchState`, `ContinuityReceipt`, `RecipePersona`, `RingMode`, wire header constants.
- `crates/stargate-door` — `stargate-door` binary (`:30000` + `continuity-door.sock`).
- `crates/stargate-router` — Multi-pool placement, prefix caches, KV/LongChat gates, request rewriter, dual OpenAI/Anthropic SSE observer, pool-isolated `SessionTransplant`.
- `crates/stargate-studio` — Ring media lease policy, peer-ring guard, ACE-Step/H3 helpers, and `:30020` HTTP router.
- `crates/stargate-core` — `stargate-core` binary (`:30001` core + `control.sock` + `:30010` Rings console + SSH tunnel, vLLM `/metrics`, and `DSG_HW_V3` hardware supervisors).
- `ui/` — Static Rings console frontend served in-memory on `:30010` (loopback by default, with opt-in physical-LAN serving behind API-key sign-in, `HttpOnly` session cookies, same-origin, CSP, and CSRF guards).
- `studio/` — Leased Ring Media Studio SSH execution runner (`MiniMax H3` + `ACE-Step 1.5 XL`).

## Build & Quick Start

```sh
cargo test --workspace
cargo build --release

cp examples/config.json config.local.json
cp examples/rings.example.json runtime/rings.json

# Terminal 1: Core + Rings Console (:30001 + :30010 + runtime/control.sock)
./target/release/stargate-core --config ./config.local.json --enable-dashboard

# Terminal 2: Continuity Door (:30000 + runtime/continuity-door.sock)
./target/release/stargate-door --bind 0.0.0.0:30000 --core 127.0.0.1:30001
```

Operator ring controls over the private Unix socket (`./workers.sh`):

```sh
./workers.sh status
./workers.sh drain ds41f-ring
./workers.sh resume ds41f-ring
./workers.sh persona ds41f-ring nemochonk-tp3
```

## Security & Privacy

- `config.local.json` and `runtime/` remain git-ignored (`0600`).
- Install the staged-file privacy hook before committing: `npm run hooks:install` and verify anytime with `npm run privacy-check`.
- See [SECURITY.md](SECURITY.md) and [docs/publication-policy.md](docs/publication-policy.md).

## Credits & License

- **[`spark-ds41f`](https://github.com/christopherowen/spark-ds41f)** is by **[Christopher Owen](https://github.com/christopherowen)** (Apache License 2.0). Star Gate is an independent companion built to pair with his recipe; this credit does not imply his endorsement.
- Big thanks to **[`@urbanarson`](https://github.com/urbanarson)** for designing and contributing the opt-in **Serve Dashboard on Local Network** architecture ported into `stargate-core`.
- **Star Gate** is created by [Jordi Posthumus](https://github.com/JordiPosthumus) under the [MIT License](LICENSE). See [CREDITS.md](CREDITS.md).

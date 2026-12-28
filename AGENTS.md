# AGENTS.md

Orientation for coding agents and contributors working in `star-gate` (`stargate-rs`).

## Architecture

Star Gate is a two-binary, zero-dylib Rust gateway and Rings console built as the
continuity, multi-persona routing, and leased Media Studio companion to
[Christopher Owen's `spark-ds41f`](https://github.com/christopherowen/spark-ds41f):

| Binary / Component | Crate / Path | Default Port / Socket |
| --- | --- | --- |
| `stargate-door` | `crates/stargate-door` | `:30000` + `runtime/continuity-door.sock` |
| `stargate-core` | `crates/stargate-core` | `:30001` + `runtime/control.sock` + `:30010` (`--enable-dashboard`) |
| `stargate-router` | `crates/stargate-router` | Multi-pool placement, prefix caches, KV/LongChat gates, SSE observer, transplants |
| `stargate-studio` & `studio/` | `crates/stargate-studio`, `studio/` | `:30020` leased Ring Media Studio (`MiniMax H3` + `ACE-Step 1.5 XL`) |
| `stargate-types` | `crates/stargate-types` | `Evidence<T>`, `DispatchState`, `RecipePersona`, `RingMode` |
| Rings Console UI | `ui/` | Static HTML/CSS/JS bundle served in-memory on `127.0.0.1:30010` |

## Ground Rules

1. **Never commit private data.** `config.local.json`, `runtime/`, LAN addresses,
   personal paths, hostnames, credentials, and deployment logs stay out of Git.
   Run `npm run privacy-check` on staged index blobs before every commit; read
   `docs/publication-policy.md`.
2. **Preserve wire & epistemic invariants.**
   - Byte-transparent HTTP/SSE forwarding through `stargate-door`.
   - Honest dispatch certificates (`x-dsg-dispatch-state: not_dispatched | unknown | dispatched`) — never silently replay ambiguous failures.
   - Epistemically labeled telemetry (`Evidence<T>`: `Measured`, `Stale`, `Cold`, `Unknown` — never substitute `0` for missing data).
   - Strict model-pool isolation (`PoolModel` vs `NemoChonkFlash` vs `MediaActive`) across placement, prefix affinity, KV/LongChat admission, and session transplants.
   - Loopback `Host`, same-origin `Origin`, CSP, and `x-dsg-csrf` enforcement on `:30010`, and private `0600` Unix sockets for lifecycle mutation.
3. **Zero external dynamic library dependencies.** Release binaries link only OS
   system libraries (`libSystem.B.dylib` on macOS).
4. **Tests use local in-memory / tempdir fixtures.** `cargo test --workspace`
   must pass offline without touching live GPUs, LAN hosts, or operator state.
5. **Clean commits.** Do not add agent or tool attribution to commit messages.
   Commit identity is checked by `scripts/privacy-identity-check.mjs`.

## Commands

```sh
cargo test --workspace
cargo build --release --workspace
npm run studio:test
npm run privacy:test
npm run privacy-check
./workers.sh status
```

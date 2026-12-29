# Changelog

Notable, user-facing changes. This is a small project without long-term support
releases; configuration field names may still change between revisions.

## 2.0.1 — 2026-12-29

- **Opt-In Local-Network Dashboard Serving (`dashboard_lan`):** Ported
  [`@urbanarson`](https://github.com/urbanarson)'s **Serve Dashboard on Local
  Network** Settings control into `stargate-core` (`runtime/dashboard-lan.json`,
  mode `0600`, off by default). When enabled on a gateway configured with an
  `api_key`, `:30010` binds `0.0.0.0`, widens the DNS-rebinding `Host:` allowlist
  strictly to active physical private IPv4 interfaces (excluding tunnel/virtual
  interfaces), blocks remote `Host: 127.0.0.1` peer spoofing via `ConnectInfo`,
  gates non-loopback browsers behind a scriptless sign-in form + 12-hour
  `HttpOnly; SameSite=Lax` opaque session cookie (`dsg_dash`), and revokes LAN
  access immediately when toggled off. Huge thanks to `@urbanarson`!

## 2.0.0 — 2026-12-28 (`stargate-rs`)

- **Rust Re-Architecture (`stargate-door` + `stargate-core`):** Replaced the
  multi-process Node.js gateway, Continuity Door, and dashboard servers with a
  five-crate, zero-dylib Rust workspace (`stargate-types`, `stargate-door`,
  `stargate-router`, `stargate-studio`, `stargate-core`) linking only OS system
  libraries.
- **First-Class Multi-Persona Rings (`PoolModel` + `NemoChonkFlash` + Media Mode):**
  Added compile-time `RingMode` state isolation and live `/v1/models` persona
  detection so heterogeneous rings (such as a TP4 `spark-ds41f` ring alongside a
  TP3 `NemoChonkFlash` recipe fork or leased Media Studio rack) run concurrently
  with strict pool isolation across placement, prefix affinity, KV/LongChat
  admission, and session transplants.
- **Fast Post-Media Imbalance Transplants:** Added a `45s`
  `imbalance_cooldown_ms` fast cooldown for concurrency imbalance and cold
  post-media ring repopulation while retaining `180s` steady-state work-share
  hysteresis.
- **Repository Cleanup:** Moved the static Rings console bundle to `ui/`,
  isolated the leased Media Studio SSH runner in `studio/`, and retired ~400
  legacy Node/Python recovery, Genie, and experimental adapter modules.

## 2026-10-17

- Documented the engine cache-telemetry contract: an engine that caches without
  reporting `prompt_tokens_details` is read as cold.
- Routing v2 lane measurement is available behind `routing_v2_enabled`.

## 2026-10-15

- Routing v2: measurement-driven placement, with a legacy planner retained as a
  fallback and a passive shadow comparison.

## Earlier

The repository's Git history contains the full pre-publication development
record. It is intentionally not reproduced here.

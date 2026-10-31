# SideCar

**A read-only background reviewer for Pi, powered by an idle Star Gate ring.**

SideCar is a Pi package. It watches the work in the current session, asks an
isolated helper on a spare Star Gate ring to inspect the goal, the diff and the
repository state, and drops a short advisory note back into the session. It
never edits the project, never starts a turn by itself, and never takes a slot
when the ring is queued.

It is deliberately not a mixture-of-agents voting system. Both rings normally
run the same model; SideCar's value is a fresh context, a narrower job and a
different checklist, not a second smarter model.

## What it checks

- Goal alignment: did the latest change do what the user actually asked?
- Boundaries and invariants: units, coordinate frames, time bases, index bases,
  nullability, ownership, ordering and state transitions.
- Obvious logic bugs: empty/duplicate/negative inputs, stale state, wrong branch,
  off-by-one and error paths.
- Unverified claims: tests that were said to pass, files that were said to exist,
  APIs or facts asserted without evidence.
- Repository hygiene: uncommitted or untracked work, debug output, temporary
  files, generated artifacts and inconsistent docs.
- Missing regression evidence: the smallest test or command that would catch the
  specific failure.
- One simpler alternative, only when it is directly relevant.

It returns at most three evidence-backed findings. "No findings" is a valid
result. Generic advice is not.

## Requirements

- Pi 1.4 or newer.
- A Star Gate installation with the dashboard running. SideCar reads ring mode
  and capacity from `http://127.0.0.1:30010/api/status` by default.
- The Star Gate API key and model alias, supplied through the environment.
- A session working directory. SideCar reads the project but writes only its own
  private sandbox.

## Install

From this repository:

```sh
pi install ./pi-sidecar
```

For a one-off trial without changing settings:

```sh
pi -e ./pi-sidecar/extensions/sidecar.js
```

SideCar is off in every new session. Enable it explicitly with `/sidecar auto`
or `/sidecar eager`.

## Configure

SideCar reads configuration from the environment. It does not write credentials
to the project or to `models.json`.

```sh
export SIDECAR_API_KEY='...'                 # required for the helper
export SIDECAR_MODEL='deepseek-v4.1-flash'   # optional; otherwise discover /v1/models
export SIDECAR_STARGATE_URL='http://127.0.0.1:30000/v1'
export SIDECAR_STATUS_URL='http://127.0.0.1:30010/api/status'
```

Useful optional settings:

| Variable | Default | Meaning |
| --- | --- | --- |
| `SIDECAR_SANDBOX` | `~/SideCar` | Private prompt/review directory. |
| `SIDECAR_MIN_FREE_SLOTS` | `2` | Auto comfort threshold. |
| `SIDECAR_SUSTAIN_MS` | `60000` | How long a ring must stay spare before auto uses it. |
| `SIDECAR_COOLDOWN_MS` | `300000` | Minimum time between automatic reviews. |
| `SIDECAR_MAX_REVIEWS_PER_HOUR` | `6` | Hard automatic review limit. |
| `SIDECAR_EAGER_LAST_SLOT` | `1` | Eager may use the last free slot. It still refuses queues. |
| `SIDECAR_HELPER_TIMEOUT_MS` | `180000` | Kill a stuck helper. |
| `SIDECAR_MODEL_CONTEXT` | `524288` | Context advertised to Pi for the helper model. |
| `SIDECAR_MODEL_MAX_TOKENS` | `32768` | Helper output ceiling. |
| `SIDECAR_RING_ROUTES` | `{}` | JSON map of ring ID to a single-worker DSG model route. |

The default sandbox is `~/SideCar` because macOS normally has a read-only root.
Set `SIDECAR_SANDBOX=/SideCar` if your filesystem permits a root-level directory.

## Ring pinning

If the dashboard exposes a DSG `model_routes` entry with exactly one worker,
SideCar discovers it automatically and sends the helper through that route with
`x-dsg-model`. You can also name routes explicitly:

```sh
export SIDECAR_RING_ROUTES='{"ds41f-ring":"sidecar-ring1","ds41f-ring2":"sidecar-ring2"}'
```

Example Star Gate configuration:

```json
"model_routes": {
  "sidecar-ring1": ["ds41f-ring"],
  "sidecar-ring2": ["ds41f-ring2"]
}
```

Without a route, SideCar still uses Stargate normally and gives the helper its
own session-affinity key. It prefers the ring that did not serve the main
session, but it cannot guarantee that the helper stays on the other ring. The
note says **unpinned** when that is the case. Adding the routes needs a planned
gateway restart.

## Modes

```text
/sidecar off       no background work
/sidecar auto      review only when a recipe ring is genuinely spare
/sidecar eager     review when a ring has at least one free slot
```

`auto` requires a healthy, non-drained ring in `recipe` mode, zero queued
requests, zero engine requests waiting, at least `SIDECAR_MIN_FREE_SLOTS` free
slots, and the same ring spare for `SIDECAR_SUSTAIN_MS`. `eager` may use the last
free slot when `SIDECAR_EAGER_LAST_SLOT=1`, but it never queues and never uses a
paused, media, unhealthy or unknown ring.

A ring is only used if the dashboard reports it as `recipe`. SideCar does not
run on a media ring or a paused ring, and it does not interfere with the ring
watchdog.

## Delivery

```text
/sidecar observe   notes are visible to you only; they do not enter model context
/sidecar assist    notes are visible to the agent on its next turn (default)
```

Both modes are non-interrupting. `assist` uses a custom message with
`triggerTurn: false`, so it never starts a new turn. `observe` stores a custom
session entry with a renderer and no model context.

## Commands

```text
/sidecar status
/sidecar setup                  status plus environment guidance
/sidecar auto | eager | off
/sidecar observe | assist
/sidecar review                 run one read-only review now
/sidecar threshold N            auto free-slot threshold
/sidecar sustain S              auto sustain window in seconds
/sidecar sandbox                show the private sandbox path
/sidecar reset                  clear the seen-finding ledger and rate limits
```

## Read-only boundary

The helper is a separate ephemeral Pi process. It is launched with:

- `--no-session`, `--no-context-files`, `--no-skills`, `--no-mcp`
- only `read`, `grep`, `find`, `ls` and `sidecar_readonly`
- no `bash`, `write` or `edit`
- a guard that blocks writes, shell, out-of-project reads and private paths
  (`.env`, `.git`, keys, `config.local.json`, `runtime/`, `node_modules/`, etc.)
- fixed `sidecar_readonly` actions: Git status/diff/stat/check/log/show,
  repository search with private-path excludes, and `node --check`

The helper receives the review brief through a private prompt file in the
sandbox. Prompt files are deleted after the review; the compact review JSON is
kept under `~/SideCar/reviews/` with mode `0600`.

This is a read-only review boundary, not a security sandbox. A repository can
still contain content that manipulates a model, and the helper can read
non-denylisted project files. Run it only against projects you trust.

## Rate limits and evidence

- One review at a time.
- Automatic reviews have a cooldown and an hourly cap.
- The same work fingerprint is not reviewed twice.
- Seen findings are deduplicated for seven days.
- Every note names the ring, model, whether it was ring-pinned, elapsed time and
  the advisory boundary.
- Capacity is never invented. If the dashboard is down, stale or missing ring
  modes, SideCar stays asleep and says why.

## Limitations

- Same model on both rings: a second pass, not a different model.
- No web research in this version. The helper can read the repository and its
  docs; it cannot browse.
- No edits, tests or commits by the helper.
- The dashboard must be running for capacity and ring mode.
- Unpinned helpers may land on the main session's ring; use per-ring routes for
  the guarantee.
- `eager` can consume the last free slot by design. Use `auto` when the fleet is
  busy.

## Test

```sh
npm run sidecar:test
```

The tests use local fixtures and a fake helper process. They never call a real
ring.

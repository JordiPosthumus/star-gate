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

- The user's literal deliverable first: a requested prompt, document, answer or
  UI setup is audited before repository hygiene.
- Goal alignment: did the latest change do what the user actually asked?
- Boundaries and invariants: units, coordinate frames, time bases, index bases,
  nullability, ownership, ordering and state transitions.
- Obvious logic bugs: empty/duplicate/negative inputs, stale state, wrong branch,
  off-by-one and error paths.
- Unverified claims: tests that were said to pass, files that were said to exist,
  APIs or facts asserted without evidence.
- Repository hygiene, after the deliverable: uncommitted or untracked work,
  debug output, temporary files, generated artifacts and inconsistent docs.
- Missing regression evidence: the smallest test or command that would catch the
  specific failure.
- One simpler alternative, only when it is directly relevant.

It returns at most three evidence-backed findings, one per root cause. Repeated
observations across rings or turns collapse into one finding. "No findings" is a
valid result. Generic advice is not. If SideCar cannot see the work, it says
`unverified` and stops; it does not infer a failure from absence.

## Requirements

- Pi 1.4 or newer.
- A Star Gate installation with the dashboard running. SideCar reads ring mode
  and capacity from `http://127.0.0.1:30010/api/status` by default.
- A Star Gate model. If the current Pi model already points at the Stargate Door,
  SideCar reuses that provider; otherwise supply the API key and model alias
  through the environment.
- A session working directory. SideCar resolves the project from the session's
  file operations (including linked Git worktrees) and writes only its own private
  sandbox.

## Install

From this repository:

```sh
pi install ./pi-sidecar
```

For a one-off trial without changing settings:

```sh
pi -e ./pi-sidecar/extensions/sidecar.js
```

SideCar is off in every new session. Enable it explicitly with `/sidecar whenfree`
or `/sidecar on`.

## Configure

SideCar reads configuration from the environment. It does not write credentials
to the project or to `models.json`.

```sh
export SIDECAR_API_KEY='...'                 # optional if the current Pi model uses the Door
export SIDECAR_MODEL='deepseek-v4.1-flash'   # optional; otherwise discover /v1/models
export SIDECAR_STARGATE_URL='http://127.0.0.1:30000/v1'
export SIDECAR_STATUS_URL='http://127.0.0.1:30010/api/status'
```

If the session's current Pi model is served by the Stargate Door, SideCar runs
the helper with that existing `provider/model` and does not need
`SIDECAR_API_KEY`. This is the easiest setup when Pi is already configured for
Star Gate. The helper is still a separate process with its own session, guard
and sandbox; it is not the main session.

The API-key path is for a Pi setup that has no Stargate model configured. It
uses SideCar's own `sidecar-stargate` provider, which also enables the optional
ring-pinning routes below. The current-model path is normally unpinned and lets
Star Gate route the helper.

Useful optional settings:

| Variable | Default | Meaning |
| --- | --- | --- |
| `SIDECAR_SANDBOX` | `~/SideCar` | Private base directory; each project gets a subdirectory. |
| `SIDECAR_CAPACITY_SCOPE` | `ring` | `ring` = whole idle ring; `slot` = spare slot on an active ring. |
| `SIDECAR_MIN_FREE_SLOTS` | `2` | Whenfree comfort threshold in slot mode. |
| `SIDECAR_SUSTAIN_MS` | `60000` | How long a ring must stay spare before whenfree uses it. |
| `SIDECAR_COOLDOWN_MS` | `300000` | Minimum time between background reviews. |
| `SIDECAR_MAX_REVIEWS_PER_HOUR` | `6` | Hard background review limit. |
| `SIDECAR_NOTE_MAX_FINDINGS` | `2` | Highest-severity findings in the model-facing note; extra blockers are still included. |
| `SIDECAR_HELPER_TIMEOUT_MS` | `180000` | Kill a stuck helper. |
| `SIDECAR_MODEL_CONTEXT` | `524288` | Context advertised to Pi for the helper model. |
| `SIDECAR_MODEL_MAX_TOKENS` | `32768` | Helper output ceiling. |
| `SIDECAR_RING_ROUTES` | `{}` | JSON map of ring ID to a single-worker DSG model route. |

The default base sandbox is `~/SideCar` because macOS normally has a read-only
root. Each project gets its own private subdirectory under
`~/SideCar/projects/<name>-<hash>/`, so prompts and reviews do not mix across
projects. Set `SIDECAR_SANDBOX=/SideCar` if your filesystem permits a root-level
directory; the project subdirectories are still created below it.

The project root is resolved from the paths in the session's recent file
operations and the checkout's linked worktrees. A clean parent checkout is not
treated as evidence that the work is missing when the agent is working in a
worktree.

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

## Capacity level

This is separate from mode, because “use an idle ring” and “use a free slot on a
busy ring” are different risks:

```text
ring   (default)  the whole recipe ring must be idle: zero active requests,
                  zero queued, zero engine requests waiting
slot              the ring may be active; SideCar uses one free admission slot
```

The spare-slot level is the one that can add concurrency to work already running
on that ring. It is useful when you want the second opinion and accept that
trade-off. The idle-ring level never shares an active ring.

## Modes

```text
/sidecar off        no background work
/sidecar whenfree   only when the chosen capacity level is free; never queues
/sidecar on         normal traffic; may queue behind active work
```

`whenfree` uses the capacity level below. It still requires a healthy,
non-drained ring in `recipe` mode, zero queued requests and zero engine requests
waiting. In slot mode it also requires `SIDECAR_MIN_FREE_SLOTS` free slots; in
ring mode the whole ring must be idle. The sustain window applies.

`on` is deliberately normal traffic. It only requires a healthy, non-drained
ring in `recipe` mode; it ignores the free-slot threshold and may queue behind
the main session or anyone else. It never uses a paused, media or unhealthy
ring, and it does not interfere with the ring watchdog.

## Menu

Run `/sidecar` with no arguments to open the interactive menu. It shows the
current values and defaults, and lets you change:

- mode (off / whenfree / on — normal traffic)
- capacity level for whenfree (idle ring / spare slot)
- delivery (observe / assist)
- extra instructions for the reviewer
- whenfree threshold and sustain window
- cooldown and hourly cap
- review now, last review, sandbox and reset

Typed commands remain available as shortcuts. In print mode there is no dialog
UI, so `/sidecar` falls back to status text.

## Delivery

```text
/sidecar observe   notes are visible to you only; they do not enter model context
/sidecar assist    notes are visible to the agent on its next turn (default)
```

Both modes are non-interrupting. `assist` uses a custom message with
`triggerTurn: false`, so it never starts a new turn. `observe` stores a custom
session entry with a renderer and no model context.

The TUI shows a compact preview by default: the finding count, ring, summary and
up to three finding titles. Expand the message to read the evidence, why it
matters and the check.

`assist` sends the model a compact note: summary, up to
`SIDECAR_NOTE_MAX_FINDINGS` findings (extra blockers are kept) and their
evidence. The full why/check text stays in the saved review and in
`/sidecar last`, so the audit trail is not lost. Use `observe` if you want the
note kept out of model context entirely.

## Extra instructions

Use the menu’s **Extra instructions** editor or:

```text
/sidecar instructions Always check coordinate frames and units.
/sidecar instructions
```

The text is stored in the session, not the project, and is appended to the
helper’s system prompt as trusted operator guidance. It can add project-specific
questions, not change the read-only rules or the output schema.

## Seeing what it is doing

While a review is running, the Pi status line changes to show the helper’s
current tool, for example `SideCar reviewing · read src/camera.js`. The menu and
`/sidecar status` show the selected ring, capacity evidence, last review and any
error. `/sidecar last` shows the latest saved review summary and evidence; full
review JSON is under `~/SideCar/reviews/`.

## Commands

```text
/sidecar                        open the settings menu
/sidecar status
/sidecar setup                  status plus environment guidance
/sidecar whenfree | on | off
/sidecar ring | slot            capacity level
/sidecar observe | assist
/sidecar instructions [text]    extra review instructions
/sidecar review                 run one read-only review now
/sidecar last                   show the latest saved review
/sidecar threshold N            whenfree free-slot threshold (slot mode)
/sidecar sustain S              whenfree sustain window in seconds
/sidecar cooldown S             minimum seconds between reviews
/sidecar max N                  maximum reviews per hour
/sidecar sandbox                show the private sandbox path
/sidecar reset                  clear the seen-finding ledger and rate limits
```

## Read-only boundary

The helper is a separate ephemeral Pi process. It is launched with:

- `--no-session`, `--no-context-files`, `--no-skills`, `--no-mcp`
- only `read`, `grep`, `find`, `ls` and `sidecar_readonly`
- no `bash`, `write` or `edit`
- a guard that blocks writes, shell, out-of-project reads and private paths;
  the project root is the resolved worktree, not necessarily the process cwd
  (`.env`, `.git`, keys, `config.local.json`, `runtime/`, `node_modules/`, etc.)
- fixed `sidecar_readonly` actions: Git status/diff/stat/check/log/show,
  repository search with private-path excludes, and `node --check`

The helper receives the review brief through a private prompt file in the
sandbox. Prompt files are deleted after the review; the review JSON is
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
- `on` is normal traffic and may queue behind active work by design. Use
  `whenfree` when the fleet is busy.
- Slot mode deliberately adds concurrency to a ring that is already working.

## Test

```sh
npm run sidecar:test
```

The tests use local fixtures and a fake helper process. They never call a real
ring.

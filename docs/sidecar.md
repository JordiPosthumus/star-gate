# SideCar: a spare-ring reviewer for Pi

[SideCar](../pi-sidecar/README.md) is a Pi package that turns an idle Star Gate
ring into a read-only second pair of eyes. It is off by default and is enabled
per session with `/sidecar whenfree` or `/sidecar on`.

The split is deliberate:

- **Star Gate** owns capacity truth, ring mode, admission and the model
  endpoint.
- **Pi** owns session context, the review checklist and the advisory note.
- **SideCar** owns the helper lifecycle, the sandbox and the rate limits.

SideCar is not a mixture-of-agents aggregator. It runs one ephemeral helper with
a fresh context and a narrow review job. Both rings normally serve the same
model, so the benefit is independence and focus, not a stronger model.

If the current Pi model already points at the Stargate Door, SideCar reuses that
provider and runs the helper with the same `provider/model`; no separate API key
is needed. The helper is still a separate `pi --no-session` process with the
read-only guard. If no Stargate model is configured in Pi, set
`SIDECAR_API_KEY` and let SideCar use its own provider and optional ring routes.

## Capacity contract

SideCar reads the dashboard's `/api/status` snapshot. It uses the same ring
fields the Rings console uses:

- `mode` must be `recipe`;
- the worker must be present, healthy and not drained;
- `queued` must be zero;
- `execution_capacity.waiting` must be zero;
- free slots are `min(max_concurrent_requests, engine_execution,
  effective_dispatch) - max(load, running)`.

There are two capacity levels:

- **idle ring** (default): `load` and `running` must both be zero. SideCar will
  not share a ring that is already serving anything.
- **spare slot**: the ring may be active. `whenfree` requires at least
  `SIDECAR_MIN_FREE_SLOTS` free and a sustained window. This level can add
  concurrency to work already on that ring.

`whenfree` still requires zero queued and zero engine waiting. Unknown capacity,
stale snapshots, paused rings, media rings and dashboard failure are reported as
reasons to stay asleep. SideCar never guesses a ring is free.

`on` is different: it is normal traffic. It only requires a healthy, non-drained
recipe ring and may queue behind active work. It ignores the capacity level and
the free-slot threshold.

## Ring selection and pinning

The main session's ring comes from the `x-ds4-node` response header. SideCar
prefers a different ring and then the ring with the most free slots. If the
dashboard exposes a single-worker `model_routes` entry for a ring, SideCar pins
the helper to it with `x-dsg-model`; otherwise the note says **unpinned** and
Stargate chooses normally. The helper also gets its own session-affinity key so
its turns stay together when no route is configured.

## Review and delivery

The helper receives a compact brief: the latest user goal, the agent's latest
claim, recent actions and errors, Git status/diff, and the last five commits. It
can use read-only file tools and a fixed `sidecar_readonly` command tool. It
returns JSON findings; SideCar validates, deduplicates and limits them before
showing a note. Findings are one per root cause; repeated observations collapse
and severity can escalate once. If the work cannot be seen, the result is
`unverified`, not a failure.

`observe` stores a session entry that is visible to the user but excluded from
model context. `assist` sends a custom message with `triggerTurn: false`, so the
main agent sees the note on its next turn without being interrupted. Neither mode
edits the project or starts a turn.

SideCar resolves the project root from the session's recent file operations and
the checkout's linked worktrees. It does not assume the process cwd is the work
tree. Each project's prompts and reviews live under its own private sandbox
subdirectory.

The TUI renders a compact preview by default — count, ring, summary and up to
three finding titles. Expanding the message shows the evidence, why and check.

`assist` sends the model a compact note: summary, the highest-severity
`SIDECAR_NOTE_MAX_FINDINGS` findings (extra blockers are appended) and their
evidence. The full why/check text remains in the saved review and in
`/sidecar last`. Use `observe` to keep the note out of model context entirely.

Bare `/sidecar` opens a menu with the current values and defaults: mode, capacity
level, delivery, extra instructions, threshold, sustain, cooldown, hourly cap,
review now, last review and sandbox. While a helper is running,
the status line reports the tool and target it is inspecting; `/sidecar last`
shows the latest saved review summary and evidence.

## Boundaries

- No ring restart, drain, mode change or watchdog action.
- No request replay or admission change.
- No project writes. The base sandbox is `~/SideCar` by default; each project
  gets `~/SideCar/projects/<name>-<hash>/`. Set `SIDECAR_SANDBOX` for a different
  private base.
- No shell. The only command surface is a fixed Git/search/syntax-check tool.
- No web research in this version.
- The spare-slot level can add concurrency to an active ring; idle-ring is the safer default.

See [the package README](../pi-sidecar/README.md) for installation, environment
variables, commands and limitations.

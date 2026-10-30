# Ring modes and transitions

A ring is one serving unit: a TP3 triangle or TP4 ring. It runs in one of four
modes:

| Mode | What the ring is for |
| --- | --- |
| `recipe` | The `spark-ds41f` recipe is serving production traffic. |
| `media` | The media engine is using the ring; the recipe is stopped. |
| `dev` | A development profile is using the ring; no production claim. |
| `paused` | The ring is intentionally stopped. |

A ring under recipe work is a **maintenance annotation**, not a fifth mode and
not a separate switch. The gateway's drain state is authoritative; the
annotation only explains why the ring is held. It is expected to be dark and
must not be switched until the work is released.

## Plan first

`ds4-gateway/ring-mode.mjs` builds a **plan only**. It validates the request and
returns the ordered phases a future executor would run. It never drains, stops,
starts, probes or restarts a ring, and it never contains a shell command.

A valid transition is:

1. `draining` — stop new gateway dispatch; admitted requests finish in place.
2. `stopping_recipe` or `stopping_media` — stop the current serving unit.
3. `starting_recipe`, `starting_media` or `starting_dev` — start the target.
4. `verifying` — verify the target's own readiness signal.
5. `ready` — the ring may be readmitted.

The plan names the ring head for media, the recipe profile for a recipe restart,
and the development profile for a dev start. Those are references, not
commands. The private executor resolves the actual commands from the recipe and
media adapters.

For a recipe target, `verifying` means `/health` and `/v1/models` return 200, a
two-token completion returns 200, and the recipe emits **cluster ready** with
its memory guards active on every node. A failed probe during boot is not a
fault: cold boot can take up to about 480 seconds. The recipe agent's explicit
safe-to-readmit signal is required; a listening port is not enough.

## Guards

A plan is refused when any of these is false:

- the ring exists in the private ring metadata;
- the target is a known mode and differs from the current mode;
- the ring is not under maintenance;
- the watchdog is mode-aware for any target other than `recipe`;
- a ring head is recorded for a transition away from recipe;
- at least one **other** ring remains on `recipe` whenever the target is
  `media`, `dev` or `paused`;
- media has a configured engine descriptor;
- a recipe restart has a recorded recipe profile;
- a dev start has a development profile;
- an idempotency key, if supplied, is bounded.

The last-recipe guard is the important one: a media window can use one ring only
when another ring is still serving the recipe. A plan that would leave the
installation with no recipe ring is blocked before any action.

## API contract

The future private control surface is:

```http
POST /rings/{ring_id}/mode
Content-Type: application/json

{
  "mode": "media",
  "engine": { "kind": "comfyui" },
  "reason": "operator media window",
  "idempotency_key": "media-window-2026-10-30"
}
```

The planner returns a plan with `operation_id`, `from`, `to`, `guards`,
`blocked_by`, `phases` and `read_only: true`. The current read-only preview is
`GET /api/rings/{ring_id}/media-plan?engine={ace-step|h3}`; see
[Media jobs](media-jobs.md#ring-media). An executor would add a durable
receipt and move through the same phases: `draining` → `stopping_*` →
`starting_*` → `verifying` → `ready`, or a terminal `failed` with the observed
reason. A failed transition must not be replayed automatically; it needs an
operator decision.

## Current state

The planner and its fixture tests are in the repository. The runtime has **not**
been wired to execute a transition, no ring is switched by the dashboard, and
there is no ring-maintenance write API. Drain and resume use the existing
gateway control socket.
Ring 2 is still under recipe work. The mode-aware watchdog policy is also tested
but not wired; see [Ring watchdog policy](ring-watchdog-policy.md).

Do not treat a successful plan as a serving claim. The plan says what would
happen; only the executor's receipt and a verified readiness probe say what did
happen.

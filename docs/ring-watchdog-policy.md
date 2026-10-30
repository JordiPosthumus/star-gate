# Ring watchdog policy

The ring watchdog is the only process that may restart a ring. This page
describes the deterministic policy it will follow as rings move between
`recipe`, `media`, `dev` and `paused`. The policy is a pure decision function;
it never probes, restarts, drains or changes a ring itself.

The current runtime watchdog is still recipe-only and canary-paused. This
document and `ds4-gateway/ring-watchdog-policy.mjs` are the contract for the
next deployment; they do not arm or restart anything.

## Modes

| Mode | Probe | Automatic restart |
| --- | --- | --- |
| `recipe` | The recipe's readiness endpoint. | Yes, after the failure threshold, when armed and corroborated. Restarts the recipe ring. |
| `media` | The media engine's readiness endpoint. | Yes, only when a media engine target is configured and at least one other ring is still on `recipe`. Restarts the media engine only. |
| `dev` | Whatever the operator configured. | No. A dark development ring notifies; it is never restarted automatically. |
| `paused` | The ring's endpoint. | No. A dark paused ring is expected. An answering paused ring notifies because the state is inconsistent. |

A ring under maintenance is observed but never restarted automatically. The
watchdog must not override the owner of a recipe experiment.

## Decision order

1. An unknown mode, or a mode the watchdog does not support, is **blocked**.
2. A paused watchdog notifies on a dark ring and never restarts.
3. `dev`, `paused` and maintenance are no-restart states.
4. A healthy probe resets the failure count.
5. An unknown probe stays **unknown**; it is never treated as healthy.
6. A failed probe below the failure threshold is observed.
7. A running container with a failed API is a tunnel/API fault, not a ring
   restart. An unconfirmed container state also blocks a restart.
8. A disarmed watchdog notifies and never restarts.
9. The per-ring restart rate limit is enforced.
10. A media restart is refused without an engine target, and refused when it
    would leave no recipe ring serving.

The policy returns one of:

- `observe` — record the probe, take no action;
- `notify` — a human should look, but no restart is authorized;
- `restart` — the caller may run the mode-appropriate restart command;
- `blocked` — the configuration or safety guard forbids action.

## Integration contract

The caller supplies observations, never commands:

```js
watchdogPolicy({
  ringId,
  mode: 'recipe' | 'media' | 'dev' | 'paused',
  supportedModes,
  armed,
  paused,
  maintenance,
  probe: 'healthy' | 'failed' | 'unknown',
  failures,              // consecutive failures including this probe
  container: 'running' | 'not_running' | 'unknown',
  lastRestartAt,
  now,
  failureThreshold: 2,
  rateLimitMs: 600000,
  recipePeerCount,
  mediaEngineConfigured,
});
```

The caller remains responsible for the actual probe, the restart command and
the state files. The policy never reads a private path and never executes a
command. It is covered by fixture tests for every mode, the last-recipe guard,
the tunnel-fault distinction, the rate limit and the unknown/unsupported cases.

## Why this is separate from the Rings console

The Rings console is read-only. It can show that a watchdog is disarmed,
paused, stale or not mode-aware, but it must not arm, disarm or restart
anything. The policy module gives the watchdog owner one testable decision
surface; the console keeps showing what actually happened.

See [Ring console](ring-console.md) for the evidence the dashboard displays.

# LongChat: limiting concurrent long prompts

LongChat caps how many long prompts a worker may carry at once. It exists because
of a failure the other limits could not see.

## The failure it prevents

On 2026-10-21 a ring died while serving four concurrent chats of roughly 250K to
350K tokens each. Every existing limit was satisfied: eight sequence slots were
free enough, and the KV admission gate correctly reported that ~1.2M tokens of
prompt fitted a 3.9M-token pool. Nothing was over-committed on paper.

The engine still exited. Host memory had fallen from its usual 5.0-5.4 GB
available to 3.24 GB, and the memory guard never fired because its kill line is
2 GiB — below the point where the engine fails its own allocation. The gate
models the KV cache; nothing modelled the host.

LongChat is a count of large requests, not a memory measurement. A slot is a
proxy: the point is to stop several huge prefills being resident at once, which
is what actually exhausted the machine.

## What counts as a long prompt

**The whole prompt** — system prompt, full history and the new text — because a
300K conversation occupies 300K of context on every turn it takes. A chat with a
long history is a long chat even when the new message is three words.

Only a body-derived token estimate may gate. If the prompt size is unknown (a
byte-count fallback, or a body the gateway could not inspect), the request is
admitted: an unknown size is not evidence that the prompt is large, and holding
work on a guess would starve requests the engine can serve. This is the same
discipline as the KV admission gate.

## Settings

Per worker, under `admission.long_chat`:

| field | meaning |
| --- | --- |
| `enabled` | boolean; when false the worker behaves exactly as before |
| `min_prompt_tokens` | prompt size at or above which a request is long |
| `slots` | how many long chats may run at once |

A disabled limiter keeps its numbers visible so the knobs can be inspected
before it is switched on. A limiter that is enabled but missing either number
fails open and holds nothing.

## Enabling and reversing

One control call per worker, applied to the next dispatch:

```js
workerControl(config.control_socket, '/set-long-chat',
  { id: 'ds41f-ring2', enabled: true, min_prompt_tokens: 64000, slots: 2 },
  { channel: 'operator' });
```

To turn it off — the whole reversal:

```js
workerControl(config.control_socket, '/set-long-chat', { id: 'ds41f-ring2', enabled: false },
  { channel: 'operator' });
```

Disabling lifts every hold it created immediately; held requests return to the
waiting queue in their original order. No restart, no state migration, no
reconfiguration of the engine.

## Seeing what it is doing

```sh
node scripts/long-chat.mjs
```

Prints each worker's state, how many long chats are in flight against the slot
budget, how many requests the limiter is holding, and the recent hold/release
events. The same numbers appear in the operator status payload and the dashboard.

Requests that are held are **not** rejected and **not** answered partially.
`request_long_chat_held` and `request_long_chat_resumed` events in the gateway
log mark the transitions, including how long a request waited. Only admitted requests at or above `min_prompt_tokens` occupy a long-chat slot;
short prompts never consume long-chat slots. Recently-active same-ring sessions
whose prompt grew by at most 6,144 tokens (within 15 minutes) are classified as
`warm_short_delta`: because their prefix is already resident and vLLM coalesces
short cached deltas into a single chunked-prefill step, they neither wait behind
nor consume heavy prefill slots. When a keyed session compacts/truncates its
prompt below 85% of a ≥16K prior turn while its home ring is busy, Star Gate may
opportunistically re-home that turn to a quieter eligible peer ring at zero
cache cost (`request_compaction_rehomed`). Keyless and brand-new long chats spill
immediately to an eligible peer ring that has free long-chat slots, and held
keyed requests can spill once the automatic affinity wait threshold elapses.

## Choosing a slot count

Two slots per ring was chosen against the measured failure. With eight slots the
engine handled eight streams of short prompts at 150 tok/s with no preemptions;
what it could not survive was several 300K prompts resident at once. Two keeps
that burst below the observed cliff while leaving small prompts on all eight
slots.

It is a guess about the right number, not a measurement. The honest way to tune
it is to raise it, watch `MemAvailable` on the worker under a real large-context
burst, and lower it again if the floor approaches the guard line.

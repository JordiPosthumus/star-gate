# Per-worker KV admission gate

The KV admission gate is an opt-in, per-worker hold in front of dispatch. It
prevents a new request from entering an engine whose vLLM KV-cache gauge says the
prompt plus its output reserve would not fit. It is off unless a worker's
`admission.kv_gate.enabled` is `true`.

**The gate holds; it does not reject.** A large requested output is held longer,
never refused. The only rejection is a request that cannot fit even in an empty
cache at any future moment (`cannot_fit`), because this deployment's queue
allowance is effectively unbounded and waiting forever would otherwise be the
failure mode.

This is admission control, not a context limit, tokenizer, scheduler or cache
manager. It never rewrites a request, never moves KV blocks and never changes an
engine setting.

## Configuration

```json
{
  "id": "spark1",
  "backend": "openai",
  "url": "http://127.0.0.1:38101/v1",
  "admission": {
    "kv_gate": {
      "enabled": true,
      "pool_tokens": 4765898,
      "output_reserve_tokens": 65536,
      "peer_slots": 7,
      "output_discount": 0.65
    }
  }
}
```

Every field is optional; an absent `admission` block means the gate is disabled.
`enabled` must be boolean. `pool_tokens`, `output_reserve_tokens` and
`peer_slots` are positive whole numbers. `output_discount` is a number from `0`
to `1`. Unknown keys are rejected. When `enabled` is `true`, all four numeric
fields are required. A disabled gate may retain configured numbers so the
operator can inspect them before enabling it; those numbers have no effect.

## Formula

The complete rule lives in one exported pure function,
`kvAdmissionHeadroom(settings, kvUsage, promptTokensEstimate, requestedMaxTokens)`
in `ds4-gateway/kv-gate.mjs`. Dispatch, status and tests call it rather than
reimplementing the arithmetic.

```text
own     = max(output_reserve_tokens, requested_max_tokens or output_reserve_tokens)
peers   = output_reserve_tokens * peer_slots * output_discount
reserve = own + peers

cannot_fit <=> prompt_tokens_estimate is known
              and prompt_tokens_estimate + reserve > pool_tokens

admit <=> kv_cache_usage * pool_tokens + prompt_tokens_estimate + reserve <= pool_tokens
```

- `kv_cache_usage` is the engine's `vllm:kv_cache_usage_perc` gauge, a fraction
  from `0` to `1` scraped from the worker's `/metrics`.
- `prompt_tokens_estimate` is computed from the inspected chat body. Text
  characters (including system/developer content), serialized tools/tool_choice
  and tool_calls are divided by four and padded by 10%; each `image_url` or
  `input_image` part is charged one flat `IMAGE_TOKENS = 1600` allowance. It is
  deliberately labelled an estimate, not tokenizer evidence.
- `requested_max_tokens` is the numeric top-level `max_tokens` from the inspected
  JSON body when available. It can only raise the reserve, never reject by
  itself. When the body is not inspectable, the reserve falls back to
  `output_reserve_tokens`.
- The example values reserve `65536 * (1 + 7 * 0.65) = 363724.8` tokens for a
  request with no larger output request. With `max_tokens: 200000`, the reserve
  becomes `200000 + 298188.8 = 498188.8`, so the request waits longer. Admission
  uses the raw value; displayed headroom is floored to whole tokens. That
  rounding never changes an admission decision.

Image payloads are never measured as text: a 1.5 MB base64 image costs the flat
allowance, not hundreds of thousands of tokens. If the body is gzip-encoded, over
the 8 MiB read-ahead, unparseable, or not chat-completions, the gateway falls
back to `ceil(Content-Length / 4)`. That fallback can make a request wait but can
never produce `cannot_fit`; if the fallback plus reserve does not fit, the prompt
is treated as unknown and the request fails open.

`headroom_tokens` is the slack left by the comparison. It is negative when a held
request does not fit. `null` means the question could not be answered (gate
disabled, metric unavailable, or prompt length unknown), never a real zero
headroom. `needed_tokens` is set only for a `cannot_fit` decision.

## What counts as KV usage

vLLM's gauge counts allocated, in-flight KV blocks. Prefix-cache blocks are
returned to the free queue when a request finishes, so they count as free here.
The gate therefore protects the allocator's remaining capacity, not the warm
prefix cache. A warm conversation can still be held if in-flight work has filled
the allocator; conversation affinity does not bypass this check.

## Hold and retry behaviour

A request that would not fit remains in its worker's existing queue. It is not
parked in a new queue, rejected, replayed or moved to another worker by this
gate. Because it stays in queue order, later work does not jump ahead of it
under the ordinary per-worker FIFO/priority rules.

The dispatcher re-evaluates the gate on the paths that already exist:

- a telemetry sample for that worker;
- completion of another request on that worker;
- an explicit control change or normal scheduling pass.

No gate-specific timer is added. The request keeps its original queue deadline,
cancellation and same-session ordering. While held, the job's `waitReason` is
`kv_admission`, it appears as blocked in Current Jobs, and `stats()` workers
report `admission.held_requests`.

## The one rejection: `cannot_fit`

`queue_timeout_ms` defaults to 20,000 hours (effectively unbounded). A request
whose prompt plus reserve is larger than `pool_tokens` can therefore never be
admitted, no matter how often telemetry refreshes. Holding it would consume a
queue slot forever.

When the body-derived prompt estimate is known and
`prompt_tokens_estimate + reserve > pool_tokens`, `kvAdmissionHeadroom` returns
`admitted:false, reason:'cannot_fit'`. The dispatcher refuses that request before
it enters the worker queue, with HTTP `400`, code `kv_cannot_fit`, and a message
such as:

> DSG Report: This request needs 210000 tokens of KV but the worker pool holds
> 120000; it cannot be served at any point.

The refusal is recorded as a pre-dispatch rejection (`reason: "cannot_fit"`,
`dispatch_state: "not_dispatched"`, `retry_class: "operator_required"`) and does
not write durable session affinity. It is not a temporary hold, so it is never
parked in the queue and never retried.
`cannot_fit` is checked even when the KV metric is missing; a known prompt is
enough to prove impossibility.

If the body cannot be inspected or parsed, impossibility cannot be proved; that
request fails open as before. For a gated worker, the dispatcher waits for the
body's bounded inspection (the existing 8 MiB read-ahead) before admission so the
requested output is part of `reserve` and an impossible request can be refused
before queue entry.

Fail-open is deliberate in three cases:

1. **No metric.** The worker never exposed `vllm:kv_cache_usage_perc`, the last
   sample is disconnected or more than 15 seconds old, or the gauge is outside
   `0..1`. A missing measurement is not evidence of a full cache.
2. **Unknown prompt estimate.** A gzip body, an upload over the read-ahead, an
   unparseable body, or a non-chat endpoint leaves no body-derived estimate. A
   Content-Length fallback may still guide waiting, but it cannot prove
   impossibility; otherwise the prompt is unknown. The gate admits and records
   `prompt_unestimated`; it does not guess from partial bytes.
3. **Gate disabled.** Behaviour is exactly the previous path: no hold, no
   rejection, no telemetry polling solely for this feature.

The decision is recorded on the job and in structured logs
(`request_kv_held`, `request_kv_resumed`, `request_kv_fail_open`,
`request_kv_cannot_fit`). It does not enter the request/response body or the
durable inference dataset.

## Status and control API

`GET /gateway/status` and `GET /workers` include the following fields for every
worker. Both payloads also carry top-level `kv_gate_control: true` so a dashboard
can discover the action.

```json
"admission": {
  "kv_gate": {
    "enabled": true,
    "pool_tokens": 4765898,
    "output_reserve_tokens": 65536,
    "peer_slots": 7,
    "output_discount": 0.65
  },
  "kv_cache_usage": 0.42,
  "headroom_tokens": 2400496,
  "reserve_tokens": 363724.8,
  "reason": "fits",
  "telemetry_at": 1760000000000,
  "held_requests": 0
}
```

`kv_cache_usage` and `headroom_tokens` are null when the metric is absent,
stale or not applicable. The per-worker `headroom_tokens` and `reason` use a
zero-prompt request and the default reserve, so they show whether the worker's
own reservation alone fits. A held job in Current Jobs additionally shows its
own `requested_max_tokens`, `own_reserve_tokens`, `peer_reserve_tokens`,
`reserve_tokens`, `prompt_tokens_estimate` and `headroom_tokens`, which explains
that specific decision.

The private Unix control socket accepts `POST /set-kv-gate` with a worker id and
any subset of the five fields:

```json
{
  "id": "spark1",
  "enabled": true,
  "pool_tokens": 4765898,
  "output_reserve_tokens": 65536,
  "peer_slots": 7,
  "output_discount": 0.65
}
```

The patch is validated with the same `kvGateSettings` function used for config,
persisted in the worker registry with a mode-0600 backup, and applied to the next
dispatch evaluation without restarting the gateway. Unknown fields, invalid
values, a missing worker id and an empty patch are rejected. Enabling the first
gate starts the existing read-only `/metrics` collector; disabling the last one
stops polling that exists only for this feature. Inference clients and scoped
agent credentials cannot use this control. It has the same local operator,
loopback and control-socket boundary as the other worker actions. When dashboard
management controls are enabled, the same request is available through the
existing same-origin/CSRF bridge at `POST /api/workers/kv-gate`; no dashboard
HTML control is included in this change.

## Scope and limitations

- The metric is vLLM-specific. OpenAI-compatible workers that expose a different
  engine API (for example oMLX or TensorFold) have no `kv_cache_usage_perc` here;
  their gate stays fail-open and their status shows null. Extending the parser
  requires engine evidence, not a guessed field.
- The prompt estimate is a heuristic: characters divided by four and padded by
  10%, plus a flat image allowance and serialized tool/system text, or
  `Content-Length / 4` when the body cannot be inspected. It is intentionally
  coarse and not a replacement for the engine's own context accounting.
- The gate does not reserve memory on the worker. Peers outside Star Gate,
  requests already running, engine-internal reservations and blocks allocated
  between the scrape and dispatch can still change the real headroom. The
  `peer_slots`/`output_discount` reserve is the operator's allowance for that
  uncertainty.
- The gate does not alter byte-exact forwarding, durable affinity, per-worker
  FIFO admission or the no-automatic-replay contract. It adds timing, and at most
  one explicit pre-dispatch refusal for an impossible request.
- The dashboard API is exposed in this change; no dashboard HTML control is
  included.

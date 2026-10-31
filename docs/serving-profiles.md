# Per-worker serving defaults

`config.local.json` can opt workers into `serving_profiles`, keyed by worker ID.
The profile follows the selected worker on both pinned routes and pool dispatch.
It does not change endpoints or the server's model, kernel, MTP or concurrency.
The gateway status includes the loaded profiles; model metadata publishes input,
reasoning and output capabilities.

A profile can declare context and output ceilings, supported input modalities,
reasoning support and a set of sampling defaults. The values must describe the
reviewed server configuration; the profile does not change the server's model,
kernel, MTP or concurrency. Use the recipe's promoted values when the worker is
part of a `spark-ds41f` ring.

For unencoded `/v1/chat/completions` JSON requests, DSG fills omitted sampling
and thinking fields. Explicit values, including zero, false and null, survive.
An explicit top-level reasoning_effort is preserved without adding a competing
nested effort. Thinking disabled requests do not acquire a default effort.
Explicit invalid or conflicting options remain the backend's responsibility.
No output allowance is injected or clamped: max_tokens/max_completion_tokens
remain per-request values, subject to the server's actual remaining context.

Message, image and tool values stream without whole-request buffering. Only
small thinking metadata is retained for merging. Encoded bodies, other API
routes, and unusually large thinking metadata (over 64 KiB) pass through without
profile merging on that opaque content. Unprofiled workers retain passthrough.

This is a DSG default policy, not a Pi installation. Pi compaction, retries,
idle timeouts and client compatibility settings stay in the client. Applying
configuration requires a gateway core restart; the continuity door waits for
existing work to finish. Worker pauses are preserved.

# Token ledger

The **tokens processed** panel on the Rings tab is a display-only sum of token
work reported by the engines in Star Gate's own metric files. It creates no new
collector, endpoint or request-identifying record.

## What is counted

| Source row | Field | Meaning |
|---|---|---|
| `endpoint_phase` with `phase:"decode"` | `tokens` | Generation tokens for requests that completed in the observation interval, including thinking and answer tokens. |
| `endpoint_phase` with `phase:"prefill"` | `tokens` | Newly computed prompt tokens. Cached prompt tokens are excluded. |
| native `finish` | `generated` | Final generation-token count for one native-engine request. |
| native `prefill_done` | `new_tokens` | New prompt tokens for one native-engine request. |

Native `decode` progress rows are deliberately ignored: they repeat a
cumulative count for an in-flight request, so summing them would multiply one
answer many times. Native `prefill` chunk rows are ignored for the same reason.
`hardware` and power rows contribute nothing.

`finish` rows for rows with any outcome are counted because the engine still did
the generation. A row whose counters are missing, negative or not a safe integer
is skipped, not treated as zero.

## Windows and evidence

- **Today** is the current UTC metric-file day.
- **Total observed** covers every retained `metrics-YYYY-MM-DD.jsonl` file, from
  the oldest file date to the newest. It is not model lifetime, training volume
  or billing.
- `sampled_tokens` shows how much of the total came from engines that publish
  only sampled active rates. Those are estimates and are labelled separately.
- While the reader is catching up, the headline says **PARTIAL** and the footer
  says `Catching up`. A partial total is never presented as complete.
- The note on the panel says that direct engine clients are included and cached
  prompt tokens are excluded. Gateway attribution and engine totals can differ;
  this panel does not pretend they are the same accounting boundary.

If a machine publishes both endpoint metrics and native engine rows, both are
counted; the panel does not attempt cross-source deduplication because the two
formats do not share a request identity. Treat the total as engine-reported
work, not a billing ledger.

## Retention and state

Per-file totals and offsets live in the ignored private
`runtime/dashboard/token-ledger.json` (mode `0600`). A restart resumes from those
offsets instead of rescanning retained history. A replaced or truncated file is
rescanned from zero; malformed lines are counted and skipped. The reader has a
bounded per-poll byte budget so a large history catches up in the background
without blocking the two-second dashboard refresh.

The ledger stores only file names, byte offsets, anomalous-line counts and token
sums. It never stores prompts, completions, request identifiers, URLs or
credentials.

## What it does not prove

- Tokens are not GPU work, energy or cost. A cached prompt token still occupies
  context even though it is not counted as computed here.
- Model routing, cache reuse and direct clients can make engine totals differ
  from usage attributed to gateway requests.
- A missing day contributes nothing; the range footer shows the first and last
  day actually indexed.

`ds4-gateway/token-ledger.test.mjs` covers exact counting, ignored progress
rows, restart offsets, file replacement, malformed lines and an unavailable
directory. The panel is rendered by `renderTokenLedger` in `ui/ui.js`.

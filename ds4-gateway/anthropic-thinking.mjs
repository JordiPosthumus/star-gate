import {Transform, PassThrough} from 'node:stream';

const isObject = x => x !== null && typeof x === 'object' && !Array.isArray(x);

// Normalize Anthropic `/v1/messages` requests that send `thinking: {type: "enabled"}`
// without `budget_tokens` (e.g. DeepSeek Harness) into `{type: "adaptive"}`.
// Newer vLLM Anthropic schemas strictly require `budget_tokens >= 1024` for
// `type: "enabled"` (and cap reasoning at that budget), whereas `type: "adaptive"`
// pins no arbitrary token cap and honors `output_config.effort` cleanly.
// Requests that already specify `budget_tokens`, or use any other thinking mode,
// pass through unchanged. Large fields (messages/tools/images) stream without capture.
export function anthropicThinkingTransform(encoding, route) {
  const pathOnly = typeof route === 'string' ? route.split('?')[0] : '';
  if (pathOnly !== '/v1/messages' || (encoding && encoding !== 'identity')) return new PassThrough();
  let phase = 'start', keyBytes = [], key = null, depth = 0, quoted = false, escaped = false;
  let capturing = false, raw = [], out = [];
  const emit = b => { for (const byte of b) out.push(byte); };
  const flushCaptured = () => {
    const buf = Buffer.from(raw);
    let rewritten = null;
    try {
      const parsed = JSON.parse(buf.toString('utf8'));
      if (isObject(parsed) && parsed.type === 'enabled' && parsed.budget_tokens === undefined) {
        rewritten = Buffer.from(JSON.stringify({ ...parsed, type: 'adaptive' }));
      }
    } catch {}
    emit(rewritten ?? buf);
    capturing = false;
    raw = [];
  };
  return new Transform({
    transform(chunk, _enc, done) {
      try {
        out = [];
        for (const b of chunk) {
          if (phase === 'start') {
            out.push(b);
            if (b === 123) phase = 'key';
            else if (![9, 10, 13, 32].includes(b)) phase = 'end';
            continue;
          }
          if (phase === 'end') { out.push(b); continue; }
          if (phase === 'key') {
            out.push(b);
            if (!keyBytes.length && [9, 10, 13, 32].includes(b)) continue;
            if (!keyBytes.length && b === 125) { phase = 'end'; continue; }
            keyBytes.push(b);
            if (keyBytes.length === 1) { quoted = b === 34; escaped = false; continue; }
            if (escaped) { escaped = false; continue; }
            if (b === 92) { escaped = true; continue; }
            if (b === 34) {
              try { key = JSON.parse(Buffer.from(keyBytes).toString('utf8')); } catch { key = null; }
              phase = 'colon';
            }
            continue;
          }
          if (phase === 'colon') {
            out.push(b);
            if (b !== 58) {
              if (![9, 10, 13, 32].includes(b)) phase = 'end';
              continue;
            }
            capturing = key === 'thinking';
            raw = []; depth = 0; quoted = false; escaped = false; phase = 'value';
            continue;
          }
          if (phase === 'value') {
            if (!quoted && depth === 0 && (b === 44 || b === 125)) {
              if (capturing) flushCaptured();
              out.push(b);
              keyBytes = [];
              phase = b === 125 ? 'end' : 'key';
              continue;
            }
            if (capturing) {
              raw.push(b);
              if (raw.length > 8192) { emit(raw); raw = []; capturing = false; }
            } else {
              out.push(b);
            }
            if (quoted) {
              if (escaped) escaped = false;
              else if (b === 92) escaped = true;
              else if (b === 34) quoted = false;
            } else if (b === 34) quoted = true;
            else if (b === 123 || b === 91) depth++;
            else if (b === 125 || b === 93) depth--;
            continue;
          }
        }
        if (out.length) this.push(Buffer.from(out));
        done();
      } catch (e) { done(e); }
    },
    flush(done) {
      if (capturing && raw.length) this.push(Buffer.from(raw));
      done();
    },
  });
}

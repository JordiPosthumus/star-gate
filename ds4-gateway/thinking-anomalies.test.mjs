import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  classifyRequestShape,
  ThinkingTurnObserver,
  ThinkingAnomalyLedger,
} from './thinking-anomalies.mjs';
import { UsageObserver } from './usage-observer.mjs';

test('classifyRequestShape extracts closed-set workflow tags and retains zero raw text', () => {
  const tsErrBody = {
    messages: [
      { role: 'user', content: 'Fix src/GameCanvas.tsx hydration mismatch' },
      { role: 'assistant', content: '', tool_calls: [{ function: { name: 'run_command' } }] },
      { role: 'tool', content: 'src/GameCanvas.tsx(42,9): error TS2322: Type string is not assignable to number.\nCommand exited with code 2' },
    ],
    tools: [{ type: 'function', function: { name: 'run_command' } }, { type: 'function', function: { name: 'edit_file' } }],
  };
  const shape = classifyRequestShape(tsErrBody);
  assert.deepEqual(shape, {
    tool_profile: 'shell_edit',
    code_domain: 'ts_tsx',
    last_turn_signal: 'after_tool_error',
    message_count_bucket: '3_8',
  });

  const visionBody = {
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Read this chart' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
        ],
      },
    ],
  };
  assert.equal(classifyRequestShape(visionBody).tool_profile, 'vision');
});

test('ThinkingTurnObserver + UsageObserver track pivots and revisit spin without storing reasoning text', () => {
  const thinkingObserver = new ThinkingTurnObserver();
  const obs = new UsageObserver('/v1/chat/completions', { thinkingObserver });
  const spinLines = [];
  for (let i = 0; i < 22; i++) {
    spinLines.push('Wait, let me double check the boundary invariant on the cycle graph nodes again.\n');
    spinLines.push('Actually, hold on, what if the indegree is greater than one on that component?\n');
  }
  for (const ln of spinLines) {
    const chunk = Buffer.from(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning: ln } }] })}\n\n`);
    obs.accept(chunk);
  }
  obs.accept(Buffer.from(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '42' }, finish_reason: 'stop' }], usage: { prompt_tokens: 24000, completion_tokens: 3400, prompt_tokens_details: { cached_tokens: 18000 } } })}\n\ndata: [DONE]\n\n`));
  assert.equal(obs.finishState(), 'terminal');
  const sum = thinkingObserver.summary();
  assert.ok(sum.pivot_count >= 40, `expected >=40 pivots, got ${sum.pivot_count}`);
  assert.ok(sum.revisit_ratio >= 0.35, `expected revisit_ratio >= 0.35, got ${sum.revisit_ratio}`);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsg-think-anom-'));
  const filePath = path.join(tmpDir, 'thinking-anomalies.json');
  const ledger = new ThinkingAnomalyLedger({ filePath });
  const rec = ledger.record({
    client: 'dsh',
    worker: 'ds41f-ring',
    session: 'abcdef012345',
    shape: { tool_profile: 'shell_edit', code_domain: 'ts_tsx', last_turn_signal: 'after_tool_error', message_count_bucket: '9_24' },
    usage: obs.usage,
    thinkingChars: obs.thinkingCharacters,
    answerChars: obs.answerCharacters,
    toolChars: obs.toolCharacters,
    turnSummary: sum,
    outcome: 'complete',
    finishReason: obs.finish_reason,
  });
  assert.ok(rec.reasons.includes('high_spin_pivots'));
  assert.ok(rec.reasons.includes('post_tool_error_spike'));

  ledger.flushSync();
  const persistedRaw = fs.readFileSync(filePath, 'utf8');
  assert.ok(!persistedRaw.includes('indegree'), 'must never persist reasoning text');
  assert.ok(!persistedRaw.includes('GameCanvas'), 'must never persist prompt text');

  const reloaded = new ThinkingAnomalyLedger({ filePath }).snapshot();
  assert.equal(reloaded.total_turns, 1);
  assert.equal(reloaded.total_anomaly_turns, 1);
  assert.equal(reloaded.by_workflow_bucket[0].bucket_key, 'shell_edit|ts_tsx|16k_64k');

  // Verify `dsh`-style post-`tool_calls` SSE socket close is NOT flagged as `client_cancelled`,
  // whereas a genuine mid-think abort (`finishReason: null`) IS flagged.
  const normalToolClose = ledger.record({
    client: 'dsh',
    worker: 'ds41f-ring',
    session: 'abcdef012345',
    shape: { tool_profile: 'shell_edit', code_domain: 'python', last_turn_signal: 'tool_chain', message_count_bucket: '25_plus' },
    usage: { prompt_tokens: 72000, completion_tokens: 320 },
    thinkingChars: 400,
    answerChars: 0,
    toolChars: 800,
    turnSummary: { pivot_count: 0, revisit_ratio: 0 },
    outcome: 'client_cancelled',
    finishReason: 'tool_calls',
  });
  assert.deepEqual(normalToolClose.reasons, []);

  const midThinkAbort = ledger.record({
    client: 'dsh',
    worker: 'ds41f-ring',
    session: 'abcdef012345',
    shape: { tool_profile: 'shell_edit', code_domain: 'python', last_turn_signal: 'tool_chain', message_count_bucket: '25_plus' },
    usage: { prompt_tokens: 72000, completion_tokens: null },
    thinkingChars: 4800,
    answerChars: 0,
    toolChars: 0,
    turnSummary: { pivot_count: 5, revisit_ratio: 0.1 },
    outcome: 'client_cancelled',
    finishReason: null,
  });
  assert.deepEqual(midThinkAbort.reasons, ['client_cancelled']);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

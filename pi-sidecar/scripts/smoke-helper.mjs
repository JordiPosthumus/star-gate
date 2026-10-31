// Local smoke test for the SideCar helper. It uses a mock OpenAI-compatible
// endpoint and a temporary Git project, so it never calls a real Star Gate ring.
// Run: node pi-sidecar/scripts/smoke-helper.mjs
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildHelperInvocation, runHelper } from '../lib/helper.mjs';
import { parseReview } from '../lib/review.mjs';
import { ensureSandbox, writePrompt } from '../lib/sandbox.mjs';

const project = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-smoke-project-'));
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-smoke-sandbox-'));
execFileSync('git', ['init', '-q'], { cwd: project });
let requests = 0;
const server = http.createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  requests++;
  const input = JSON.parse(body || '{}');
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  const id = `smoke-${requests}`;
  const send = chunk => res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  if (requests === 1) {
    send({ id, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });
    send({ id, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_status', type: 'function', function: { name: 'sidecar_readonly', arguments: '{"action":"git_status"}' } }] }, finish_reason: null }] });
    send({ id, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
  } else {
    const text = JSON.stringify({ summary: 'No evidence-backed findings.', findings: [] });
    send({ id, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] });
    send({ id, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  }
  res.write('data: [DONE]\n\n');
  res.end();
});

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
try {
  const port = server.address().port;
  const config = {
    stargate_url: `http://127.0.0.1:${port}/v1`,
    api_key: 'smoke-key',
    sandbox,
    model_context: 1_048_576,
    model_max_tokens: 32_768,
    helper_thinking: 'off',
  };
  ensureSandbox(sandbox);
  const promptPath = writePrompt(config, 'smoke', 'Review this repository.');
  const invocation = buildHelperInvocation({
    config,
    project,
    promptPath,
    model: 'deepseek-v4.1-flash',
  });
  const result = await runHelper(invocation, { timeout: 30_000 });
  const review = parseReview(result.text);
  console.log(JSON.stringify({ requests, findings: review.findings.length, summary: review.summary, tools: requests > 1 ? 'tool result returned' : 'missing' }, null, 2));
  if (requests < 2) process.exitCode = 1;
} finally {
  server.close();
  fs.rmSync(project, { recursive: true, force: true });
  fs.rmSync(sandbox, { recursive: true, force: true });
}

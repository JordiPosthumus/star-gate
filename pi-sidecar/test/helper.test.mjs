import test from 'node:test';
import assert from 'node:assert/strict';
import { buildHelperInvocation, helperPrompt, parseHelperJsonLines } from '../lib/helper.mjs';

const config = {
  stargate_url: 'http://127.0.0.1:30000/v1',
  api_key: 'local-key',
  sandbox: '/tmp/SideCar',
  model_context: 1_048_576,
  model_max_tokens: 32_768,
  helper_thinking: 'low',
};

test('helper invocation is read-only and keeps credentials out of argv', () => {
  const invocation = buildHelperInvocation({
    config,
    project: '/repo',
    promptPath: '/tmp/SideCar/prompts/review.md',
    model: 'deepseek-v4.1-flash',
    route: 'sidecar-ring2',
    sessionKey: 'sidecar:review-1',
    piBin: '/usr/local/bin/pi',
  });
  assert.equal(invocation.command, '/usr/local/bin/pi');
  assert.equal(invocation.cwd, '/repo');
  assert.ok(invocation.args.includes('--no-session'));
  assert.ok(invocation.args.includes('--no-extensions'));
  assert.ok(invocation.args.includes('read,grep,find,ls,sidecar_readonly'));
  assert.ok(!invocation.args.join(' ').includes('bash'));
  assert.ok(!invocation.args.includes('write'));
  assert.ok(invocation.args.includes('sidecar-stargate/deepseek-v4.1-flash'));
  assert.ok(invocation.args.includes('--append-system-prompt'));
  assert.equal(invocation.env.SIDECAR_API_KEY, 'local-key');
  assert.equal(invocation.env.SIDECAR_ROUTE, 'sidecar-ring2');
  assert.equal(invocation.env.SIDECAR_SESSION_KEY, 'sidecar:review-1');
  assert.ok(!invocation.args.join(' ').includes('local-key'));
  assert.match(helperPrompt('brief text'), /read-only background reviewer/);
  assert.match(helperPrompt('brief text'), /brief text/);
});

test('helper output parser chooses the final non-empty assistant text', () => {
  const parsed = parseHelperJsonLines([
    JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'first' }], usage: { input: 1 } } }),
    JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'toolCall', name: 'read' }] } }),
    JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '{"findings":[]}' }], usage: { input: 2, output: 3 } } }),
  ].join('\n'));
  assert.equal(parsed.text, '{"findings":[]}');
  assert.deepEqual(parsed.usage, { input: 2, output: 3 });
  assert.equal(parsed.error, null);
});

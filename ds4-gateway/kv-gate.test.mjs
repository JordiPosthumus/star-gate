import test from 'node:test';
import assert from 'node:assert/strict';
import {
  IMAGE_TOKENS, kvAdmissionHeadroom, kvGateSettings,
  promptTokensEstimateFromContentLength, promptTokensFromBody, resolveKvGate,
} from './kv-gate.mjs';
import {workerConfig} from './worker-config.mjs';

const settings = {
  enabled: true,
  pool_tokens: 4765898,
  output_reserve_tokens: 65536,
  peer_slots: 7,
  output_discount: 0.65,
};
const worker = {id: 'fixture', backend: 'openai', url: 'http://127.0.0.1:39001/v1'};

test('the KV admission formula admits a small chat and holds a 600K prompt at the same usage', () => {
  const small = kvAdmissionHeadroom(settings, 0.9, 100);
  assert.equal(small.admitted, true);
  assert.equal(small.reason, 'fits');
  assert.equal(small.reserve_tokens, 65536 + 65536 * 7 * 0.65);
  assert.equal(small.used_tokens, 0.9 * 4765898 + 100 + 363724.8);
  assert.equal(small.headroom_tokens, 112765);

  const large = kvAdmissionHeadroom(settings, 0.9, 600000);
  assert.equal(large.admitted, false);
  assert.equal(large.reason, 'insufficient_kv');
  assert.equal(large.headroom_tokens, -487135);
  // Same worker, same gauge, same reserve: only the prompt estimate changed.
  assert.equal(large.kv_cache_usage, small.kv_cache_usage);
  assert.equal(large.reserve_tokens, small.reserve_tokens);
});

test('a requested max_tokens above the reserved output raises the reserve instead of rejecting', () => {
  const defaultReserve = kvAdmissionHeadroom(settings, 0.1, 100);
  const largeOutput = kvAdmissionHeadroom(settings, 0.1, 100, 600000);
  assert.equal(largeOutput.requested_max_tokens, 600000);
  assert.equal(largeOutput.own_reserve_tokens, 600000);
  assert.equal(largeOutput.peer_reserve_tokens, 65536 * 7 * 0.65);
  assert.equal(largeOutput.reserve_tokens, 600000 + 65536 * 7 * 0.65);
  assert.equal(largeOutput.admitted, true);
  assert.equal(largeOutput.reason, 'fits');
  assert.ok(largeOutput.headroom_tokens < defaultReserve.headroom_tokens);
  // A requested output below the configured reserve is not a discount.
  const smallOutput = kvAdmissionHeadroom(settings, 0.1, 100, 1000);
  assert.equal(smallOutput.own_reserve_tokens, 65536);
  assert.equal(smallOutput.reserve_tokens, defaultReserve.reserve_tokens);
});

test('cannot_fit is a permanent refusal, distinct from a temporary insufficient-KV hold', () => {
  const gate = {...settings, pool_tokens: 100000, output_reserve_tokens: 1000, peer_slots: 1, output_discount: 0};
  const temporary = kvAdmissionHeadroom(gate, 0.5, 99000);
  assert.equal(temporary.admitted, false);
  assert.equal(temporary.reason, 'insufficient_kv');
  assert.ok(temporary.headroom_tokens < 0);

  const impossible = kvAdmissionHeadroom(gate, 0.5, 99001);
  assert.equal(impossible.admitted, false);
  assert.equal(impossible.reason, 'cannot_fit');
  assert.equal(impossible.needed_tokens, 100001);
  assert.equal(impossible.headroom_tokens, -1);

  const outputImpossible = kvAdmissionHeadroom(gate, 0.5, 0, 200000);
  assert.equal(outputImpossible.admitted, false);
  assert.equal(outputImpossible.reason, 'cannot_fit');
  assert.equal(outputImpossible.needed_tokens, 200000);

  // An impossible prompt is refused even when the KV metric is missing.
  const noMetric = kvAdmissionHeadroom(gate, null, 99001);
  assert.equal(noMetric.admitted, false);
  assert.equal(noMetric.reason, 'cannot_fit');

  // An unknown prompt cannot prove impossibility, so it still fails open.
  const unknownPrompt = kvAdmissionHeadroom(gate, 0.5, null, 200000);
  assert.equal(unknownPrompt.admitted, true);
  assert.equal(unknownPrompt.reason, 'prompt_unestimated');
});

test('headroom is floored for display while the admission boundary uses the raw formula', () => {
  const gate = {...settings, pool_tokens: 1000, output_reserve_tokens: 10, peer_slots: 1, output_discount: 0.5};
  const value = kvAdmissionHeadroom(gate, 0.5, 1);
  assert.equal(value.headroom_tokens, 484);
  const fractional = kvAdmissionHeadroom(gate, 0.5, 0);
  assert.equal(fractional.headroom_tokens, 485);
  assert.equal(fractional.admitted, true);
});

test('missing metric, unknown prompt length and a disabled gate all fail open with a recorded reason', () => {
  const noMetric = kvAdmissionHeadroom(settings, null, 100);
  assert.equal(noMetric.admitted, true);
  assert.equal(noMetric.reason, 'metric_unavailable');
  assert.equal(noMetric.headroom_tokens, null);

  const outOfRange = kvAdmissionHeadroom(settings, 1.01, 100);
  assert.equal(outOfRange.admitted, true);
  assert.equal(outOfRange.reason, 'metric_unavailable');

  const unestimated = kvAdmissionHeadroom(settings, 0.99, null);
  assert.equal(unestimated.admitted, true);
  assert.equal(unestimated.reason, 'prompt_unestimated');

  const disabled = kvAdmissionHeadroom(resolveKvGate({enabled: false, pool_tokens: 100}), 1, 100000, 100000);
  assert.equal(disabled.admitted, true);
  assert.equal(disabled.reason, 'gate_disabled');
  assert.equal(disabled.headroom_tokens, null);
});

test('Content-Length estimates prompt tokens at four bytes per token and stays unknown otherwise', () => {
  assert.equal(promptTokensEstimateFromContentLength('0'), 0);
  assert.equal(promptTokensEstimateFromContentLength('4'), 1);
  assert.equal(promptTokensEstimateFromContentLength('5'), 2);
  assert.equal(promptTokensEstimateFromContentLength('4000'), 1000);
  for (const value of [undefined, null, '', '-1', '1.5', 'not-a-number']) {
    assert.equal(promptTokensEstimateFromContentLength(value), null);
  }
});

test('chat text estimates are in a sane band and images cost a flat allowance', () => {
  const text = promptTokensFromBody({messages: [{role: 'user', content: 'x'.repeat(4000)}]});
  assert.equal(text.textChars, 4000);
  assert.equal(text.images, 0);
  assert.ok(text.tokens >= 1000 && text.tokens <= 1200);
  assert.equal(text.tokens, 1100);

  const textOnly = promptTokensFromBody({messages: [{role: 'user', content: 'hello world'}]});
  const withImage = promptTokensFromBody({messages: [{role: 'user', content: [
    {type: 'text', text: 'hello world'},
    {type: 'image_url', image_url: {url: `data:image/png;base64,${'A'.repeat(1_500_000)}`}},
  ]}]});
  assert.equal(withImage.images, 1);
  assert.equal(withImage.textChars, textOnly.textChars);
  assert.equal(withImage.tokens - textOnly.tokens, IMAGE_TOKENS);
});

test('a 1.5 MB base64 image with 500 characters stays near 2,100 tokens, not millions', () => {
  const estimate = promptTokensFromBody({messages: [{role: 'user', content: [
    {type: 'text', text: 'x'.repeat(500)},
    {type: 'image_url', image_url: {url: `data:image/png;base64,${'A'.repeat(1_500_000)}`}},
  ]}]});
  assert.equal(estimate.textChars, 500);
  assert.equal(estimate.images, 1);
  assert.equal(estimate.tokens, IMAGE_TOKENS + Math.ceil(500 / 4 * 1.1));
  assert.ok(Math.abs(estimate.tokens - 2100) < 500, `expected roughly 2,100, got ${estimate.tokens}`);
  assert.ok(estimate.tokens < 10_000, 'base64 length must not become a token count');
});

test('tools, tool_choice, tool_calls and system messages contribute prompt text', () => {
  const toolCalls = [{id: 'c1', type: 'function', function: {name: 'weather', arguments: '{"city":"Paris"}'}}];
  const tools = [{type: 'function', function: {name: 'weather', description: 'Look up weather', parameters: {type: 'object'}}}];
  const system = {role: 'system', content: 'Be concise.'};
  const estimate = promptTokensFromBody({
    messages: [
      system,
      {role: 'user', content: 'Weather?'},
      {role: 'assistant', content: null, tool_calls: toolCalls},
      {role: 'tool', tool_call_id: 'c1', content: '{"temp":20}'},
    ],
    tools,
    tool_choice: 'auto',
  });
  const jsonLength = value => JSON.stringify(value).length;
  assert.equal(estimate.textChars,
    jsonLength(system) + 'Weather?'.length + '{"temp":20}'.length +
    jsonLength(toolCalls) + jsonLength(tools) + jsonLength('auto'));
  assert.equal(estimate.tokens, Math.ceil(estimate.textChars / 4 * 1.1));
  assert.equal(promptTokensFromBody({messages: [], system: 'sys', developer: 'dev'}).textChars,
    jsonLength('sys') + jsonLength('dev'));
});

test('Anthropic /v1/messages content blocks (image, tool_use, tool_result, thinking) are estimated accurately', () => {
  const estimate = promptTokensFromBody({
    system: 'You are helpful.',
    messages: [
      {role: 'user', content: [
        {type: 'text', text: 'x'.repeat(400)},
        {type: 'image', source: {type: 'base64', media_type: 'image/png', data: 'A'.repeat(1_000_000)}},
      ]},
      {role: 'assistant', content: [
        {type: 'thinking', thinking: 't'.repeat(200)},
        {type: 'tool_use', id: 'tu_1', name: 'read_file', input: {path: 'README.md'}},
      ]},
      {role: 'user', content: [
        {type: 'tool_result', tool_use_id: 'tu_1', content: [
          {type: 'text', text: 'r'.repeat(400)},
          {type: 'image', source: {type: 'base64', media_type: 'image/jpeg', data: 'B'.repeat(500_000)}},
        ]},
      ]},
    ],
  });
  assert.equal(estimate.images, 2, 'both base64 Anthropic images cost the flat allowance, not text bytes');
  assert.ok(estimate.textChars >= 1000 && estimate.textChars < 2000, `expected textChars ~1100, got ${estimate.textChars}`);
  assert.ok(estimate.tokens >= 2 * IMAGE_TOKENS + 250 && estimate.tokens < 2 * IMAGE_TOKENS + 600);
});

test('a Content-Length fallback never produces cannot_fit', () => {
  const gate = {...settings, pool_tokens: 1000, output_reserve_tokens: 100, peer_slots: 1, output_discount: 0};
  const fallback = kvAdmissionHeadroom(gate, 0.5, 5000, null, false);
  assert.equal(fallback.admitted, true);
  assert.equal(fallback.reason, 'prompt_unestimated');
  assert.equal(fallback.prompt_tokens_estimate, null);
  assert.equal(fallback.needed_tokens, null);
  const near = kvAdmissionHeadroom(gate, 0.5, 950, null, false);
  assert.equal(near.admitted, true);
  assert.equal(near.reason, 'prompt_unestimated');
  const fromBody = kvAdmissionHeadroom(gate, 0.5, 5000, null, true);
  assert.equal(fromBody.admitted, false);
  assert.equal(fromBody.reason, 'cannot_fit');
});

test('worker admission config is optional, off by default and strictly validated', () => {
  assert.deepEqual(workerConfig(worker).admission, undefined);
  assert.deepEqual(workerConfig({...worker, admission: {kv_gate: {enabled: false}}}).admission, {kv_gate: {enabled: false}});
  assert.deepEqual(workerConfig({...worker, admission: {kv_gate: settings}}).admission, {kv_gate: settings});
  // Disabled but pre-configured knobs remain visible to status.
  const preconfigured = {enabled: false, pool_tokens: 1000, output_reserve_tokens: 10, peer_slots: 1, output_discount: 0.5};
  assert.deepEqual(workerConfig({...worker, admission: {kv_gate: preconfigured}}).admission, {kv_gate: preconfigured});
  assert.deepEqual({...resolveKvGate(preconfigured)}, preconfigured);
  assert.deepEqual({...resolveKvGate(undefined)}, {
    enabled: false, pool_tokens: null, output_reserve_tokens: null,
    peer_slots: null, output_discount: null,
  });

  for (const bad of [
    {kv_gate: null},
    {kv_gate: []},
    {kv_gate: {enabled: 'true'}},
    {kv_gate: {...settings, pool_tokens: 0}},
    {kv_gate: {...settings, pool_tokens: -1}},
    {kv_gate: {...settings, pool_tokens: 1.5}},
    {kv_gate: {...settings, pool_tokens: '1'}},
    {kv_gate: {...settings, output_reserve_tokens: 0}},
    {kv_gate: {...settings, peer_slots: 0}},
    {kv_gate: {...settings, output_discount: -0.01}},
    {kv_gate: {...settings, output_discount: 1.01}},
    {kv_gate: {...settings, output_discount: '0.5'}},
    {kv_gate: {...settings, max_output_tokens: 1}},
    {kv_gate: {...settings, unknown: 1}},
    {unknown: {}},
    {},
  ]) {
    assert.throws(() => workerConfig({...worker, admission: bad}), /admission|kv_gate/);
  }
  for (const key of ['pool_tokens', 'output_reserve_tokens', 'peer_slots', 'output_discount']) {
    const missing = {...settings};
    delete missing[key];
    assert.throws(() => kvGateSettings(missing), new RegExp(`${key} is required`));
  }
});

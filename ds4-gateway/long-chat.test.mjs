import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LONG_CHAT_FIELDS, countInFlightLong, isLongChat, longChatAdmission, longChatSettings, resolveLongChat,
} from './long-chat.mjs';
import {workerConfig} from './worker-config.mjs';

const settings = { enabled: true, min_prompt_tokens: 64000, slots: 2 };
const worker = {id: 'fixture', backend: 'openai', url: 'http://127.0.0.1:39001/v1'};

test('two long chats are admitted and the third is held, while short prompts are unaffected', () => {
  assert.equal(longChatAdmission(settings, 0, 300000).admitted, true);
  assert.equal(longChatAdmission(settings, 1, 300000).admitted, true);
  const third = longChatAdmission(settings, 2, 300000);
  assert.equal(third.admitted, false);
  assert.equal(third.reason, 'long_chat_slots_busy');
  assert.equal(longChatAdmission(settings, 2, 1000).admitted, true);
  assert.equal(longChatAdmission(settings, 2, 1000).reason, 'below_threshold');
});

test('the threshold is inclusive: a prompt exactly at the limit is a long chat', () => {
  assert.equal(isLongChat(settings, 64000), true);
  assert.equal(isLongChat(settings, 63999), false);
  assert.equal(longChatAdmission(settings, 2, 64000).admitted, false);
});

test('an unknown prompt size never holds, matching the KV gate failing open', () => {
  for (const value of [null, undefined, 'many', {}]) {
    const decision = longChatAdmission(settings, 99, value);
    assert.equal(decision.admitted, true);
    assert.equal(decision.reason, 'prompt_unestimated');
  }
});

test('a disabled limiter admits everything and still reports its configured numbers', () => {
  const decision = longChatAdmission({enabled: false, min_prompt_tokens: 64000, slots: 2}, 99, 900000);
  assert.equal(decision.admitted, true);
  assert.equal(decision.reason, 'disabled');
  assert.equal(decision.slots, 2);
  assert.equal(decision.min_prompt_tokens, 64000);
});

test('a half-configured limiter fails open rather than holding work it cannot judge', () => {
  const decision = longChatAdmission({enabled: true, slots: 2}, 99, 900000);
  assert.equal(decision.admitted, true);
  assert.equal(decision.reason, 'settings_incomplete');
  assert.equal(decision.min_prompt_tokens, null);
});

test('a garbage in-flight count is sanitised to zero instead of fabricating a hold', () => {
  for (const value of [-3, 1.5, null, undefined, 'two', {}]) {
    assert.equal(longChatAdmission(settings, value, 900000).in_flight, 0);
    assert.equal(longChatAdmission(settings, value, 900000).admitted, true);
  }
});

test('settings validation accepts a complete limiter and rejects malformed knobs', () => {
  assert.deepEqual(longChatSettings(settings), settings);
  assert.deepEqual(longChatSettings({enabled: false}), {enabled: false});
  assert.throws(() => longChatSettings(null), /must be an object/);
  assert.throws(() => longChatSettings({enabled: true, slots: 2, extra: 1}), /Unsupported admission\.long_chat field: extra/);
  assert.throws(() => longChatSettings({enabled: 'yes', slots: 2, min_prompt_tokens: 1}), /enabled must be boolean/);
  assert.throws(() => longChatSettings({enabled: true, slots: 0, min_prompt_tokens: 1}), /slots must be a positive whole number/);
  assert.throws(() => longChatSettings({enabled: true, slots: 2}), /min_prompt_tokens is required/);
  assert.throws(() => longChatSettings({enabled: true, min_prompt_tokens: 64000}), /slots is required/);
});

test('resolveLongChat keeps configured numbers visible and nulls invalid ones', () => {
  assert.deepEqual(resolveLongChat(undefined), {enabled: false, min_prompt_tokens: null, slots: null});
  assert.deepEqual(resolveLongChat({enabled: false, min_prompt_tokens: 64000, slots: 2}),
    {enabled: false, min_prompt_tokens: 64000, slots: 2});
  assert.deepEqual(resolveLongChat({enabled: true, min_prompt_tokens: -1, slots: 2.5}),
    {enabled: true, min_prompt_tokens: null, slots: null});
  assert.equal(Object.isFrozen(resolveLongChat(settings)), true);
});

test('countInFlightLong trusts a recorded decision over a later estimate', () => {
  const jobs = [
    { promptTokensEstimate: 300000 },
    { promptTokensEstimate: 300000, longChat: { admitted: true } },
    { promptTokensEstimate: 300000, longChat: { admitted: false } },
    { promptTokensEstimate: 1000 },
    { longChat: { admitted: true } },
    null,
    'fixture',
    {},
  ];
  assert.equal(countInFlightLong(jobs, settings), 3);
  assert.equal(countInFlightLong([], settings), 0);
  assert.equal(countInFlightLong(null, settings), 0);
  assert.equal(countInFlightLong(jobs, { enabled: false }), 0);
});

test('countInFlightLong never counts short or fail-open admitted jobs as long chats', () => {
  const shortAdmitted = longChatAdmission(settings, 0, 5000);
  const unestimatedAdmitted = longChatAdmission(settings, 0, null);
  const longAdmitted = longChatAdmission(settings, 0, 90000);
  const longHeld = longChatAdmission(settings, 2, 90000);
  const jobs = [
    { promptTokensEstimate: 5000, longChat: { ...shortAdmitted, at: 1 } },
    { promptTokensEstimate: 5000, longChat: { ...shortAdmitted, at: 2 } },
    { promptTokensEstimate: 5000, longChat: { ...shortAdmitted, at: 3 } },
    { promptTokensEstimate: 5000, longChat: { ...shortAdmitted, at: 4 } },
    { promptTokensEstimate: null, longChat: { ...unestimatedAdmitted, at: 5 } },
    { promptTokensEstimate: 90000, longChat: { ...longAdmitted, at: 6 } },
    { promptTokensEstimate: 90000, longChat: { ...longHeld, at: 7 } },
  ];
  assert.equal(countInFlightLong(jobs, settings), 1, 'only the admitted >=64K job occupies a long-chat slot');
});

test('warm short-delta continuations bypass and do not occupy heavy cold-prefill LongChat slots', () => {
  const warmDecision = longChatAdmission(settings, 2, 250000, {warmShortDelta: true});
  assert.equal(warmDecision.admitted, true);
  assert.equal(warmDecision.reason, 'warm_short_delta');
  const coldDecision = longChatAdmission(settings, 2, 250000, {warmShortDelta: false});
  assert.equal(coldDecision.admitted, false);
  assert.equal(coldDecision.reason, 'long_chat_slots_busy');
  const jobs = [
    {promptTokensEstimate: 250000, longChat: {...warmDecision, at: 1}},
    {promptTokensEstimate: 250000, longChat: {...longChatAdmission(settings, 0, 250000), at: 2}},
  ];
  assert.equal(countInFlightLong(jobs, settings), 1, 'warm short-delta turn must not consume a heavy LongChat slot');
});

test('countInFlightLong reads the estimate from the KV admission record too', () => {
  const jobs = [{ kvAdmission: { prompt_tokens_estimate: 200000 } }, { kvAdmission: { prompt_tokens_estimate: 500 } }];
  assert.equal(countInFlightLong(jobs, settings), 1);
});

test('workerConfig round-trips a long_chat block beside kv_gate', () => {
  const configured = workerConfig({
    ...worker,
    admission: {
      kv_gate: { enabled: false },
      long_chat: settings,
    },
  });
  assert.deepEqual(configured.admission.long_chat, settings);
  assert.equal(configured.admission.kv_gate.enabled, false);
});

test('workerConfig rejects an unknown admission field', () => {
  assert.throws(
    () => workerConfig({ ...worker, admission: { kv_gate: { enabled: false }, long_chats: settings } }),
    /Unsupported admission field: long_chats/,
  );
  assert.equal(LONG_CHAT_FIELDS.length, 3);
});

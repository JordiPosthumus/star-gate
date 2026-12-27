import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {AffinityStore} from './gateway.mjs';
import {chooseTransplant,SessionTransplant,validateSessionTransplantConfig} from './session-transplant.mjs';

const keyOf = n => n.toString(16).padStart(64, '0');
const KEY = keyOf(1);
const KEY2 = keyOf(2);

const ring = (id, {tokens = 0, completed = 0, knownWork = completed, active = [], queuedCount = 0, parkedCount = 0, ...rest} = {}) => ({
  id, healthy: true, drained: false, quarantine: null, recovering: false, removed: false,
  directReserved: false, effectiveDispatch: 8, active, queuedCount, parkedCount,
  queuedKeys: [], parkedKeys: [],
  work: {completed, knownWork, tokens, promptTokens: tokens, cachedTokens: 0, cacheKnown: completed},
  ...rest,
});

const activeJob = (key = KEY, promptTokens = 10000, overrides = {}) => ({
  key, jobId: 'req-1', route: '/v1/chat/completions', modelRoute: null,
  promptTokens, promptKnown: true, dispatchedAt: 100, client: 'pi',
  eligibleDestinations: ['ring2'], ...overrides,
});

const policyConfig = {
  minShare: 0.35, minBusyFinishes: 20, maxPromptTokens: 65536,
  minPreviousTurns: 2, cooldownMs: 3600000, maxPerDay: 2, confirmations: 2,
};

function input(overrides = {}) {
  return {
    now: 1_000_000,
    config: policyConfig,
    rings: [
      ring('ring1', {tokens: 100000, completed: 30, knownWork: 30, active: [activeJob()]}),
      ring('ring2', {tokens: 10000, completed: 5, knownWork: 5}),
    ],
    sessions: {[KEY]: {home: 'ring1', moveCount: 0, turns: 3}},
    waitingKeys: [],
    lastMoveAt: null,
    movesLast24h: 0,
    ...overrides,
  };
}

test('balanced rings do not produce a candidate', () => {
  const value = input({rings: [
    ring('ring1', {tokens: 100000, completed: 30, knownWork: 30, active: [activeJob()]}),
    ring('ring2', {tokens: 50000, completed: 20, knownWork: 20}),
  ]});
  const decision = chooseTransplant(value);
  assert.equal(decision.reason, 'work_is_balanced');
  assert.equal(decision.candidate, null);
});

test('underutilized quiet ring with an active, established conversation is a candidate', () => {
  const decision = chooseTransplant(input());
  assert.equal(decision.reason, 'candidate');
  assert.equal(decision.source, 'ring1');
  assert.equal(decision.destination, 'ring2');
  assert.equal(decision.candidate.key, KEY);
  assert.equal(decision.candidate.promptTokens, 10000);
  assert.equal(decision.candidate.turns, 3);
});

test('busy ring needs enough completed work', () => {
  const decision = chooseTransplant(input({rings: [
    ring('ring1', {tokens: 100000, completed: 10, knownWork: 10, active: [activeJob()]}),
    ring('ring2', {tokens: 10000, completed: 5, knownWork: 5}),
  ]}));
  assert.equal(decision.reason, 'insufficient_source_work');
});

test('missing usage is unknown, not zero work', () => {
  const decision = chooseTransplant(input({rings: [
    ring('ring1', {tokens: 100000, completed: 30, knownWork: 5, active: [activeJob()]}),
    ring('ring2', {tokens: 10000, completed: 5, knownWork: 5}),
  ]}));
  assert.equal(decision.reason, 'source_usage_unknown');
});

test('destination usage is unknown when it completed work without usage', () => {
  const decision = chooseTransplant(input({rings: [
    ring('ring1', {tokens: 100000, completed: 30, knownWork: 30, active: [activeJob()]}),
    ring('ring2', {tokens: 0, completed: 5, knownWork: 0}),
  ]}));
  assert.equal(decision.reason, 'destination_usage_unknown');
});

test('destination needs one free dispatch slot, not an idle ring', () => {
  const withDestination = overrides => input({rings: [
    ring('ring1', {tokens: 100000, completed: 30, knownWork: 30, active: [activeJob()]}),
    ring('ring2', {tokens: 10000, completed: 5, knownWork: 5, ...overrides}),
  ]});
  assert.equal(chooseTransplant(withDestination({active: [activeJob(KEY2, 5000)]})).reason, 'candidate');
  for (const [overrides, reason] of [
    [{active: Array.from({length: 8}, (_, index) => activeJob(keyOf(10 + index), 5000))}, 'destination_busy'],
    [{queuedCount: 1}, 'destination_has_queued_work'],
    [{parkedCount: 1}, 'destination_has_queued_work'],
    [{turnReservations: 1}, 'destination_turn_reserved'],
    [{directReserved: true}, 'destination_reserved'],
    [{effectiveDispatch: 0}, 'destination_no_dispatch_capacity'],
  ]) {
    assert.equal(chooseTransplant(withDestination(overrides)).reason, reason);
  }
});

test('a one-shot or already-moved conversation is not a candidate', () => {
  assert.equal(chooseTransplant(input({sessions: {[KEY]: {home: 'ring1', moveCount: 0, turns: 1}}})).reason, 'no_active_candidate');
  assert.equal(chooseTransplant(input({sessions: {[KEY]: {home: 'ring1', moveCount: 1, turns: 9}}})).reason, 'no_active_candidate');
});

test('a prompt over the cap is not a candidate', () => {
  const decision = chooseTransplant(input({rings: [
    ring('ring1', {tokens: 100000, completed: 30, knownWork: 30, active: [activeJob(KEY, 70000)]}),
    ring('ring2', {tokens: 10000, completed: 5, knownWork: 5}),
  ]}));
  assert.equal(decision.reason, 'no_active_candidate');
});

test('queued, parked, duplicate-active, and route-incompatible work abstains', () => {
  assert.equal(chooseTransplant(input({waitingKeys: [KEY]})).reason, 'no_active_candidate');
  assert.equal(chooseTransplant(input({rings: [
    ring('ring1', {tokens: 100000, completed: 30, knownWork: 30, active: [activeJob(KEY), activeJob(KEY, 12000)]}),
    ring('ring2', {tokens: 10000, completed: 5, knownWork: 5}),
  ]})).reason, 'no_active_candidate');
  assert.equal(chooseTransplant(input({rings: [
    ring('ring1', {tokens: 100000, completed: 30, knownWork: 30, active: [activeJob(KEY, 10000, {eligibleDestinations: []})]}),
    ring('ring2', {tokens: 10000, completed: 5, knownWork: 5}),
  ]})).reason, 'no_active_candidate');
});

test('cooldown and rolling daily cap abstain', () => {
  assert.equal(chooseTransplant(input({lastMoveAt: 1_000_000 - 1000})).reason, 'cooldown');
  assert.equal(chooseTransplant(input({movesLast24h: 2})).reason, 'daily_cap');
});

test('the smallest active prompt wins when several conversations are eligible', () => {
  const decision = chooseTransplant(input({
    rings: [
      ring('ring1', {tokens: 100000, completed: 30, knownWork: 30, active: [activeJob(KEY, 20000), activeJob(KEY2, 8000)]}),
      ring('ring2', {tokens: 10000, completed: 5, knownWork: 5}),
    ],
    sessions: {[KEY]: {home: 'ring1', moveCount: 0, turns: 3}, [KEY2]: {home: 'ring1', moveCount: 0, turns: 3}},
  }));
  assert.equal(decision.reason, 'candidate');
  assert.equal(decision.candidate.key, KEY2);
  assert.equal(decision.candidate.promptTokens, 8000);
});

test('a transient destination busy sample does not discard a confirmed proposal', () => {
  const env = fakeEnvironment();
  try {
    for (let i = 0; i < 3; i++) env.finish('ring1');
    env.transplant.evaluate();
    assert.equal(env.transplant.status().proposal.count, 1);
    env.node2.slots = Array.from({length: 8}, (_, index) => ({active: {key: keyOf(20 + index), id: `dest-active-${index}`, route: '/v1/chat/completions', promptTokensEstimate: 5000, promptEstimateFromBody: true}}));
    env.transplant.evaluate();
    assert.equal(env.calls.length, 0);
    assert.equal(env.transplant.status().last_evaluation.reason, 'destination_busy');
    assert.equal(env.transplant.status().proposal.count, 1, 'transient destination capacity must not reset the confirmation');
    env.node2.slots = [{}];
    env.transplant.evaluate();
    assert.equal(env.calls.length, 1, 'the same proposal applies when a free slot returns');
    assert.equal(env.calls[0].node, 'ring2');
  } finally {
    env.transplant.shutdown?.();
    fs.rmSync(env.directory, {recursive: true, force: true});
  }
});

test('configuration validation rejects unsafe values', () => {
  assert.throws(() => validateSessionTransplantConfig({session_transplant_rings: ['a']}), /exactly two/);
  assert.throws(() => validateSessionTransplantConfig({session_transplant_min_share: 2}), /0 to 1/);
  assert.throws(() => validateSessionTransplantConfig({session_transplant_mode: 'automatic'}), /observe or active/);
  assert.throws(() => validateSessionTransplantConfig({session_transplant_max_prompt_tokens: 0}), /positive whole/);
});

test('AffinityStore transplant is atomic and set preserves the one-way guard', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsg-transplant-'));
  const file = path.join(directory, 'affinity.json');
  const store = new AffinityStore(file);
  try {
    store.set(KEY, 'ring1');
    const movedAt = new Date().toISOString();
    store.transplant(KEY, 'ring2', {moved_at: movedAt, moved_from: 'ring1', move_count: 1});
    assert.equal(store.get(KEY).node, 'ring2');
    assert.equal(store.get(KEY).move_count, 1);
    assert.equal(store.get(KEY).moved_from, 'ring1');
    store.set(KEY, 'ring2');
    assert.equal(store.get(KEY).move_count, 1, 'a normal set must not erase the one-way guard');
    assert.throws(() => store.transplant(KEY, 'ring2', {moved_at: 'not-a-date', moved_from: 'ring1', move_count: 1}), /Invalid transplant time/);
    assert.equal(store.get(KEY).node, 'ring2', 'a rejected transplant leaves the old home intact');
  } finally {
    store.close();
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

function fakeEnvironment() {
  const now = 1_000_000;
  const job = {
    key: KEY, id: 'active-1', route: '/v1/chat/completions', modelRoute: null,
    promptTokensEstimate: 10000, promptEstimateFromBody: true, dispatched: now - 500, client: 'pi',
  };
  const node1 = {id: 'ring1', healthy: true, drained: false, quarantine: null, recovering: false, removed: false, queue: [], slots: [{active: job}]};
  const node2 = {id: 'ring2', healthy: true, drained: false, quarantine: null, recovering: false, removed: false, queue: [], slots: [{}]};
  const calls = [];
  const store = {
    data: new Map([[KEY, {node: 'ring1'}]]),
    get(key) { return this.data.get(key); },
    transplant(key, node, meta) {
      calls.push({key, node, ...meta});
      this.data.set(key, {node, ...meta});
    },
  };
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsg-transplant-class-'));
  const config = {
    session_transplant_enabled: true,
    session_transplant_mode: 'active',
    session_transplant_rings: ['ring1', 'ring2'],
    session_transplant_min_share: 0.35,
    session_transplant_min_busy_finishes: 2,
    session_transplant_max_prompt_tokens: 65536,
    session_transplant_min_previous_turns: 2,
    session_transplant_cooldown_ms: 0,
    session_transplant_max_per_day: 2,
    session_transplant_interval_ms: 60000,
    session_transplant_confirmations: 2,
    session_transplant_watchdog_ms: 60000,
  };
  const transplant = new SessionTransplant({
    config, store,
    nodes: () => [node1, node2],
    activeJobs: node => node.slots.flatMap(slot => slot.active ? [slot.active] : []),
    waiting: () => [],
    allowsWorker: () => true,
    directReserved: () => false,
    routingCapacity: () => ({effective_dispatch: 8}),
    log: () => {},
    ledgerFile: path.join(directory, 'ledger.json'),
    now: () => now,
  });
  const finish = (node, {prompt = 1000, cached = 900, completion = 100, serviceMs = 1000, outcome = 'complete', createdAt = now} = {}) => {
    transplant.observeFinish({
      job: {key: KEY, created: createdAt}, node: {id: node},
      usage: {prompt_tokens: prompt, cached_tokens: cached, completion_tokens: completion},
      outcome, serviceMs,
    });
  };
  return {transplant, calls, store, node1, node2, finish, directory, now};
}

test('SessionTransplant proposes twice, applies once, and verifies the second turn', () => {
  const env = fakeEnvironment();
  try {
    for (let i = 0; i < 3; i++) env.finish('ring1');
    const work = env.transplant.status().rings.find(row => row.id === 'ring1').work_last_hour;
    assert.equal(work.completion_tokens, 300);
    assert.equal(work.prompt_tokens, 3000);
    assert.equal(work.cached_tokens, 2700);
    env.transplant.evaluate();
    assert.equal(env.calls.length, 0, 'first confirmation must not write');
    assert.equal(env.transplant.status().proposal.count, 1);
    env.transplant.evaluate();
    assert.equal(env.calls.length, 1, 'second confirmation writes the durable home');
    assert.equal(env.calls[0].node, 'ring2');
    assert.equal(env.store.get(KEY).move_count, 1);
    assert.equal(env.transplant.status().ledger[0].state, 'applied');

    env.finish('ring2', {prompt: 10000, cached: 0, completion: 100, serviceMs: 5000, createdAt: env.now + 1});
    assert.equal(env.transplant.status().ledger[0].state, 'observed');
    env.finish('ring2', {prompt: 10000, cached: 9000, completion: 100, serviceMs: 1200, createdAt: env.now + 2});
    const status = env.transplant.status();
    assert.equal(status.ledger[0].state, 'paid_back');
    assert.equal(status.counters.paid_back, 1);
    assert.equal(status.paused, false);

    // The one-way guard means the same active conversation cannot be moved again.
    env.transplant.evaluate();
    assert.equal(env.calls.length, 1);
  } finally {
    env.transplant.stop();
    fs.rmSync(env.directory, {recursive: true, force: true});
  }
});

test('observe mode never writes and still reports the proposal', () => {
  const env = fakeEnvironment();
  try {
    env.transplant.cfg.mode = 'observe';
    for (let i = 0; i < 3; i++) env.finish('ring1');
    env.transplant.evaluate();
    env.transplant.evaluate();
    const status = env.transplant.status();
    assert.equal(env.calls.length, 0);
    assert.equal(status.ledger.length, 0);
    assert.equal(status.proposal.count, 2);
    assert.equal(status.mode, 'observe');
  } finally {
    env.transplant.stop();
    fs.rmSync(env.directory, {recursive: true, force: true});
  }
});

test('a cold second turn pauses automatic moves', () => {
  const env = fakeEnvironment();
  try {
    for (let i = 0; i < 3; i++) env.finish('ring1');
    env.transplant.evaluate();
    env.transplant.evaluate();
    env.finish('ring2', {prompt: 10000, cached: 0, completion: 100, serviceMs: 5000, createdAt: env.now + 1});
    env.finish('ring2', {prompt: 10000, cached: 0, completion: 100, serviceMs: 5000, createdAt: env.now + 2});
    const status = env.transplant.status();
    assert.equal(status.ledger[0].state, 'regressed');
    assert.equal(status.paused, true);
    assert.equal(status.paused_reason, 'second_turn_regressed');
    env.transplant.evaluate();
    assert.equal(env.calls.length, 1, 'paused mode must not write another move');
    env.transplant.resume();
    assert.equal(env.transplant.status().paused, false);
  } finally {
    env.transplant.stop();
    fs.rmSync(env.directory, {recursive: true, force: true});
  }
});

test('a long-output second turn with high cache hit pays back instead of false-regressing', () => {
  const env = fakeEnvironment();
  try {
    // Reproduce the 2026-11-24 false regression: baseline had ~35K cached prompt
    // and short completions (~300 tokens in ~8.7s); second turn had 94.9% cache
    // hit and 2,115 completion tokens in ~51.5s (faster per decoded token).
    for (let i = 0; i < 4; i++) {
      env.finish('ring1', {prompt: 35000, cached: 33950, completion: 300, serviceMs: 8700});
    }
    env.transplant.evaluate();
    env.transplant.evaluate();
    assert.equal(env.calls.length, 1);
    env.finish('ring2', {prompt: 39984, cached: 8960, completion: 357, serviceMs: 13148, createdAt: env.now + 1});
    env.finish('ring2', {prompt: 42350, cached: 40192, completion: 2115, serviceMs: 51466, createdAt: env.now + 2});
    const status = env.transplant.status();
    assert.equal(status.ledger[0].state, 'paid_back', 'long output on warm cache must not be flagged as regression');
    assert.equal(status.paused, false);
  } finally {
    env.transplant.stop();
    fs.rmSync(env.directory, {recursive: true, force: true});
  }
});

test('a genuinely slower second turn with the same compute still regresses and pauses', () => {
  const env = fakeEnvironment();
  try {
    for (let i = 0; i < 4; i++) {
      env.finish('ring1', {prompt: 35000, cached: 34000, completion: 300, serviceMs: 6000});
    }
    env.transplant.evaluate();
    env.transplant.evaluate();
    env.finish('ring2', {prompt: 36000, cached: 0, completion: 300, serviceMs: 15000, createdAt: env.now + 1});
    env.finish('ring2', {prompt: 37000, cached: 36000, completion: 300, serviceMs: 18000, createdAt: env.now + 2});
    const status = env.transplant.status();
    assert.equal(status.ledger[0].state, 'regressed');
    assert.equal(status.ledger[0].note, 'second_turn_service_regressed');
    assert.equal(status.paused, true);
  } finally {
    env.transplant.stop();
    fs.rmSync(env.directory, {recursive: true, force: true});
  }
});

test('/v1/messages conversations are eligible for transplant', () => {
  const decision = chooseTransplant(input({
    rings: [
      ring('ring1', {tokens: 100000, completed: 30, knownWork: 30, active: [activeJob(KEY, 12000, {route: '/v1/messages'})]}),
      ring('ring2', {tokens: 10000, completed: 5, knownWork: 5}),
    ],
  }));
  assert.equal(decision.reason, 'candidate');
  assert.equal(decision.candidate.route, '/v1/messages');
});

test('concurrency-imbalance fast path rebalances when source crosses c>=3 and twin is at c<=1', () => {
  const KEY3 = keyOf(3);
  const cfg = {...policyConfig, concurrencyThreshold: 3, concurrencyTarget: 1};
  const decision = chooseTransplant(input({
    config: cfg,
    rings: [
      // Zero historical work yet, but 3 active streams stacked on ring1 vs 1 on ring2.
      ring('ring1', {tokens: 0, completed: 0, knownWork: 0, active: [
        activeJob(KEY, 25000),
        activeJob(KEY2, 9000),
        activeJob(KEY3, 40000),
      ]}),
      ring('ring2', {tokens: 0, completed: 0, knownWork: 0, active: [activeJob(keyOf(4), 10000)]}),
    ],
    sessions: {
      [KEY]: {home: 'ring1', moveCount: 0, turns: 4},
      [KEY2]: {home: 'ring1', moveCount: 0, turns: 3},
      [KEY3]: {home: 'ring1', moveCount: 0, turns: 6},
    },
  }));
  assert.equal(decision.reason, 'candidate');
  assert.equal(decision.trigger, 'concurrency_imbalance');
  assert.equal(decision.source, 'ring1');
  assert.equal(decision.destination, 'ring2');
  assert.equal(decision.candidate.key, KEY2, 'picks the smallest-prompt active session to minimize re-prefill cost');

  // Inside c<=2 fast zone (2 active on ring1, 0 on ring2) with balanced work: does NOT trigger.
  const fastZone = chooseTransplant(input({
    config: cfg,
    rings: [
      ring('ring1', {tokens: 100000, completed: 30, knownWork: 30, active: [activeJob(KEY, 10000), activeJob(KEY2, 12000)]}),
      ring('ring2', {tokens: 90000, completed: 30, knownWork: 30, active: []}),
    ],
    sessions: {
      [KEY]: {home: 'ring1', moveCount: 0, turns: 4},
      [KEY2]: {home: 'ring1', moveCount: 0, turns: 3},
    },
  }));
  assert.equal(fastZone.reason, 'work_is_balanced');
});

test('concurrency-imbalance relative gap rebalances 5 vs 2 and 4 vs 2 when concurrencyTarget is unset', () => {
  const keys = [keyOf(11), keyOf(12), keyOf(13), keyOf(14), keyOf(15)];
  const quietKeys = [keyOf(21), keyOf(22)];
  const sessions = Object.fromEntries(keys.map((k, idx) => [k, {home: 'ring1', moveCount: 0, turns: 3 + idx}]));
  const cfg = {...policyConfig, concurrencyThreshold: 3};

  // 5 active on ring1 vs 2 active on ring2 (gap 3 >= default 2), balanced 1h token work.
  const fiveVsTwo = chooseTransplant(input({
    config: cfg,
    rings: [
      ring('ring1', {tokens: 100000, completed: 30, knownWork: 30, active: [
        activeJob(keys[0], 35000),
        activeJob(keys[1], 8000),
        activeJob(keys[2], 22000),
        activeJob(keys[3], 41000),
        activeJob(keys[4], 15000),
      ]}),
      ring('ring2', {tokens: 95000, completed: 30, knownWork: 30, active: quietKeys.map(k => activeJob(k, 12000))}),
    ],
    sessions,
  }));
  assert.equal(fiveVsTwo.reason, 'candidate');
  assert.equal(fiveVsTwo.trigger, 'concurrency_imbalance');
  assert.equal(fiveVsTwo.source, 'ring1');
  assert.equal(fiveVsTwo.destination, 'ring2');
  assert.equal(fiveVsTwo.candidate.key, keys[1]);

  // 4 vs 2 (gap 2 >= default 2) also triggers.
  const fourVsTwo = chooseTransplant(input({
    config: cfg,
    rings: [
      ring('ring1', {tokens: 100000, completed: 30, knownWork: 30, active: [
        activeJob(keys[0], 35000),
        activeJob(keys[1], 8000),
        activeJob(keys[2], 22000),
        activeJob(keys[3], 41000),
      ]}),
      ring('ring2', {tokens: 95000, completed: 30, knownWork: 30, active: quietKeys.map(k => activeJob(k, 12000))}),
    ],
    sessions,
  }));
  assert.equal(fourVsTwo.reason, 'candidate');
  assert.equal(fourVsTwo.trigger, 'concurrency_imbalance');

  // 3 vs 2 (gap 1 < 2) does NOT trigger; avoids ping-pong.
  const threeVsTwo = chooseTransplant(input({
    config: cfg,
    rings: [
      ring('ring1', {tokens: 100000, completed: 30, knownWork: 30, active: [
        activeJob(keys[0], 35000),
        activeJob(keys[1], 8000),
        activeJob(keys[2], 22000),
      ]}),
      ring('ring2', {tokens: 95000, completed: 30, knownWork: 30, active: quietKeys.map(k => activeJob(k, 12000))}),
    ],
    sessions,
  }));
  assert.equal(threeVsTwo.reason, 'work_is_balanced');

  // Explicit concurrencyTarget: 1 still enforces quietest <= 1 even on 5 vs 2.
  const explicitTarget = chooseTransplant(input({
    config: {...cfg, concurrencyTarget: 1},
    rings: [
      ring('ring1', {tokens: 100000, completed: 30, knownWork: 30, active: keys.map((k, i) => activeJob(k, 10000 + i * 1000))}),
      ring('ring2', {tokens: 95000, completed: 30, knownWork: 30, active: quietKeys.map(k => activeJob(k, 12000))}),
    ],
    sessions,
  }));
  assert.equal(explicitTarget.reason, 'work_is_balanced');

  // Custom concurrencyGap: 3 skips 4 vs 2 and fires on 5 vs 2.
  const gapThree4v2 = chooseTransplant(input({
    config: {...cfg, concurrencyGap: 3},
    rings: [
      ring('ring1', {tokens: 100000, completed: 30, knownWork: 30, active: keys.slice(0, 4).map(k => activeJob(k, 12000))}),
      ring('ring2', {tokens: 95000, completed: 30, knownWork: 30, active: quietKeys.map(k => activeJob(k, 12000))}),
    ],
    sessions,
  }));
  assert.equal(gapThree4v2.reason, 'work_is_balanced');

  const gapThree5v2 = chooseTransplant(input({
    config: {...cfg, concurrencyGap: 3},
    rings: [
      ring('ring1', {tokens: 100000, completed: 30, knownWork: 30, active: keys.map(k => activeJob(k, 12000))}),
      ring('ring2', {tokens: 95000, completed: 30, knownWork: 30, active: quietKeys.map(k => activeJob(k, 12000))}),
    ],
    sessions,
  }));
  assert.equal(gapThree5v2.reason, 'candidate');
  assert.equal(gapThree5v2.trigger, 'concurrency_imbalance');
});

test('validateSessionTransplantConfig validates concurrency_gap', () => {
  assert.doesNotThrow(() => validateSessionTransplantConfig({session_transplant_concurrency_gap: 2}));
  assert.doesNotThrow(() => validateSessionTransplantConfig({session_transplant_concurrency_gap: 3}));
  assert.doesNotThrow(() => validateSessionTransplantConfig({session_transplant_concurrency_gap: null}));
  for (const bad of [0, 1, -2, 2.5, '2']) {
    assert.throws(() => validateSessionTransplantConfig({session_transplant_concurrency_gap: bad}), /concurrency_gap/);
  }
});

test('2-vs-0 collision with threshold=2, target=0, maxPromptTokens=196608 rebalances 80k-180k coding sessions onto idle twin', () => {
  const cfg = {...policyConfig, concurrencyThreshold: 2, concurrencyTarget: 0, maxPromptTokens: 196608};
  const sessions = {
    [KEY]: {home: 'ring1', moveCount: 0, turns: 12},
    [KEY2]: {home: 'ring1', moveCount: 0, turns: 8},
  };
  const twoVsZero = chooseTransplant(input({
    config: cfg,
    rings: [
      ring('ring1', {tokens: 100000, completed: 30, knownWork: 30, active: [
        activeJob(KEY, 165000),
        activeJob(KEY2, 118000),
      ]}),
      ring('ring2', {tokens: 95000, completed: 30, knownWork: 30, active: []}),
    ],
    sessions,
  }));
  assert.equal(twoVsZero.reason, 'candidate');
  assert.equal(twoVsZero.trigger, 'concurrency_imbalance');
  assert.equal(twoVsZero.source, 'ring1');
  assert.equal(twoVsZero.destination, 'ring2');
  assert.equal(twoVsZero.candidate.key, KEY2);

  // 2 vs 1 does NOT trigger when concurrencyTarget is 0 (no ping-pong).
  const twoVsOne = chooseTransplant(input({
    config: cfg,
    rings: [
      ring('ring1', {tokens: 100000, completed: 30, knownWork: 30, active: [
        activeJob(KEY, 165000),
        activeJob(KEY2, 118000),
      ]}),
      ring('ring2', {tokens: 95000, completed: 30, knownWork: 30, active: [activeJob(keyOf(9), 90000)]}),
    ],
    sessions,
  }));
  assert.equal(twoVsOne.reason, 'work_is_balanced');
});

test('asymmetric TP4 (weight 4, 16M KV) vs TP3 (weight 2, 5.3M KV) balances proportionally and protects smaller KV pool', () => {
  const cfg = {
    ...policyConfig,
    maxPromptTokens: 196608,
    concurrencyThreshold: 2,
    concurrencyTarget: null,
    concurrencyGap: 2,
  };
  // 1. Proportional 2:1 active load (TP4=4 active vs TP3=2 active) and 2:1 token work (200k vs 100k) is BALANCED, never moving TP4 -> TP3.
  const proportional = chooseTransplant(input({
    config: cfg,
    rings: [
      ring('ring-tp4', {
        weight: 4, softDecodeSlots: 4, kvPoolTokens: 16_777_216, kvHeadroomTokens: 15_000_000,
        tokens: 200_000, completed: 40, knownWork: 40,
        active: [activeJob(KEY, 24000, {eligibleDestinations: ['ring-tp3']}), activeJob(keyOf(3), 30000), activeJob(keyOf(4), 30000), activeJob(keyOf(5), 30000)],
      }),
      ring('ring-tp3', {
        weight: 2, softDecodeSlots: 2, kvPoolTokens: 5_373_952, kvHeadroomTokens: 4_000_000,
        tokens: 100_000, completed: 25, knownWork: 25,
        active: [activeJob(keyOf(6), 20000), activeJob(keyOf(7), 20000)],
      }),
    ],
    sessions: {[KEY]: {home: 'ring-tp4', moveCount: 0, turns: 4}},
  }));
  assert.equal(proportional.reason, 'work_is_balanced');
  assert.equal(proportional.share, 1);

  // 2. Overloaded TP3 (6 active on weight 2 = 3.0x) vs TP4 (7 active on weight 4 = 1.75x) moves FROM TP3 TO TP4, including >64k sessions up to maxPromptTokens!
  const overloadedTp3 = chooseTransplant(input({
    config: cfg,
    rings: [
      ring('ring-tp3', {
        weight: 2, softDecodeSlots: 2, kvPoolTokens: 5_373_952, kvHeadroomTokens: 4_000_000,
        effectiveDispatch: 8, tokens: 150_000, completed: 30, knownWork: 30,
        active: [
          activeJob(KEY, 120_000, {eligibleDestinations: ['ring-tp4']}),
          ...Array.from({length: 5}, (_, i) => activeJob(keyOf(20 + i), 150_000)),
        ],
      }),
      ring('ring-tp4', {
        weight: 4, softDecodeSlots: 4, kvPoolTokens: 16_777_216, kvHeadroomTokens: 15_600_000,
        effectiveDispatch: 16, tokens: 220_000, completed: 40, knownWork: 40,
        active: Array.from({length: 7}, (_, i) => activeJob(keyOf(30 + i), 140_000)),
      }),
    ],
    sessions: {[KEY]: {home: 'ring-tp3', moveCount: 0, turns: 4}},
  }));
  assert.equal(overloadedTp3.reason, 'candidate');
  assert.equal(overloadedTp3.trigger, 'concurrency_imbalance');
  assert.equal(overloadedTp3.source, 'ring-tp3');
  assert.equal(overloadedTp3.destination, 'ring-tp4');
  assert.equal(overloadedTp3.candidate.promptTokens, 120_000);

  // 3. Even when TP4 is genuinely overloaded (6 active vs 0 on TP3), a 190k mega-session is NOT moved onto TP3's smaller KV pool, while a <=64k session IS eligible.
  const hugeBlocked = chooseTransplant(input({
    config: cfg,
    rings: [
      ring('ring-tp4', {
        weight: 4, softDecodeSlots: 4, kvPoolTokens: 16_777_216, kvHeadroomTokens: 12_000_000,
        effectiveDispatch: 16, tokens: 300_000, completed: 40, knownWork: 40,
        active: [
          activeJob(KEY, 190_000, {eligibleDestinations: ['ring-tp3']}),
          ...Array.from({length: 5}, (_, i) => activeJob(keyOf(40 + i), 180_000)),
        ],
      }),
      ring('ring-tp3', {
        weight: 2, softDecodeSlots: 2, kvPoolTokens: 5_373_952, kvHeadroomTokens: 4_800_000,
        effectiveDispatch: 8, tokens: 20_000, completed: 10, knownWork: 10,
        active: [],
      }),
    ],
    sessions: {[KEY]: {home: 'ring-tp4', moveCount: 0, turns: 5}},
  }));
  assert.equal(hugeBlocked.reason, 'no_active_candidate');
});

test('a next turn on the source is a failure, not a silent success', () => {
  const env = fakeEnvironment();
  try {
    for (let i = 0; i < 3; i++) env.finish('ring1');
    env.transplant.evaluate();
    env.transplant.evaluate();
    env.finish('ring1', {createdAt: env.now + 1});
    const status = env.transplant.status();
    assert.equal(status.ledger[0].state, 'failed');
    assert.equal(status.ledger[0].note, 'next_turn_on_ring1');
    assert.equal(status.paused, true);
  } finally {
    env.transplant.stop();
    fs.rmSync(env.directory, {recursive: true, force: true});
  }
});

test('the persisted ledger is a second one-way guard if the affinity entry is lost', () => {
  const env = fakeEnvironment();
  try {
    for (let i = 0; i < 3; i++) env.finish('ring1');
    env.transplant.evaluate();
    env.transplant.evaluate();
    assert.equal(env.calls.length, 1);
    env.store.data.clear();
    env.transplant.evaluate();
    assert.equal(env.calls.length, 1, 'a lost affinity entry must not re-open the conversation');
    assert.equal(env.transplant.status().proposal, null);
  } finally {
    env.transplant.stop();
    fs.rmSync(env.directory, {recursive: true, force: true});
  }
});

test('the receipt ledger survives a restart and keeps the watchdog state', () => {
  const env = fakeEnvironment();
  try {
    for (let i = 0; i < 3; i++) env.finish('ring1');
    env.transplant.evaluate();
    env.transplant.evaluate();
    const restarted = new SessionTransplant({
      config: {
        session_transplant_enabled: true,
        session_transplant_mode: 'active',
        session_transplant_rings: ['ring1', 'ring2'],
        session_transplant_min_busy_finishes: 2,
        session_transplant_cooldown_ms: 0,
      },
      store: env.store,
      nodes: () => [env.node1, env.node2],
      activeJobs: node => node.slots.flatMap(slot => slot.active ? [slot.active] : []),
      waiting: () => [],
      allowsWorker: () => true,
      directReserved: () => false,
      routingCapacity: () => ({effective_dispatch: 8}),
      log: () => {},
      ledgerFile: path.join(env.directory, 'ledger.json'),
      now: () => env.now,
    });
    const status = restarted.status();
    assert.equal(status.ledger.length, 1);
    assert.equal(status.ledger[0].state, 'applied');
    assert.equal(status.ledger[0].session, KEY.slice(0, 12));
    restarted.stop();
  } finally {
    env.transplant.stop();
    fs.rmSync(env.directory, {recursive: true, force: true});
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PrefixAffinityCache, activePrefillCount, chooseRecipePlacement, extractPrefixFingerprint,
} from './recipe-routing.mjs';

const makeNode = (id, {active = 0, queued = 0, capacity = 8, placementSeq = 0, prefills = 0} = {}) => ({
  id,
  activeCount: active,
  queue: Array.from({length: queued}, (_, i) => ({id: `${id}-q${i}`})),
  capacity,
  placementSeq,
  activeJobs: Array.from({length: active}, (_, i) => ({
    id: `${id}-a${i}`,
    observer: {phase: i < prefills ? 'awaiting_content' : 'answering'},
  })),
});

const helpers = (over = {}) => ({
  hasCapacity: n => n.activeCount < n.capacity,
  activeCount: n => n.activeCount,
  requestCapacity: n => n.capacity,
  activeJobs: n => n.activeJobs,
  sessionCount: () => 0,
  ...over,
});

test('extractPrefixFingerprint produces identical hashes across multi-turn extensions and ignores base64 images', () => {
  const turn1 = {
    messages: [
      {role: 'system', content: 'You are a careful software engineer.'},
      {role: 'user', content: 'Inspect the gateway load balancer.'},
    ],
  };
  const turn5 = {
    messages: [
      ...turn1.messages,
      {role: 'assistant', content: 'I found three bottlenecks.'},
      {role: 'user', content: 'Fix the first one.'},
      {role: 'assistant', content: 'Done.'},
      {role: 'user', content: 'Now run tests.'},
    ],
  };
  const fp1 = extractPrefixFingerprint(turn1);
  const fp5 = extractPrefixFingerprint(turn5);
  assert.match(fp1, /^[a-f0-9]{64}$/);
  assert.equal(fp1, fp5, 'later turns must map to the same prefix fingerprint');

  // Anthropic /v1/messages format with top-level system and base64 image.
  const imgA = extractPrefixFingerprint({
    system: 'You are a coding assistant.',
    messages: [{role: 'user', content: [
      {type: 'text', text: 'Describe this diagram carefully.'},
      {type: 'image', source: {type: 'base64', data: 'A'.repeat(500_000)}},
    ]}],
  });
  const imgB = extractPrefixFingerprint({
    system: 'You are a coding assistant.',
    messages: [{role: 'user', content: [
      {type: 'text', text: 'Describe this diagram carefully.'},
      {type: 'image', source: {type: 'base64', data: 'B'.repeat(500_000)}},
    ]}],
  });
  assert.equal(imgA, imgB, 'image base64 bytes are replaced with a bounded marker');
  assert.equal(extractPrefixFingerprint({messages: [{role: 'user', content: 'hi'}]}), null, 'tiny generic greetings are not pinned');
});

test('PrefixAffinityCache evicts expired and excess entries cleanly', () => {
  let now = 1000;
  const cache = new PrefixAffinityCache({ttlMs: 5000, maxEntries: 2, now: () => now});
  cache.set('a', 'ring1');
  cache.set('b', 'ring2');
  assert.equal(cache.get('a'), 'ring1');
  cache.set('c', 'ring1');
  assert.equal(cache.size(), 2);
  assert.equal(cache.get('b'), null, 'least-recently-used entry was evicted');
  now += 6000;
  assert.equal(cache.get('a'), null, 'expired entry returns null');
});

test('fast-decode-zone protection keeps rings at c<=2 before stacking c>=3', () => {
  const ring1 = makeNode('ds41f-ring', {active: 2, placementSeq: 1});
  const ring2 = makeNode('ds41f-ring2', {active: 1, placementSeq: 5});
  const chosen = chooseRecipePlacement([ring1, ring2], helpers({softDecodeSlots: 2}));
  assert.equal(chosen.id, 'ds41f-ring2', 'Band 0 (active=1 < 2) must beat Band 1 (active=2 >= 2)');
});

test('soft prefix affinity keeps keyless multi-turn traffic warm inside Band 0, then spills at the c=2->3 cliff', () => {
  // Both in Band 0 (ring1 has 1 active, ring2 has 0 active): stay warm on ring1!
  const r1Warm = makeNode('ds41f-ring', {active: 1});
  const r2Idle = makeNode('ds41f-ring2', {active: 0});
  const warmChoice = chooseRecipePlacement([r1Warm, r2Idle], helpers({
    softDecodeSlots: 2,
    preferredNodeId: 'ds41f-ring',
  }));
  assert.equal(warmChoice.id, 'ds41f-ring', 'stay on warm prefix home while still inside c<=2 fast zone');

  // Once ring1 has 2 active (joining would cross into Band 1 c=3 cliff), spill to ring2!
  const r1Cliff = makeNode('ds41f-ring', {active: 2});
  const spillChoice = chooseRecipePlacement([r1Cliff, r2Idle], helpers({
    softDecodeSlots: 2,
    preferredNodeId: 'ds41f-ring',
  }));
  assert.equal(spillChoice.id, 'ds41f-ring2', 'spill to idle ring2 rather than crossing the c=2->3 decode cliff');
});

test('prefill-decode interference avoidance steers away from a prefilling ring and protects decoding rings from cold prefills', () => {
  // Equal active=1 on both rings, but ring1 is currently prefilling -> pick ring2.
  const r1Prefill = makeNode('ds41f-ring', {active: 1, prefills: 1, placementSeq: 1});
  const r2Decode = makeNode('ds41f-ring2', {active: 1, prefills: 0, placementSeq: 5});
  const avoidPrefill = chooseRecipePlacement([r1Prefill, r2Decode], helpers({softDecodeSlots: 2}));
  assert.equal(avoidPrefill.id, 'ds41f-ring2', 'avoid colliding prefills when max_parallel_prefills=1');

  // Large cold prompt (32K) chooses completely idle ring2 over ring1 decoding 1 stream.
  const r1Decoding = makeNode('ds41f-ring', {active: 1, prefills: 0, placementSeq: 1});
  const r2Idle = makeNode('ds41f-ring2', {active: 0, prefills: 0, placementSeq: 5});
  const coldPick = chooseRecipePlacement([r1Decoding, r2Idle], helpers({
    softDecodeSlots: 2,
    incomingPromptTokens: 32000,
    isColdPrompt: true,
  }));
  assert.equal(coldPick.id, 'ds41f-ring2', 'large cold prompt prefers idle ring to avoid stalling active decode');
});

test('activePrefillCount combines gateway phase with fresh vLLM engine counters', () => {
  const n = makeNode('ring1', {active: 2, prefills: 1});
  assert.equal(activePrefillCount(n, n.activeJobs, null, 1000), 1);
  assert.equal(activePrefillCount(n, n.activeJobs, {connected: true, at: 900, running: 3, decoding_requests: 1}, 1000), 2);
  // Stale engine telemetry is ignored.
  assert.equal(activePrefillCount(n, n.activeJobs, {connected: true, at: 100, running: 4, decoding_requests: 0}, 10000), 1);
});

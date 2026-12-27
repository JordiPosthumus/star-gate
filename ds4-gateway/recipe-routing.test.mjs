import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PrefixAffinityCache, SessionPromptTracker, activePrefillCount, chooseRecipePlacement,
  classifySessionDelta, extractPrefixFingerprint, extractSystemToolsFingerprint,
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

test('SessionPromptTracker and classifySessionDelta distinguish warm short deltas, large deltas, and compactions', () => {
  let now = 100_000;
  const tracker = new SessionPromptTracker({ttlMs: 60_000, maxEntries: 2, now: () => now});
  tracker.record('sess-a', {nodeId: 'ds41f-ring', promptTokens: 200_000, cachedTokens: 196_000});
  assert.equal(tracker.size(), 1);

  // Same node, 2 minutes later, +1,200 tokens -> warm short delta.
  now += 2 * 60_000;
  // Re-record within TTL window to test freshness cleanly.
  const tracker2 = new SessionPromptTracker({ttlMs: 3_600_000, maxEntries: 4, now: () => now});
  tracker2.record('sess-a', {nodeId: 'ds41f-ring', promptTokens: 200_000});
  now += 120_000;
  const warmShort = classifySessionDelta(tracker2.get('sess-a'), {nodeId: 'ds41f-ring', promptTokens: 201_200, now});
  assert.equal(warmShort.kind, 'warm_short_delta');
  assert.equal(warmShort.warmShortDelta, true);
  assert.equal(warmShort.compacted, false);
  assert.equal(warmShort.estimatedDeltaTokens, 1200);

  // Same node, huge +40,000 new tokens -> warm_large_delta (not fast-pathed).
  const warmLarge = classifySessionDelta(tracker2.get('sess-a'), {nodeId: 'ds41f-ring', promptTokens: 240_000, now});
  assert.equal(warmLarge.kind, 'warm_large_delta');
  assert.equal(warmLarge.warmShortDelta, false);
  assert.equal(warmLarge.compacted, false);

  // Client compacted 200K -> 120K (< 85%) -> compacted!
  const compacted = classifySessionDelta(tracker2.get('sess-a'), {nodeId: 'ds41f-ring', promptTokens: 120_000, now});
  assert.equal(compacted.kind, 'compacted');
  assert.equal(compacted.compacted, true);
  assert.equal(compacted.warmShortDelta, false);
  assert.equal(compacted.previousPromptTokens, 200_000);

  // Stale (>15m) turn is not treated as a warm short delta.
  const stale = classifySessionDelta(tracker2.get('sess-a'), {nodeId: 'ds41f-ring', promptTokens: 200_500, now: now + 20 * 60_000});
  assert.equal(stale.kind, 'cold_or_stale');
  assert.equal(stale.warmShortDelta, false);

  // Different node is never a warm short delta.
  const otherNode = classifySessionDelta(tracker2.get('sess-a'), {nodeId: 'ds41f-ring2', promptTokens: 200_500, now});
  assert.equal(otherNode.kind, 'cold_or_stale');
  assert.equal(otherNode.warmShortDelta, false);

  // Small prompt shrinking (<16K prev) is not treated as a large compaction.
  tracker2.record('sess-small', {nodeId: 'ds41f-ring', promptTokens: 8000});
  const smallShrink = classifySessionDelta(tracker2.get('sess-small'), {nodeId: 'ds41f-ring', promptTokens: 4000, now});
  assert.equal(smallShrink.compacted, false);
});

test('extractSystemToolsFingerprint matches distinct sessions sharing the same harness and ignores short generic prompts', () => {
  const longSystem = 'You are an expert repository engineering agent. '.repeat(10);
  const tools = [{type: 'function', function: {name: 'read_file', parameters: {type: 'object', properties: {path: {type: 'string'}}}}}];
  const sessionA = {
    messages: [
      {role: 'system', content: longSystem},
      {role: 'user', content: 'Fix the scheduler bug in module A.'},
    ],
    tools,
  };
  const sessionB = {
    messages: [
      {role: 'system', content: longSystem},
      {role: 'user', content: 'Write documentation for module Z.'},
    ],
    tools,
  };
  const fpA = extractSystemToolsFingerprint(sessionA);
  const fpB = extractSystemToolsFingerprint(sessionB);
  assert.match(fpA, /^[a-f0-9]{64}$/);
  assert.equal(fpA, fpB, 'distinct user turns with identical system+tools must share the Level-2 harness fingerprint');
  assert.notEqual(extractPrefixFingerprint(sessionA), extractPrefixFingerprint(sessionB), 'Level-1 fingerprints stay distinct');

  // Anthropic /v1/messages format with top-level system + tools.
  const anthropicA = extractSystemToolsFingerprint({system: longSystem, tools, messages: [{role: 'user', content: 'First task'}]});
  const anthropicB = extractSystemToolsFingerprint({system: longSystem, tools, messages: [{role: 'user', content: 'Second task'}]});
  assert.equal(anthropicA, anthropicB);

  // Short generic system prompt without substantial tools returns null.
  assert.equal(extractSystemToolsFingerprint({messages: [{role: 'system', content: 'You are helpful.'}, {role: 'user', content: 'Hi'}]}), null);
});

test('Level-2 system prefix affinity breaks equal-load ties only and never packs load=1->2 over an idle twin', () => {
  // 1 vs 0: Level-2 system prefix MUST yield to idle ds41f-ring2 instead of packing ds41f-ring to load=2.
  const r1Busy = makeNode('ds41f-ring', {active: 1, placementSeq: 1});
  const r2Idle = makeNode('ds41f-ring2', {active: 0, placementSeq: 2});
  const unpacked = chooseRecipePlacement([r1Busy, r2Idle], helpers({
    softDecodeSlots: 2,
    preferredNodeId: 'ds41f-ring',
    prefixScope: 'system',
  }));
  assert.equal(unpacked.id, 'ds41f-ring2', 'Level-2 system prefix must never pack load=1->2 over an idle load=0 twin');

  // 0 vs 0 tie: Level-2 system prefix breaks the idle tie toward the warm ring (even if placementSeq favors ring1).
  const r1Idle = makeNode('ds41f-ring', {active: 0, placementSeq: 1});
  const r2WarmIdle = makeNode('ds41f-ring2', {active: 0, placementSeq: 10});
  const tieZero = chooseRecipePlacement([r1Idle, r2WarmIdle], helpers({
    softDecodeSlots: 2,
    preferredNodeId: 'ds41f-ring2',
    prefixScope: 'system',
  }));
  assert.equal(tieZero.id, 'ds41f-ring2', 'Level-2 system prefix breaks 0-vs-0 ties toward warm harness ring');

  // 1 vs 1 tie (no prefills): Level-2 system prefix breaks the 1-vs-1 tie inside Band 0.
  const r1One = makeNode('ds41f-ring', {active: 1, placementSeq: 1});
  const r2WarmOne = makeNode('ds41f-ring2', {active: 1, placementSeq: 10});
  const tieOne = chooseRecipePlacement([r1One, r2WarmOne], helpers({
    softDecodeSlots: 2,
    preferredNodeId: 'ds41f-ring2',
    prefixScope: 'system',
  }));
  assert.equal(tieOne.id, 'ds41f-ring2', 'Level-2 system prefix breaks 1-vs-1 ties inside Band 0');

  // 2 vs 2 tie (at/above softDecodeSlots=2): yields to fair rotation / session count.
  const r1Two = makeNode('ds41f-ring', {active: 2, placementSeq: 10});
  const r2Two = makeNode('ds41f-ring2', {active: 2, placementSeq: 1});
  const tieTwo = chooseRecipePlacement([r1Two, r2Two], helpers({
    softDecodeSlots: 2,
    preferredNodeId: 'ds41f-ring',
    prefixScope: 'system',
  }));
  assert.equal(tieTwo.id, 'ds41f-ring2', 'above softDecodeSlots, fair rotation wins over system prefix');
});

test('asymmetric TP4 primary + TP3 overflow prefers TP4 up to its wider soft zone before spilling to TP3', () => {
  const softMap = {'ds41f-ring2': 4, 'ds41f-ring': 2};
  const primary = ['ds41f-ring2'];

  // Both idle (0 active): TP4 Ring 2 wins even if placementSeq is higher on Ring 2!
  const r1Idle = makeNode('ds41f-ring', {active: 0, capacity: 8, placementSeq: 0});
  const r2Idle = makeNode('ds41f-ring2', {active: 0, capacity: 16, placementSeq: 10});
  assert.equal(
    chooseRecipePlacement([r1Idle, r2Idle], helpers({softDecodeSlots: softMap, primaryNodeIds: primary})).id,
    'ds41f-ring2',
  );

  // TP4 Ring 2 at 3 active (still < 4 Band 0, 0 prefills) still beats idle TP3 Ring 1, keeping Ring 1 free for Media Mode!
  const r2Three = makeNode('ds41f-ring2', {active: 3, capacity: 16, placementSeq: 10, prefills: 0});
  assert.equal(
    chooseRecipePlacement([r1Idle, r2Three], helpers({softDecodeSlots: softMap, primaryNodeIds: primary})).id,
    'ds41f-ring2',
  );

  // Once TP4 Ring 2 reaches 4 active (Band 1), traffic spills cleanly onto TP3 Ring 1 (Band 0)!
  const r2Four = makeNode('ds41f-ring2', {active: 4, capacity: 16, placementSeq: 0});
  assert.equal(
    chooseRecipePlacement([r1Idle, r2Four], helpers({softDecodeSlots: softMap, primaryNodeIds: primary})).id,
    'ds41f-ring',
  );

  // Inside Band 1 (both above soft zone): TP4 Ring 2 at 5/16 (0.3125) vs TP3 Ring 1 at 2/8 (0.25)
  // still prefers primary TP4 Ring 2 (within 0.15 ratio margin) so TP4 absorbs ~7/16 before pushing TP3 to 3/8.
  const r1Two = makeNode('ds41f-ring', {active: 2, capacity: 8, placementSeq: 0});
  const r2Five = makeNode('ds41f-ring2', {active: 5, capacity: 16, placementSeq: 10});
  assert.equal(
    chooseRecipePlacement([r1Two, r2Five], helpers({softDecodeSlots: softMap, primaryNodeIds: primary})).id,
    'ds41f-ring2',
  );

  // And a transient prefill on lightly loaded TP4 (4/16 = 0.25, 1 prefill) must never dump work
  // onto heavily loaded TP3 (6/8 = 0.75, 0 prefills).
  const r1Six = makeNode('ds41f-ring', {active: 6, capacity: 8, prefills: 0});
  const r2FourPrefill = makeNode('ds41f-ring2', {active: 4, capacity: 16, prefills: 1});
  assert.equal(
    chooseRecipePlacement([r1Six, r2FourPrefill], helpers({softDecodeSlots: softMap, primaryNodeIds: primary})).id,
    'ds41f-ring2',
  );
});

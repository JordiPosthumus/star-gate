import test from 'node:test';
import assert from 'node:assert/strict';
import {planRingModeTransition} from './ring-mode.mjs';

const rings = () => [
  {id: 'ring-a', mode: 'recipe', head: 'head-a', recipe: {profile: 'config/ring-a.local.json'}},
  {id: 'ring-b', mode: 'recipe', head: 'head-b', recipe: {profile: 'config/ring-b.local.json'}},
];

test('a recipe-to-media plan drains, stops the recipe, starts the engine and verifies', () => {
  const plan = planRingModeTransition({
    rings: rings(),
    ringId: 'ring-a',
    toMode: 'media',
    mediaEngine: {kind: 'comfyui'},
    watchdogModeAware: true,
    reason: 'operator media window',
    now: 1000,
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.read_only, true);
  assert.equal(plan.execution, 'plan_only');
  assert.deepEqual(plan.phases.map(row => row.phase), ['draining', 'stopping_recipe', 'starting_media', 'verifying', 'ready']);
  assert.equal(plan.phases.find(row => row.phase === 'starting_media').target, 'head-a');
  assert.equal(plan.phases.find(row => row.phase === 'starting_media').engine, 'comfyui');
  assert.equal(plan.blocked_by.length, 0);
  assert.doesNotMatch(JSON.stringify(plan), /ssh|docker|\.\/bin|command/i);
});

test('a media-to-recipe plan stops media and starts the recorded recipe profile', () => {
  const state = rings();
  state[0].mode = 'media';
  const plan = planRingModeTransition({rings: state, ringId: 'ring-a', toMode: 'recipe', now: 1000});
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.phases.map(row => row.phase), ['draining', 'stopping_media', 'starting_recipe', 'verifying', 'ready']);
  assert.equal(plan.phases.find(row => row.phase === 'starting_recipe').profile, 'config/ring-a.local.json');
});

test('a transition that would leave no recipe peer is blocked', () => {
  const state = rings();
  state[1].mode = 'paused';
  const plan = planRingModeTransition({rings: state, ringId: 'ring-a', toMode: 'media', mediaEngine: {kind: 'comfyui'}, watchdogModeAware: true, now: 1000});
  assert.equal(plan.ok, false);
  assert.ok(plan.blocked_by.includes('recipe_peer'));
  assert.equal(plan.phases.length, 0);
});

test('a mode change is blocked while the watchdog is still recipe-only', () => {
  const plan = planRingModeTransition({rings: rings(), ringId: 'ring-a', toMode: 'media', mediaEngine: {kind: 'comfyui'}, watchdogModeAware: false, now: 1000});
  assert.equal(plan.ok, false);
  assert.ok(plan.blocked_by.includes('watchdog_mode'));
});

test('media without an engine, a head or a clear maintenance state is blocked', () => {
  const noEngine = planRingModeTransition({rings: rings(), ringId: 'ring-a', toMode: 'media', watchdogModeAware: true, now: 1000});
  assert.ok(noEngine.blocked_by.includes('media_engine'));
  const noHead = rings();
  noHead[0].head = null;
  const noHeadPlan = planRingModeTransition({rings: noHead, ringId: 'ring-a', toMode: 'media', mediaEngine: {kind: 'comfyui'}, watchdogModeAware: true, now: 1000});
  assert.ok(noHeadPlan.blocked_by.includes('head_present'));
  const maintenance = rings();
  maintenance[0].maintenance = {state: 'recipe_work'};
  const maintenancePlan = planRingModeTransition({rings: maintenance, ringId: 'ring-a', toMode: 'media', mediaEngine: {kind: 'comfyui'}, watchdogModeAware: true, now: 1000});
  assert.ok(maintenancePlan.blocked_by.includes('maintenance_clear'));
});

test('the planner refuses a no-op, an unknown mode and an unknown ring', () => {
  const same = planRingModeTransition({rings: rings(), ringId: 'ring-a', toMode: 'recipe', now: 1000});
  assert.ok(same.blocked_by.includes('mode_change'));
  const unknownMode = planRingModeTransition({rings: rings(), ringId: 'ring-a', toMode: 'serving', now: 1000});
  assert.ok(unknownMode.blocked_by.includes('target_mode'));
  const unknownRing = planRingModeTransition({rings: rings(), ringId: 'ring-z', toMode: 'media', mediaEngine: {kind: 'comfyui'}, now: 1000});
  assert.ok(unknownRing.blocked_by.includes('ring_exists'));
});

test('paused and dev transitions keep the last-recipe guard and require their own profile', () => {
  const paused = planRingModeTransition({rings: rings(), ringId: 'ring-a', toMode: 'paused', watchdogModeAware: true, now: 1000});
  assert.equal(paused.ok, true);
  assert.deepEqual(paused.phases.map(row => row.phase), ['draining', 'stopping_recipe', 'verifying', 'ready']);
  const only = rings().slice(0, 1);
  const last = planRingModeTransition({rings: only, ringId: 'ring-a', toMode: 'paused', watchdogModeAware: true, now: 1000});
  assert.ok(last.blocked_by.includes('recipe_peer'));
  const noDev = planRingModeTransition({rings: rings(), ringId: 'ring-a', toMode: 'dev', watchdogModeAware: true, now: 1000});
  assert.ok(noDev.blocked_by.includes('dev_profile'));
  const dev = planRingModeTransition({rings: rings(), ringId: 'ring-a', toMode: 'dev', devProfile: 'config/dev.local.json', watchdogModeAware: true, now: 1000});
  assert.equal(dev.ok, true);
  assert.equal(dev.phases.find(row => row.phase === 'starting_dev').profile, 'config/dev.local.json');
});

test('an idempotency key makes the plan id stable and malformed keys are blocked', () => {
  const input = {rings: rings(), ringId: 'ring-a', toMode: 'media', mediaEngine: {kind: 'comfyui'}, watchdogModeAware: true, idempotencyKey: 'media-window-2026-10-30', now: 1000};
  const first = planRingModeTransition(input);
  const second = planRingModeTransition(input);
  assert.equal(first.operation_id, second.operation_id);
  const other = planRingModeTransition({...input, idempotencyKey: 'media-window-2026-10-31'});
  assert.notEqual(first.operation_id, other.operation_id);
  const malformed = planRingModeTransition({...input, idempotencyKey: 'short'});
  assert.ok(malformed.blocked_by.includes('idempotency_key'));
});

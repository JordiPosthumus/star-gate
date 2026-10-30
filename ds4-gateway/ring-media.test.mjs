import test from 'node:test';
import assert from 'node:assert/strict';
import {ringMediaCatalog, planRingMedia, ringMediaEngines} from './ring-media.mjs';

const ring = (id, extra = {}) => ({
  id,
  label: id,
  mode: 'recipe',
  head: `head-${id}`,
  maintenance: null,
  production: true,
  media: {configured: false, engine: null, target: null, state: 'not_configured'},
  watchdog: {mode_aware: true},
  ...extra,
});
const media = {enabled: true, engines: [
  {id: 'ace-step', label: 'ACE-Step', kind: 'music', supported: true},
  {id: 'h3', label: 'MiniMax H3', kind: 'video', supported: true},
  {id: 'ltx', label: 'LTX', kind: 'video', supported: false},
], jobs: []};

test('ring media catalog keeps unconfigured rings honest and never claims a switch is available', () => {
  const value = ringMediaCatalog({rings: [ring('a'), ring('b')], media, now: 1000});
  assert.equal(value.execution, 'plan_only');
  assert.equal(value.read_only, true);
  assert.equal(value.rings.length, 2);
  const a = value.rings[0];
  assert.equal(a.media.configured, false);
  assert.equal(a.media.can_plan, false);
  assert.equal(a.media.can_switch, false);
  assert.ok(a.media.plan_blockers.some(text => /No media target/.test(text)));
  assert.ok(a.media.switch_blockers.some(text => /executor is not connected/.test(text)));
  assert.equal(a.media.engines.length, 2);
  assert.equal(a.media.engines.find(row => row.id === 'h3').ready, false);
});

test('a configured ring with a recipe peer can plan media but still cannot switch without an executor', () => {
  const configured = ring('a', {media: {configured: true, engine: 'h3', target: 'head-a', state: 'configured'}});
  const value = ringMediaCatalog({rings: [configured, ring('b')], media, now: 1000});
  const a = value.rings[0];
  assert.equal(a.media.can_plan, true);
  assert.equal(a.media.can_switch, false);
  assert.equal(a.media.engines.find(row => row.id === 'h3').configured, true);
  assert.equal(a.media.engines.find(row => row.id === 'ace-step').configured, false);
  const plan = planRingMedia({rings: [configured, ring('b')], ringId: 'a', engineId: 'h3', media, now: 1000});
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.phases.map(row => row.phase), ['draining', 'stopping_recipe', 'starting_media', 'verifying', 'ready']);
  assert.equal(plan.phases.find(row => row.phase === 'starting_media').target, 'head-a');
});

test('maintenance, a missing recipe peer and a recipe-only watchdog block the media plan', () => {
  const configured = ring('a', {media: {configured: true, engine: 'h3', target: 'head-a'}});
  const maintenance = ring('a', {maintenance: {state: 'recipe_work'}, media: configured.media});
  const noPeer = ringMediaCatalog({rings: [configured, ring('b', {mode: 'paused'})], media, now: 1000});
  assert.equal(noPeer.rings[0].media.can_plan, false);
  assert.ok(noPeer.rings[0].media.plan_blockers.some(text => /No other ring is on recipe/.test(text)));
  const planMaintenance = planRingMedia({rings: [maintenance, ring('b')], ringId: 'a', engineId: 'h3', media, now: 1000});
  assert.equal(planMaintenance.ok, false);
  assert.ok(planMaintenance.blocked_by.includes('maintenance_clear'));
  const recipeOnly = ring('a', {media: configured.media, watchdog: {mode_aware: false}});
  const planWatchdog = planRingMedia({rings: [recipeOnly, ring('b')], ringId: 'a', engineId: 'h3', media, now: 1000});
  assert.equal(planWatchdog.ok, false);
  assert.ok(planWatchdog.blocked_by.includes('watchdog_mode'));
});

test('ring media catalog only assigns jobs that carry the ring id', () => {
  const configured = ring('a', {media: {configured: true, engine: 'ace-step', target: 'head-a'}});
  const value = ringMediaCatalog({rings: [configured, ring('b')], media: {...media, jobs: [
    {id: 'job-a', kind: 'music', state: 'running', ring_id: 'a', execution: {phase: 'generating'}},
    {id: 'job-b', kind: 'video', state: 'queued', execution: {ring_id: 'a'}},
    {id: 'legacy', kind: 'video', state: 'running', execution: {worker_id: 'old-host'}},
  ]}, now: 1000});
  const a = value.rings[0];
  assert.equal(a.media.active_job.id, 'job-a');
  assert.deepEqual(a.media.queue, [{id: 'job-b', kind: 'video', state: 'queued'}]);
  assert.equal(value.rings[1].media.active_job, null);
});

test('a ring without a recorded media target cannot produce a plan', () => {
  const plan = planRingMedia({rings: [ring('a'), ring('b')], ringId: 'a', engineId: 'h3', media, now: 1000});
  assert.equal(plan.ok, false);
  assert.ok(plan.blocked_by.includes('media_target'));
  assert.equal(plan.phases.length, 0);
});

test('media engine catalog filters unsupported engines and unknown plans are refused', () => {
  assert.deepEqual(ringMediaEngines(media.engines).map(row => row.id), ['ace-step', 'h3']);
  const plan = planRingMedia({rings: [ring('a')], ringId: 'a', engineId: 'ltx', media, now: 1000});
  assert.equal(plan.ok, false);
  assert.ok(plan.blocked_by.includes('media_engine'));
});

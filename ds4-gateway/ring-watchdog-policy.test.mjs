import test from 'node:test';
import assert from 'node:assert/strict';
import {watchdogPolicy, watchdogCoverage} from './ring-watchdog-policy.mjs';

const base = {
  ringId: 'ring-a',
  mode: 'recipe',
  supportedModes: ['recipe'],
  armed: true,
  probe: 'failed',
  failures: 2,
  container: 'not_running',
  now: 1_000_000,
  lastRestartAt: null,
};

test('watchdog policy observes a healthy ring and never restarts it', () => {
  const decision = watchdogPolicy({...base, probe: 'healthy', failures: 0});
  assert.equal(decision.action, 'observe');
  assert.equal(decision.reason, 'healthy');
  assert.equal(decision.restart, null);
});

test('watchdog policy waits for the failure threshold before restarting a recipe ring', () => {
  assert.equal(watchdogPolicy({...base, failures: 1}).reason, 'failure_below_threshold');
  const decision = watchdogPolicy(base);
  assert.equal(decision.action, 'restart');
  assert.equal(decision.restart, 'recipe');
  assert.equal(decision.reason, 'recipe_dark');
});

test('watchdog policy never restarts when disarmed or paused', () => {
  assert.equal(watchdogPolicy({...base, armed: false}).reason, 'watchdog_disarmed');
  assert.equal(watchdogPolicy({...base, paused: true}).reason, 'watchdog_paused');
  for (const decision of [watchdogPolicy({...base, armed: false}), watchdogPolicy({...base, paused: true})]) {
    assert.equal(decision.restart, null);
    assert.notEqual(decision.action, 'restart');
  }
});

test('watchdog policy treats dev and paused modes as no-restart modes', () => {
  const dev = watchdogPolicy({...base, mode: 'dev', supportedModes: ['recipe', 'dev']});
  assert.equal(dev.action, 'notify');
  assert.equal(dev.reason, 'dev_mode_no_restart');
  assert.equal(dev.restart, null);
  const paused = watchdogPolicy({...base, mode: 'paused', supportedModes: ['recipe', 'paused']});
  assert.equal(paused.action, 'observe');
  assert.equal(paused.reason, 'paused_expected');
  const answering = watchdogPolicy({...base, mode: 'paused', supportedModes: ['recipe', 'paused'], probe: 'healthy'});
  assert.equal(answering.action, 'observe');
  assert.equal(answering.reason, 'paused_expected');
  const unsupported = watchdogPolicy({...base, mode: 'paused', supportedModes: ['recipe']});
  assert.equal(unsupported.action, 'observe');
  assert.equal(unsupported.reason, 'paused_expected');
  assert.equal(unsupported.mode_compatible, true);
});

test('watchdog policy restarts only the media engine in media mode', () => {
  const decision = watchdogPolicy({...base, mode: 'media', supportedModes: ['recipe', 'media'], mediaEngineConfigured: true, recipePeerCount: 1});
  assert.equal(decision.action, 'restart');
  assert.equal(decision.restart, 'media');
  assert.equal(decision.reason, 'media_dark');
});

test('watchdog policy refuses a media restart without an engine or a recipe peer', () => {
  const noEngine = watchdogPolicy({...base, mode: 'media', supportedModes: ['recipe', 'media'], recipePeerCount: 1});
  assert.equal(noEngine.action, 'blocked');
  assert.equal(noEngine.reason, 'media_engine_missing');
  const noRecipe = watchdogPolicy({...base, mode: 'media', supportedModes: ['recipe', 'media'], mediaEngineConfigured: true, recipePeerCount: 0});
  assert.equal(noRecipe.action, 'blocked');
  assert.equal(noRecipe.reason, 'last_recipe_guard');
});

test('watchdog policy blocks a mode the watchdog does not support', () => {
  const decision = watchdogPolicy({...base, mode: 'media', supportedModes: ['recipe']});
  assert.equal(decision.action, 'blocked');
  assert.equal(decision.reason, 'mode_not_supported');
  assert.equal(decision.mode_compatible, false);
});

test('watchdog policy distinguishes a tunnel fault and an unknown container from a dark ring', () => {
  const running = watchdogPolicy({...base, container: 'running'});
  assert.equal(running.action, 'notify');
  assert.equal(running.reason, 'container_running_api_unreachable');
  assert.equal(running.restart, null);
  const unknown = watchdogPolicy({...base, container: 'unknown'});
  assert.equal(unknown.action, 'notify');
  assert.equal(unknown.reason, 'container_state_unknown');
  assert.equal(unknown.restart, null);
});

test('watchdog policy enforces the restart rate limit and treats unknown probes as unknown', () => {
  const limited = watchdogPolicy({...base, lastRestartAt: base.now - 60_000});
  assert.equal(limited.action, 'notify');
  assert.equal(limited.reason, 'restart_rate_limited');
  const unknown = watchdogPolicy({...base, probe: 'unknown', failures: 0});
  assert.equal(unknown.action, 'observe');
  assert.equal(unknown.reason, 'probe_unknown');
});

test('watchdog policy rejects an invalid mode and reports coverage without acting', () => {
  const invalid = watchdogPolicy({...base, mode: 'serving'});
  assert.equal(invalid.action, 'blocked');
  assert.equal(invalid.reason, 'invalid_mode');
  assert.deepEqual(watchdogCoverage({mode: 'media', supportedModes: ['recipe'], armed: true}), {
    schema: 1,
    mode: 'media',
    supported_modes: ['recipe'],
    mode_compatible: false,
    armed: true,
    paused: false,
    stale: false,
    state: 'unsupported_mode',
  });
  assert.equal(watchdogCoverage({mode: 'recipe', supportedModes: ['recipe'], armed: true, paused: true}).state, 'paused');
  assert.equal(watchdogCoverage({mode: 'recipe', supportedModes: ['recipe'], armed: false}).state, 'disarmed');
});

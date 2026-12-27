import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  H3_DEFAULT_ENCODER,
  H3_FL2VA_UNET,
  H3_REF2VA_UNET,
  buildH3Workflow,
  canEnterMediaMode,
  clampIdleTimeoutMs,
  createLease,
  evaluateReclaim,
  formatH3Prompt,
  leaseMarkerPath,
  peerLlmQueueDepth,
  readLeaseMarker,
  removeLeaseMarker,
  snapH3Frames,
  writeLeaseMarker,
} from './media-lease.mjs';

test('snapH3Frames enforces trained 124-frame floor and 17k+5 grid', () => {
  assert.equal(snapH3Frames(96), 124);
  assert.equal(snapH3Frames(124), 124);
  assert.equal(snapH3Frames(140), 141);
  assert.equal(snapH3Frames(158), 158);
  assert.equal(snapH3Frames(241), 243);
  assert.equal(snapH3Frames(999), 362);
});

test('canEnterMediaMode enforces the last-recipe guard', () => {
  const bothHealthy = {
    gateway: {
      workers: [
        {id: 'ring1', is_healthy: true, drained: false, load: 1, queued: 0},
        {id: 'ring2', is_healthy: true, drained: false, load: 0, queued: 0},
      ],
    },
  };
  const ok = canEnterMediaMode(bothHealthy, 'ring2');
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.peers, ['ring1']);

  const peerDown = {
    gateway: {
      workers: [
        {id: 'ring1', is_healthy: false, drained: false},
        {id: 'ring2', is_healthy: true, drained: false},
      ],
    },
  };
  assert.equal(canEnterMediaMode(peerDown, 'ring2').ok, false);

  const peerDrained = {
    gateway: {
      workers: [
        {id: 'ring1', is_healthy: true, drained: true},
        {id: 'ring2', is_healthy: true, drained: false},
      ],
    },
  };
  assert.equal(canEnterMediaMode(peerDrained, 'ring2').ok, false);
  assert.equal(canEnterMediaMode(bothHealthy, 'unknown-ring').ok, false);

  // Dedicated media host (e.g. Spark7) never drains an LLM ring and is allowed
  // even if targetWorkerId is not registered as an LLM gateway worker or gateway status is offline.
  const dedicatedOk = canEnterMediaMode(peerDrained, 'spark7-media', {dedicatedMedia: true});
  assert.equal(dedicatedOk.ok, true);
  assert.equal(dedicatedOk.dedicated, true);
  assert.equal(canEnterMediaMode(null, 'spark7-media', {dedicatedMedia: true}).ok, true);
});

test('evaluateReclaim triggers on idle timeout, max lease, and sustained peer LLM queue pressure, never while rendering', () => {
  const lease = createLease({
    ringId: 'ring2',
    owner: 'hermes',
    idleTimeoutMs: 10 * 60 * 1000,
    maxLeaseMs: 60 * 60 * 1000,
    pressureReclaimMs: 3 * 60 * 1000,
    now: 1000,
  });
  lease.state = 'media';

  // Freshly active -> stay in media mode
  assert.equal(evaluateReclaim(lease, {now: 1000 + 60_000, mediaBusy: false, peerQueued: 0}).reclaim, false);

  // Idle past 10m -> reclaim
  const idle = evaluateReclaim(lease, {now: 1000 + 10 * 60 * 1000, mediaBusy: false, peerQueued: 0});
  assert.equal(idle.reclaim, true);
  assert.equal(idle.reason, 'idle_timeout');

  // Never reclaim mid-generation even past idle or max lease
  const busy = evaluateReclaim(lease, {now: 1000 + 90 * 60 * 1000, mediaBusy: true, peerQueued: 5});
  assert.equal(busy.reclaim, false);
  assert.equal(busy.deferred, 'max_lease');

  // Sustained LLM queue pressure on peer ring -> early reclaim
  lease.last_activity_at = 1000 + 5 * 60 * 1000;
  lease.peer_queued_since = 1000 + 5 * 60 * 1000;
  assert.equal(evaluateReclaim(lease, {now: 1000 + 7 * 60 * 1000, mediaBusy: false, peerQueued: 2}).reclaim, false);
  const pressured = evaluateReclaim(lease, {now: 1000 + 8 * 60 * 1000, mediaBusy: false, peerQueued: 2});
  assert.equal(pressured.reclaim, true);
  assert.equal(pressured.reason, 'llm_queue_pressure');

  // Max lease cap overrides fresh activity when idle
  lease.last_activity_at = 1000 + 59 * 60 * 1000;
  const capped = evaluateReclaim(lease, {now: 1000 + 60 * 60 * 1000, mediaBusy: false, peerQueued: 0});
  assert.equal(capped.reclaim, true);
  assert.equal(capped.reason, 'max_lease');
});

test('peerLlmQueueDepth sums queued work on active peer rings only', () => {
  const snapshot = {
    gateway: {
      workers: [
        {id: 'ring1', queued: 3, drained: false},
        {id: 'ring2', queued: 9, drained: true},
        {id: 'ring3', queued: 1, drained: false},
      ],
    },
  };
  assert.equal(peerLlmQueueDepth(snapshot, 'ring2'), 4);
  assert.equal(peerLlmQueueDepth(snapshot, 'spark7-media', {dedicatedMedia: true}), 0);
  assert.equal(clampIdleTimeoutMs(1), 3 * 60 * 1000);
  assert.equal(clampIdleTimeoutMs(999), 120 * 60 * 1000);
});

test('buildH3Workflow builds T2V, FL2V keyframe, and REF2V reference graphs cleanly with int8 encoder and empty negative', () => {
  const t2v = buildH3Workflow({prompt: 'A paper boat on a pond', frames: 96, steps: 12, seed: 101});
  assert.equal(t2v.meta.mode, 't2v');
  assert.equal(t2v.meta.frames, 124);
  assert.equal(t2v.meta.seed, 101);
  assert.equal(t2v.workflow['1'].inputs.unet_name, H3_FL2VA_UNET);
  assert.equal(t2v.workflow['2'].inputs.clip_name, H3_DEFAULT_ENCODER);
  assert.equal(t2v.workflow['7'].class_type, 'MiniMaxH3ImageToVideo');
  assert.equal(t2v.workflow['7'].inputs.length, 124);
  assert.equal(t2v.workflow['8'].inputs.text, '');
  assert.equal(t2v.workflow['9'].inputs.seed, 101);

  const fl2v = buildH3Workflow({
    mode: 'fl2v',
    prompt: 'The boat drifts under a wooden bridge.',
    firstFrame: 'shot1_last.png',
    lastFrame: 'shot2_end.png',
    soundscape: 'gentle ripples, birdsong',
    music: 'none',
    seed: 202,
  });
  assert.equal(fl2v.meta.mode, 'fl2v');
  assert.equal(fl2v.workflow['20'].class_type, 'LoadImage');
  assert.equal(fl2v.workflow['20'].inputs.image, 'shot1_last.png');
  assert.equal(fl2v.workflow['21'].inputs.image, 'shot2_end.png');
  assert.deepEqual(fl2v.workflow['7'].inputs.first_frame, ['20', 0]);
  assert.deepEqual(fl2v.workflow['7'].inputs.last_frame, ['21', 0]);
  assert.match(fl2v.workflow['7'].inputs.prompt, /integrated_multimodal_description:/);
  assert.match(fl2v.workflow['7'].inputs.prompt, /overall_soundscape: gentle ripples, birdsong/);

  const ref2v = buildH3Workflow({
    mode: 'ref2v',
    prompt: '<Picture 1> waves enthusiastically at the camera.',
    refImages: ['hero_sheet.png', 'office_bg.png'],
    seed: 303,
  });
  assert.equal(ref2v.meta.mode, 'ref2v');
  assert.equal(ref2v.workflow['1'].inputs.unet_name, H3_REF2VA_UNET);
  assert.equal(ref2v.workflow['7'].class_type, 'MiniMaxH3ReferenceToVideo');
  assert.deepEqual(ref2v.workflow['7'].inputs['ref_images.ref_image_0'], ['20', 0]);
  assert.deepEqual(ref2v.workflow['7'].inputs['ref_images.ref_image_1'], ['21', 0]);
  assert.equal(formatH3Prompt('integrated_multimodal_description: already formatted', {soundscape: 'rain'}), 'integrated_multimodal_description: already formatted');
});

test('lease marker file writes atomically, reads back, and removes cleanly', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsg-media-lease-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const file = leaseMarkerPath(dir, 'ring2');
  const lease = createLease({ringId: 'ring2', owner: 'hermes', now: 5000});
  writeLeaseMarker(file, lease);
  const loaded = readLeaseMarker(file);
  assert.equal(loaded.ring_id, 'ring2');
  assert.equal(loaded.owner, 'hermes');
  removeLeaseMarker(file);
  assert.equal(readLeaseMarker(file), null);
});

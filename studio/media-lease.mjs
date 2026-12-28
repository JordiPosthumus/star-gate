// Pure lease policy, watchdog marker helpers, and H3 ComfyUI workflow builder
// for session-scoped Ring Media Mode.
//
// A ring in Media Mode stays warm across multiple generations (e.g. an external
// agent like Hermes rendering a multi-shot film) and is automatically reclaimed
// back to the serving LLM recipe when released, when idle past the lease window,
// when the hard wall-clock cap expires, or when peer LLM rings sustain queue
// pressure while no media job is actively rendering.
import fs from 'node:fs';
import path from 'node:path';
import {randomInt} from 'node:crypto';

export const DEFAULT_IDLE_TIMEOUT_MS = 20 * 60 * 1000;
export const MIN_IDLE_TIMEOUT_MS = 3 * 60 * 1000;
export const MAX_IDLE_TIMEOUT_MS = 120 * 60 * 1000;
export const DEFAULT_MAX_LEASE_MS = 4 * 60 * 60 * 1000;
export const DEFAULT_PRESSURE_RECLAIM_MS = 3 * 60 * 1000;

export const H3_DEFAULT_ENCODER = 'qwen3vl_32b_minimax_h3_int8_convrot.safetensors';
export const H3_FL2VA_UNET = 'minimax_h3_fl2va_pruned_int8_convrot.safetensors';
export const H3_REF2VA_UNET = 'minimax_h3_ref2va_pruned_int8_convrot.safetensors';
export const H3_VIDEO_VAE = 'minimax_h3_video_vae_fp16.safetensors';
export const H3_AUDIO_VAE = 'minimax_h3_audio_vae_fp32.safetensors';

// MiniMax H3 frame counts snap to 17k + 5; 124 frames (~5.17 s at 24 fps) is
// the first trained length floor (96 silently snaps to 107, below floor).
export function snapH3Frames(requested) {
  const n = Number(requested);
  if (!Number.isFinite(n) || n < 124) return 124;
  const clamped = Math.min(362, Math.max(124, Math.round(n)));
  const k = Math.max(7, Math.round((clamped - 5) / 17));
  return Math.min(362, 17 * k + 5);
}

export function clampIdleTimeoutMs(minutes) {
  if (minutes === undefined || minutes === null || minutes === '') return DEFAULT_IDLE_TIMEOUT_MS;
  const n = Number(minutes);
  if (!Number.isFinite(n)) return DEFAULT_IDLE_TIMEOUT_MS;
  return Math.min(MAX_IDLE_TIMEOUT_MS, Math.max(MIN_IDLE_TIMEOUT_MS, Math.round(n * 60 * 1000)));
}

// Last-recipe guard: never take a ring into Media Mode unless at least one
// other healthy, un-drained worker remains serving LLM traffic — EXCEPT when
// `dedicatedMedia` is true (a dedicated media host), where no LLM
// ring is ever drained.
export function canEnterMediaMode(statusSnapshot, targetWorkerId, {dedicatedMedia = false} = {}) {
  if (dedicatedMedia) {
    const workers = Array.isArray(statusSnapshot?.gateway?.workers) ? statusSnapshot.gateway.workers : [];
    const healthyPeers = workers.filter(w =>
      w?.is_healthy === true &&
      w?.drained !== true &&
      !w?.quarantine
    );
    return {
      ok: true,
      reason: null,
      dedicated: true,
      peers: healthyPeers.length ? healthyPeers.map(w => w.id) : ['dedicated-media-host'],
      target: {id: targetWorkerId, load: 0, queued: 0, drained: false, dedicated: true},
    };
  }
  const workers = statusSnapshot?.gateway?.workers;
  if (!Array.isArray(workers) || !workers.length) {
    return {ok: false, reason: 'Gateway worker status is unavailable; refusing to switch ring.'};
  }
  const target = workers.find(w => w?.id === targetWorkerId);
  if (!target) {
    return {ok: false, reason: `Target ring "${targetWorkerId}" is not registered in the gateway.`};
  }
  const healthyPeers = workers.filter(w =>
    w?.id !== targetWorkerId &&
    w?.is_healthy === true &&
    w?.drained !== true &&
    !w?.quarantine
  );
  if (!healthyPeers.length) {
    return {ok: false, reason: 'No other healthy serving ring is available; at least one ring must stay on the LLM recipe.'};
  }
  return {
    ok: true,
    reason: null,
    dedicated: false,
    peers: healthyPeers.map(w => w.id),
    target: {id: target.id, load: Number(target.load) || 0, queued: Number(target.queued) || 0, drained: target.drained === true, dedicated: false},
  };
}

// Measure current LLM queue pressure on all non-target rings.
// Returns 0 when `dedicatedMedia` is true so LLM queue spikes never preempt
// a dedicated media host.
export function peerLlmQueueDepth(statusSnapshot, targetWorkerId, {dedicatedMedia = false} = {}) {
  if (dedicatedMedia) return 0;
  const workers = statusSnapshot?.gateway?.workers;
  if (!Array.isArray(workers)) return 0;
  let queued = 0;
  for (const w of workers) {
    if (!w || w.id === targetWorkerId || w.drained === true) continue;
    queued += Number(w.queued) || 0;
  }
  return queued;
}

export function createLease({
  ringId,
  owner = 'studio',
  reason = 'media session',
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  maxLeaseMs = DEFAULT_MAX_LEASE_MS,
  pressureReclaimMs = DEFAULT_PRESSURE_RECLAIM_MS,
  now = Date.now(),
}) {
  return {
    schema: 1,
    ring_id: ringId,
    state: 'entering',
    owner: String(owner || 'studio').slice(0, 64),
    reason: String(reason || 'media session').slice(0, 160),
    acquired_at: now,
    ready_at: null,
    last_activity_at: now,
    idle_timeout_ms: idleTimeoutMs,
    max_lease_ms: maxLeaseMs,
    pressure_reclaim_ms: pressureReclaimMs,
    peer_queued_since: null,
    jobs_completed: 0,
  };
}

// Pure decision function: should Star Gate reclaim this ring back to LLM mode?
// Never reclaims while a media generation job is actively in flight.
export function evaluateReclaim(lease, {now = Date.now(), mediaBusy = false, peerQueued = 0} = {}) {
  if (!lease || lease.state !== 'media') {
    return {reclaim: false, reason: null, idle_remaining_ms: null, max_remaining_ms: null, pressure_remaining_ms: null};
  }
  const lastActivity = Number(lease.last_activity_at) || Number(lease.acquired_at) || now;
  const acquired = Number(lease.acquired_at) || now;
  const idleTimeout = Number(lease.idle_timeout_ms) || DEFAULT_IDLE_TIMEOUT_MS;
  const maxLease = Number(lease.max_lease_ms) || DEFAULT_MAX_LEASE_MS;
  const pressureWindow = Number(lease.pressure_reclaim_ms) || DEFAULT_PRESSURE_RECLAIM_MS;

  const idleElapsed = Math.max(0, now - lastActivity);
  const totalElapsed = Math.max(0, now - acquired);
  const idleRemaining = Math.max(0, idleTimeout - idleElapsed);
  const maxRemaining = Math.max(0, maxLease - totalElapsed);
  const pressureElapsed = (peerQueued > 0 && Number.isFinite(lease.peer_queued_since))
    ? Math.max(0, now - lease.peer_queued_since)
    : 0;
  const pressureRemaining = peerQueued > 0 ? Math.max(0, pressureWindow - pressureElapsed) : null;

  if (mediaBusy) {
    return {
      reclaim: false,
      reason: null,
      deferred: totalElapsed >= maxLease ? 'max_lease' : idleElapsed >= idleTimeout ? 'idle_timeout' : null,
      idle_remaining_ms: idleRemaining,
      max_remaining_ms: maxRemaining,
      pressure_remaining_ms: pressureRemaining,
    };
  }

  if (totalElapsed >= maxLease) {
    return {reclaim: true, reason: 'max_lease', idle_remaining_ms: idleRemaining, max_remaining_ms: 0, pressure_remaining_ms: pressureRemaining};
  }
  if (idleElapsed >= idleTimeout) {
    return {reclaim: true, reason: 'idle_timeout', idle_remaining_ms: 0, max_remaining_ms: maxRemaining, pressure_remaining_ms: pressureRemaining};
  }
  if (peerQueued > 0 && Number.isFinite(lease.peer_queued_since) && pressureElapsed >= pressureWindow) {
    return {reclaim: true, reason: 'llm_queue_pressure', idle_remaining_ms: idleRemaining, max_remaining_ms: maxRemaining, pressure_remaining_ms: 0};
  }

  return {
    reclaim: false,
    reason: null,
    idle_remaining_ms: idleRemaining,
    max_remaining_ms: maxRemaining,
    pressure_remaining_ms: pressureRemaining,
  };
}

// Atomic watchdog lease file helpers (runtime/ring-media-lease-<ring>.json).
export function leaseMarkerPath(runtimeDir, ringId) {
  return path.join(runtimeDir, `ring-media-lease-${ringId}.json`);
}

export function writeLeaseMarker(filePath, lease) {
  fs.mkdirSync(path.dirname(filePath), {recursive: true});
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({...lease, updated_at: new Date().toISOString()}, null, 2) + '\n', {mode: 0o600});
  fs.renameSync(tmp, filePath);
}

export function removeLeaseMarker(filePath) {
  try { fs.rmSync(filePath, {force: true}); } catch {}
}

export function readLeaseMarker(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export function formatH3Prompt(prompt, {soundscape = null, music = null} = {}) {
  const clean = String(prompt ?? '').trim();
  if (!soundscape && !music) return clean;
  if (/integrated_multimodal_description:/i.test(clean)) return clean;
  const lines = [`integrated_multimodal_description: ${clean}`];
  if (soundscape && String(soundscape).trim()) lines.push(`overall_soundscape: ${String(soundscape).trim()}`);
  if (music && String(music).trim()) lines.push(`non_diegetic_music: ${String(music).trim()}`);
  return lines.join('\n');
}

// Build a ComfyUI API workflow for MiniMax H3:
// - mode 't2v':  FL2VA text-to-video
// - mode 'i2v' / 'fl2v': FL2VA with first_frame and/or last_frame LoadImage nodes
// - mode 'ref2v': REF2VA with 1..9 reference images (addressed via <Picture 1>...)
export function buildH3Workflow({
  mode = 't2v',
  prompt,
  width = 608,
  height = 352,
  frames = 124,
  steps = 12,
  seed = null,
  encoder = H3_DEFAULT_ENCODER,
  firstFrame = null,
  lastFrame = null,
  refImages = [],
  soundscape = null,
  music = null,
  filenamePrefix = 'stargate_studio/h3',
} = {}) {
  const normalizedMode = ['t2v', 'i2v', 'fl2v', 'ref2v'].includes(mode) ? mode : 't2v';
  const isRef = normalizedMode === 'ref2v' || (Array.isArray(refImages) && refImages.length > 0);
  const snappedFrames = snapH3Frames(frames);
  const resolvedSeed = Number.isSafeInteger(seed) && seed >= 0 ? seed : randomInt(1, 2_147_483_647);
  const resolvedPrompt = formatH3Prompt(prompt, {soundscape, music});

  const graph = {
    '1': {
      class_type: 'UNETLoader',
      inputs: {
        unet_name: isRef ? H3_REF2VA_UNET : H3_FL2VA_UNET,
        weight_dtype: 'default',
      },
    },
    '2': {
      class_type: 'CLIPLoader',
      inputs: {
        clip_name: encoder,
        type: 'minimax',
      },
    },
    '3': {
      class_type: 'VAELoader',
      inputs: {vae_name: H3_VIDEO_VAE},
    },
    '4': {
      class_type: 'VAELoader',
      inputs: {vae_name: H3_AUDIO_VAE},
    },
    '6': {
      class_type: 'MiniMaxH3SigmaShift',
      inputs: {
        model: ['1', 0],
        shift_video: 12.0,
        shift_audio: 3.0,
      },
    },
    '8': {
      class_type: 'CLIPTextEncode',
      inputs: {
        clip: ['2', 0],
        text: '',
      },
    },
    '9': {
      class_type: 'KSampler',
      inputs: {
        model: ['6', 0],
        positive: ['7', 0],
        negative: ['8', 0],
        latent_image: ['7', 1],
        seed: resolvedSeed,
        steps,
        cfg: 1.0,
        sampler_name: 'euler',
        scheduler: 'simple',
        denoise: 1.0,
      },
    },
    '10': {
      class_type: 'VAEDecode',
      inputs: {samples: ['9', 0], vae: ['3', 0]},
    },
    '11': {
      class_type: 'VAEDecodeAudio',
      inputs: {samples: ['9', 0], vae: ['4', 0]},
    },
    '12': {
      class_type: 'CreateVideo',
      inputs: {images: ['10', 0], fps: 24.0, audio: ['11', 0]},
    },
    '13': {
      class_type: 'SaveVideo',
      inputs: {
        video: ['12', 0],
        filename_prefix: `${filenamePrefix}_video`,
        format: 'auto',
        codec: 'auto',
      },
    },
    '14': {
      class_type: 'SaveAudio',
      inputs: {
        audio: ['11', 0],
        filename_prefix: `${filenamePrefix}_audio`,
      },
    },
  };

  if (isRef) {
    const refs = (Array.isArray(refImages) ? refImages : []).filter(Boolean).slice(0, 9);
    const refInputs = {
      clip: ['2', 0],
      vae: ['3', 0],
      audio_vae: ['4', 0],
      prompt: resolvedPrompt,
      width,
      height,
      length: snappedFrames,
      ref_image_size: 'match',
    };
    refs.forEach((filename, index) => {
      const nodeId = String(20 + index);
      graph[nodeId] = {class_type: 'LoadImage', inputs: {image: filename}};
      refInputs[`ref_images.ref_image_${index}`] = [nodeId, 0];
    });
    graph['7'] = {class_type: 'MiniMaxH3ReferenceToVideo', inputs: refInputs};
  } else {
    const i2vInputs = {
      clip: ['2', 0],
      vae: ['3', 0],
      prompt: resolvedPrompt,
      width,
      height,
      length: snappedFrames,
    };
    if (firstFrame) {
      graph['20'] = {class_type: 'LoadImage', inputs: {image: firstFrame}};
      i2vInputs.first_frame = ['20', 0];
    }
    if (lastFrame) {
      graph['21'] = {class_type: 'LoadImage', inputs: {image: lastFrame}};
      i2vInputs.last_frame = ['21', 0];
    }
    graph['7'] = {class_type: 'MiniMaxH3ImageToVideo', inputs: i2vInputs};
  }

  return {
    workflow: graph,
    meta: {
      mode: isRef ? 'ref2v' : (firstFrame || lastFrame ? 'fl2v' : 't2v'),
      unet: isRef ? H3_REF2VA_UNET : H3_FL2VA_UNET,
      encoder,
      frames: snappedFrames,
      seed: resolvedSeed,
    },
  };
}

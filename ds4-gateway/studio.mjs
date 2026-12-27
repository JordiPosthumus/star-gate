// Star Gate Media Studio: session-scoped Ring Media Mode + multi-step MiniMax H3 film API.
//
// Designed for both Hermes (or any external coding/creative agent) and the
// dashboard Video tab. Instead of tearing down and rebooting spark-ds41f on
// every single clip, the studio leases the configured media ring, keeps the
// H3 engine warm across multi-shot movie workflows (T2V, I2V/FL2V keyframe
// chaining, REF2V character sheets, last-frame extraction, and ffmpeg
// stitching), and automatically reclaims the ring back to spark-ds41f when:
//   - released explicitly (POST /api/session/release),
//   - idle past the lease window (default 20 min),
//   - past the hard max lease cap (default 4 h), or
//   - peer LLM rings sustain queue pressure while no media job is rendering.
import http from 'node:http';
import {execFile, spawn} from 'node:child_process';
import {promisify} from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_LEASE_MS,
  DEFAULT_PRESSURE_RECLAIM_MS,
  H3_DEFAULT_ENCODER,
  buildH3Workflow,
  canEnterMediaMode,
  clampIdleTimeoutMs,
  createLease,
  evaluateReclaim,
  leaseMarkerPath,
  peerLlmQueueDepth,
  readLeaseMarker,
  removeLeaseMarker,
  snapH3Frames,
  writeLeaseMarker,
} from './media-lease.mjs';

const exec = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.STUDIO_PORT ?? 30020);
const DASHBOARD_URL = process.env.DSG_DASHBOARD_URL ?? 'http://127.0.0.1:30010';
const WORKER = process.env.DSG_WORKER ?? 'ds41f-ring';
const SPARK = process.env.SPARK_HOST ?? 'media-host-1';
const H3_HOSTS = (process.env.SPARK_H3_HOSTS ?? `${SPARK},media-host-2`).split(',').map(s => s.trim()).filter(Boolean);
const MUSIC_HOST = process.env.SPARK_MUSIC_HOST ?? 'music-host';
const DEFAULT_MUSIC_HOSTS = (process.env.SPARK_MUSIC_HOSTS ?? MUSIC_HOST).split(',').map(s => s.trim()).filter(Boolean);
const ALL_RING_HOSTS = [...new Set([...H3_HOSTS, ...DEFAULT_MUSIC_HOSTS])];
const ACE_UPLOAD_REL_DIR = 'gradio_outputs/uploads';
const ACE_REMOTE_DATA_DIR = process.env.ACE_REMOTE_DATA_DIR ?? '$HOME/stargate-media/data/ace-step';
const H3_PORT = Number(process.env.H3_PORT ?? 8188);
const ACE_PORT = Number(process.env.ACE_PORT ?? 8002);
const DEDICATED_MEDIA = ['1', 'true', 'yes'].includes(String(process.env.DSG_DEDICATED_MEDIA ?? '').toLowerCase());
const STANDBY_TARGET_LABEL = DEDICATED_MEDIA ? 'standby media service' : 'spark-ds41f';
const SESSION_SCRIPT = process.env.DSG_MEDIA_SESSION_SCRIPT ?? path.join(ROOT, 'plans', DEDICATED_MEDIA ? 'dedicated-media-session.sh' : 'ring-media-session.sh');
const RUNTIME_DIR = path.join(ROOT, 'runtime');
const STATE = path.join(RUNTIME_DIR, 'studio-jobs.json');
const OUT = path.join(RUNTIME_DIR, 'studio-clips');
const ASSETS_DIR = path.join(RUNTIME_DIR, 'studio-assets');
const LEASE_FILE = leaseMarkerPath(RUNTIME_DIR, WORKER);
const ENCODER = process.env.H3_ENCODER ?? H3_DEFAULT_ENCODER;

const PRESETS = {
  draft: {label: 'Draft · 608×352 · 5.2 s (124f)', width: 608, height: 352, frames: 124, steps: 12},
  standard: {label: 'Standard · 960×544 · 5.2 s (124f)', width: 960, height: 544, frames: 124, steps: 14},
  high: {label: 'High · 1344×768 · 5.2 s (124f)', width: 1344, height: 768, frames: 124, steps: 16},
};

const API_DOC = `# Star Gate Media Studio — Leased Ring Mode + MiniMax H3 Multi-Shot API

Base URL (via dashboard proxy)     http://127.0.0.1:30010/api/studio
Base URL (studio directly)         http://127.0.0.1:30020

## 1. Ring Media Lease (keeps H3 warm across shots; Star Gate auto-reclaims to LLM)
GET    /session                    Current ring mode, owner, countdowns, peer LLM status
POST   /session/acquire            Lease media ring {owner?, reason?, idle_timeout_min?, profile?} (202/200)
                                   profile: "default" (2x H3 + 1x ACE-Step) | "music-3x" (3x ACE-Step when provisioned)
POST   /session/heartbeat          Extend idle timer while scripting/editing {owner?, idle_timeout_min?}
POST   /session/release            Reclaim ring back to spark-ds41f immediately {force?} (202/200)

Auto-reclaim rules (never interrupts an active render):
  - Idle timeout (default 20 min, configurable 3..120 min)
  - Hard max lease cap (4 hours)
  - Peer LLM queue pressure (3 min sustained queue on serving ring while media is idle)

## 2. Assets & Frame Chaining
GET    /assets                     List uploaded reference images & extracted frames
POST   /assets                     Upload PNG/JPG/WEBP (JSON {filename, data_base64} or raw image/*)
GET    /assets/{name}              Fetch an asset image
POST   /jobs/{id}/last-frame       Extract the final frame of a finished clip as an asset for I2V chaining

## 3. Generate Shots (2 parallel MiniMax H3 lanes; auto-acquires lease and keeps ring warm!)
GET    /config                     Presets, frame grid (17k+5, min 124f), encoder, video_lanes_total
GET    /jobs                       Recent clips, music & stitched movies, newest first
GET    /jobs/{id}                  One job: state, lane, detail, files, duration_s, seed, error
POST   /generate                   Start one shot on a free H3 lane (202; up to 2 concurrent shots + 1 music job!)
DELETE /jobs/{id}                  Delete a finished job and its files (409 while running)
GET    /clips/{name}               Stream/download .mp4 or .flac (supports HTTP Range 206)

POST /generate body:
{
  "prompt": "A small paper boat drifts under a stone footbridge at sunrise.",
  "mode": "t2v",                   // t2v | i2v | fl2v | ref2v
  "preset": "draft",               // draft (608x352) | standard (960x544) | high (1344x768)
  "frames": 124,                   // snapped to 17k+5 (124=5.2s, 158=6.6s, 192=8.0s, 243=10.1s)
  "steps": 12,                     // 4..30
  "seed": null,                    // optional integer; random if omitted
  "first_frame": null,             // asset filename for i2v / fl2v
  "last_frame": null,              // optional end keyframe asset for fl2v
  "ref_images": [],                // 1..9 asset filenames for ref2v (<Picture 1>...)
  "soundscape": null,              // optional H3 overall_soundscape line
  "music": null,                   // optional H3 non_diegetic_music line
  "owner": "hermes",               // lease owner label
  "keep_warm": true,               // keep ring in Media Mode after clip finishes
  "idle_timeout_min": 20           // lease idle timeout in minutes
}

## 3b. Generate Music (Classic ACE-Step 1.5 XL SFT + 5Hz-lm-4B — runs in parallel with Video!)
GET    /music/health               Check ACE-Step 1.5 XL SFT readiness & queue stats on active music host(s)
POST   /music/generate             Start a song or multi-seed sweep (202); iterates seeds sequentially at batch_size=1!
POST   /ace-step/upload            Stage .flac/.wav/.mp3 onto music host(s) for src_audio_path / reference_audio_path
POST   /ace-step/release_task      Direct native ACE-Step 1.5 REST submit passthrough to music host (:8002)
POST   /ace-step/query_result      Direct native ACE-Step 1.5 REST status passthrough to music host (:8002)
GET    /ace-step/audio?path=...    Direct native ACE-Step 1.5 audio download passthrough from music host (:8002)

POST /music/generate body (ACE-Step 1.5 XL-SFT Von Bling locked recipe friendly):
{
  "caption": "88 BPM C minor pizzicato strings and upright bass comedic gangster fable...",
  "lyrics": "[Verse 1]\n...",
  "bpm": 88,                       // explicit locked BPM (optional)
  "keyscale": "C minor",           // explicit locked key/scale (optional)
  "timesignature": "4",            // explicit time signature ("4", "3", etc.)
  "duration": 186,                 // target duration in seconds (10..360, or -1 for auto)
  "seed": 42,                      // integer seed (or pass "seeds": [101, 202, ...] up to 24 seeds!)
  "steps": 80,                     // default 80 (XL-SFT quality standard)
  "cfg": 3.0,                      // guidance_scale (default 3.0)
  "sampler_mode": "heun",          // default "heun" (2nd-order XL-SFT winner; or "euler", alias "solver")
  "dcw_enabled": false,            // default false (locked XL-SFT recipe)
  "shift": 1.0,                    // timestep shift (default 1.0)
  "infer_method": "ode",           // ode | sde
  "thinking": false,               // default false (locked recipe; skips 4B LM pass when CoT flags are false)
  "use_cot_caption": false,        // default false (preserves exact caption)
  "use_cot_metas": false,          // default matches thinking (false -> zero 4B LM latency/invention)
  "vocal_language": "en",
  "instrumental": false,
  "audio_format": "flac",          // flac | wav | mp3
  "src_audio_path": null,          // optional container_path from POST /ace-step/upload (cover/repaint)
  "reference_audio_path": null,    // optional container_path from POST /ace-step/upload
  "owner": "acefarm",
  "keep_warm": true,
  "idle_timeout_min": 20
}

## 4. Assemble Multi-Shot Movie
POST   /stitch                     Concatenate shots with BT.709 color & -14 LUFS loudnorm
{
  "title": "paper-boat-short",
  "clips": [
    {"job_id": "<shot-1-id>", "trim_start_s": 0, "trim_end_s": 0},
    {"job_id": "<shot-2-id>", "trim_start_s": 0.2, "trim_end_s": 0}
  ],
  "normalize_audio": true
}
`;

fs.mkdirSync(OUT, {recursive: true});
fs.mkdirSync(ASSETS_DIR, {recursive: true});

const jobs = loadJobs();
const activeJobs = new Map(); // host -> active H3 video job (up to activeVideoHosts().length concurrent lanes)
const activeMusicJobs = new Map(); // host -> active ACE-Step music job (1 lane in default profile, 3 lanes in music-3x)
let lease = null; // null = ring is in LLM mode; object = entering | media | reclaiming
let transitionPromise = null;
let detail = '';
let lastReclaim = null;

const currentProfile = () => lease?.profile === 'music-3x' ? 'music-3x' : 'default';
const activeVideoHosts = () => currentProfile() === 'music-3x' ? [] : H3_HOSTS;
const activeMusicHosts = () => currentProfile() === 'music-3x' ? ALL_RING_HOSTS : DEFAULT_MUSIC_HOSTS;
const hasActiveVideo = () => activeJobs.size > 0;
const hasActiveMusic = () => activeMusicJobs.size > 0;
const firstActiveVideoJob = () => activeJobs.values().next().value ?? null;
const firstActiveMusicJob = () => [...new Set(activeMusicJobs.values())][0] ?? null;
const activeVideoJobById = id => [...activeJobs.values()].find(j => j.id === id) ?? null;
const activeMusicJobById = id => [...new Set(activeMusicJobs.values())].find(j => j.id === id) ?? null;
const pickFreeVideoHost = () => activeVideoHosts().find(h => !activeJobs.has(h)) ?? null;
const pickFreeMusicHosts = (maxCount = 1) => activeMusicHosts().filter(h => !activeMusicJobs.has(h)).slice(0, Math.max(1, maxCount));

function loadJobs() {
  try {
    const value = JSON.parse(fs.readFileSync(STATE, 'utf8'));
    return Array.isArray(value.jobs) ? value.jobs : [];
  } catch {
    return [];
  }
}

function saveJobs() {
  const temporary = `${STATE}.${randomUUID()}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify({schema: 1, jobs: jobs.slice(0, 60)}, null, 2) + '\n', {mode: 0o600});
  fs.renameSync(temporary, STATE);
}

const log = message => {
  detail = message;
  console.log(`${new Date().toISOString()} [studio] ${message}`);
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const ssh = async (command, timeout = 120000) =>
  (await exec('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', SPARK, command], {timeout, maxBuffer: 8 * 1024 * 1024})).stdout;

function notifyMac(message) {
  exec('/usr/bin/osascript', ['-e', `display notification ${JSON.stringify(message)} with title "Star Gate Studio"`]).catch(() => {});
}

async function fetchGatewayStatus() {
  try {
    const res = await fetch(`${DASHBOARD_URL}/api/status`, {signal: AbortSignal.timeout(4000)});
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function isComfyReady(host = SPARK) {
  try {
    await sshHost(host, `curl -fsS --max-time 3 http://127.0.0.1:${H3_PORT}/system_stats >/dev/null`, 12000);
    return true;
  } catch {
    return false;
  }
}

async function anyComfyReady() {
  const checks = await Promise.all(H3_HOSTS.map(h => isComfyReady(h)));
  return checks.some(Boolean);
}

async function isProfileReady(profile = currentProfile()) {
  if (profile === 'music-3x') {
    const checks = await Promise.all(ALL_RING_HOSTS.map(h => isAceReady(h)));
    return checks.every(Boolean);
  }
  const [videoReady, musicReady] = await Promise.all([anyComfyReady(), isAceReady(MUSIC_HOST)]);
  return videoReady && musicReady;
}

function formatExecError(error) {
  const base = String(error?.message ?? error ?? 'command failed').trim();
  const tailOf = buf => {
    if (!buf) return '';
    const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
    const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    return lines.slice(-6).join(' | ').slice(-600);
  };
  const outTail = tailOf(error?.stdout);
  const errTail = tailOf(error?.stderr);
  const extras = [errTail && `stderr: ${errTail}`, outTail && `stdout: ${outTail}`].filter(Boolean).join(' · ');
  return extras ? `${base} (${extras})` : base;
}

function syncLeaseMarker() {
  if (lease && ['entering', 'media', 'reclaiming'].includes(lease.state)) {
    writeLeaseMarker(LEASE_FILE, lease);
  } else {
    removeLeaseMarker(LEASE_FILE);
  }
}

function sessionSnapshot(now = Date.now(), peerQueued = 0) {
  const mode = lease?.state ?? 'llm';
  const profile = currentProfile();
  const vHosts = activeVideoHosts();
  const mHosts = activeMusicHosts();
  const mediaBusy = hasActiveVideo() || hasActiveMusic();
  const evalResult = lease?.state === 'media'
    ? evaluateReclaim(lease, {now, mediaBusy, peerQueued})
    : {reclaim: false, reason: null, idle_remaining_ms: null, max_remaining_ms: null, pressure_remaining_ms: null};
  const firstVideo = firstActiveVideoJob();
  const firstMusic = firstActiveMusicJob();
  const uniqueMusicJobs = [...new Set(activeMusicJobs.values())];
  return {
    ring_id: WORKER,
    dedicated: DEDICATED_MEDIA,
    standby_service: STANDBY_TARGET_LABEL,
    mode,
    profile,
    warm: mode === 'media',
    busy: mediaBusy || mode === 'entering' || mode === 'reclaiming',
    video_busy: hasActiveVideo(),
    video_lanes_total: vHosts.length,
    video_lanes_busy: activeJobs.size,
    active_video_jobs: [...activeJobs.values()].map(j => ({
      id: j.id,
      lane: j.lane ?? 1,
      state: j.state,
      mode: j.mode,
      detail: j.detail ?? '',
    })),
    music_busy: hasActiveMusic(),
    music_lanes_total: mHosts.length,
    music_lanes_busy: activeMusicJobs.size,
    active_music_jobs: uniqueMusicJobs.map(j => ({
      id: j.id,
      state: j.state,
      completed_takes: j.files?.length ?? 0,
      total_takes: j.total_takes ?? 1,
      detail: j.detail ?? '',
    })),
    active_job_id: firstVideo?.id ?? firstMusic?.id ?? null,
    active_music_job_id: firstMusic?.id ?? null,
    rack: profile === 'music-3x'
      ? mHosts.map((h, i) => ({
          slot: i + 1,
          host: h,
          engine: 'ace-step-v15-xl-sft',
          port: ACE_PORT,
          kind: 'music',
          busy: activeMusicJobs.has(h),
          job_id: activeMusicJobs.get(h)?.id ?? null,
        }))
      : [
          ...vHosts.map((h, i) => ({
            slot: i + 1,
            host: h,
            engine: 'h3',
            port: H3_PORT,
            kind: 'video',
            busy: activeJobs.has(h),
            job_id: activeJobs.get(h)?.id ?? null,
          })),
          ...mHosts.map((h, i) => ({
            slot: vHosts.length + i + 1,
            host: h,
            engine: 'ace-step-v15-xl-sft',
            port: ACE_PORT,
            kind: 'music',
            busy: activeMusicJobs.has(h),
            job_id: activeMusicJobs.get(h)?.id ?? null,
          })),
        ],
    detail,
    lease: lease ? {
      owner: lease.owner,
      reason: lease.reason,
      acquired_at: new Date(lease.acquired_at).toISOString(),
      ready_at: lease.ready_at ? new Date(lease.ready_at).toISOString() : null,
      last_activity_at: new Date(lease.last_activity_at).toISOString(),
      idle_timeout_ms: lease.idle_timeout_ms,
      max_lease_ms: lease.max_lease_ms,
      pressure_reclaim_ms: lease.pressure_reclaim_ms,
      jobs_completed: lease.jobs_completed,
      idle_remaining_s: evalResult.idle_remaining_ms !== null ? Math.ceil(evalResult.idle_remaining_ms / 1000) : null,
      max_remaining_s: evalResult.max_remaining_ms !== null ? Math.ceil(evalResult.max_remaining_ms / 1000) : null,
      pressure_remaining_s: evalResult.pressure_remaining_ms !== null ? Math.ceil(evalResult.pressure_remaining_ms / 1000) : null,
      deferred_reclaim: evalResult.deferred ?? null,
    } : null,
    last_reclaim: lastReclaim,
  };
}

function acquireSession({owner = 'studio', reason = 'media session', idleTimeoutMin, profile = 'default'} = {}) {
  const requestedProfile = profile === 'music-3x' ? 'music-3x' : 'default';
  const idleTimeoutMs = clampIdleTimeoutMs(idleTimeoutMin);
  if (lease?.state === 'media') {
    if (profile && requestedProfile !== currentProfile()) {
      throw Object.assign(new Error(`Ring is currently warm in "${currentProfile()}" profile; release first before switching to "${requestedProfile}".`), {status: 409});
    }
    lease.last_activity_at = Date.now();
    lease.idle_timeout_ms = idleTimeoutMs;
    if (owner) lease.owner = String(owner).slice(0, 64);
    syncLeaseMarker();
    return {alreadyReady: true, promise: Promise.resolve(lease)};
  }
  if (lease?.state === 'entering' && transitionPromise) {
    lease.last_activity_at = Date.now();
    lease.idle_timeout_ms = idleTimeoutMs;
    syncLeaseMarker();
    return {alreadyReady: false, promise: transitionPromise};
  }
  if (lease?.state === 'reclaiming') {
    throw Object.assign(new Error('Ring is currently returning to LLM mode; wait for restore to finish first.'), {status: 409});
  }

  const nextLease = {
    ...createLease({
      ringId: WORKER,
      owner,
      reason,
      idleTimeoutMs,
      maxLeaseMs: DEFAULT_MAX_LEASE_MS,
      pressureReclaimMs: DEFAULT_PRESSURE_RECLAIM_MS,
    }),
    profile: requestedProfile,
  };
  lease = nextLease;
  syncLeaseMarker();

  transitionPromise = (async () => {
    try {
      log(DEDICATED_MEDIA ? `preparing dedicated media host ${WORKER} (${SPARK})` : `checking peer ring health before leasing ${WORKER} (${requestedProfile})`);
      const status = await fetchGatewayStatus();
      const guard = canEnterMediaMode(status, WORKER, {dedicatedMedia: DEDICATED_MEDIA});
      if (!guard.ok) throw new Error(guard.reason);

      log(DEDICATED_MEDIA
        ? `switching dedicated ${WORKER} (${SPARK}) from ${STANDBY_TARGET_LABEL} to H3 Video Mode`
        : `draining ${WORKER} and switching to Media Mode [${requestedProfile}] (peer LLM: ${guard.peers.join(', ')})`);
      await exec(SESSION_SCRIPT, ['start'], {
        timeout: 15 * 60 * 1000,
        env: {
          ...process.env,
          DSG_WORKER: WORKER,
          SPARK_HOST: SPARK,
          H3_PORT: String(H3_PORT),
          DSG_LEASE_MARKER: LEASE_FILE,
          DSG_DEDICATED_MEDIA: DEDICATED_MEDIA ? '1' : '0',
          DSG_MEDIA_PROFILE: requestedProfile,
        },
      });
      nextLease.state = 'media';
      nextLease.ready_at = Date.now();
      nextLease.last_activity_at = Date.now();
      syncLeaseMarker();
      log(`Media Mode [${requestedProfile}] ready on ${WORKER} (owner: ${nextLease.owner})`);
      notifyMac(`${WORKER} is in Media Mode [${requestedProfile}] (${nextLease.owner})`);
      return nextLease;
    } catch (error) {
      const richMessage = formatExecError(error);
      log(`failed to enter Media Mode: ${richMessage}`);
      const mediaUp = await isProfileReady(requestedProfile);
      if (!mediaUp) {
        log(`Media Mode [${requestedProfile}] incomplete after startup error; rolling ${WORKER} back to ${STANDBY_TARGET_LABEL}`);
        try {
          await exec(SESSION_SCRIPT, ['stop'], {
            timeout: 20 * 60 * 1000,
            env: {...process.env, DSG_WORKER: WORKER, SPARK_HOST: SPARK, H3_PORT: String(H3_PORT), DSG_LEASE_MARKER: LEASE_FILE, DSG_DEDICATED_MEDIA: DEDICATED_MEDIA ? '1' : '0'},
          });
          log(`${WORKER} rolled back cleanly to ${STANDBY_TARGET_LABEL} after startup failure`);
        } catch (stopErr) {
          log(`WARN: rollback after failed Media Mode startup encountered error: ${formatExecError(stopErr)}`);
        }
        lease = null;
        syncLeaseMarker();
      } else {
        nextLease.state = 'media';
        nextLease.ready_at = Date.now();
        syncLeaseMarker();
      }
      throw Object.assign(new Error(richMessage), {status: error?.status});
    } finally {
      transitionPromise = null;
    }
  })();

  return {alreadyReady: false, promise: transitionPromise};
}

function releaseSession({reason = 'manual_release', force = false} = {}) {
  if (!lease) return {alreadyLlm: true, promise: Promise.resolve({restored: true})};
  if (lease.state === 'reclaiming' && transitionPromise) {
    return {alreadyLlm: false, promise: transitionPromise};
  }
  if ((hasActiveVideo() || hasActiveMusic()) && !force) {
    throw Object.assign(new Error('A media job is currently running; wait for it to finish or pass force: true.'), {status: 409});
  }
  if (lease.state === 'entering' && !force) {
    throw Object.assign(new Error('Ring is currently entering Media Mode; wait for it to finish before releasing.'), {status: 409});
  }

  const prevLease = lease;
  lease.state = 'reclaiming';
  syncLeaseMarker();

  transitionPromise = (async () => {
    try {
      log(`reclaiming ${WORKER} back to ${STANDBY_TARGET_LABEL} (${reason})`);
      await exec(SESSION_SCRIPT, ['stop'], {
        timeout: 20 * 60 * 1000,
        env: {...process.env, DSG_WORKER: WORKER, SPARK_HOST: SPARK, H3_PORT: String(H3_PORT), DSG_LEASE_MARKER: LEASE_FILE, DSG_DEDICATED_MEDIA: DEDICATED_MEDIA ? '1' : '0'},
      });
      lastReclaim = {
        at: new Date().toISOString(),
        reason,
        owner: prevLease.owner,
        jobs_completed: prevLease.jobs_completed,
        ok: true,
      };
      lease = null;
      syncLeaseMarker();
      log(DEDICATED_MEDIA ? `${WORKER} returned to ${STANDBY_TARGET_LABEL} (${reason})` : `${WORKER} restored and readmitted to LLM pool (${reason})`);
      notifyMac(`${WORKER} reclaimed back to ${STANDBY_TARGET_LABEL} (${reason})`);
      return {restored: true, reason};
    } catch (error) {
      const richMessage = formatExecError(error);
      lastReclaim = {
        at: new Date().toISOString(),
        reason,
        owner: prevLease.owner,
        jobs_completed: prevLease.jobs_completed,
        ok: false,
        error: richMessage,
      };
      log(`RESTORE FAILED on ${WORKER}: ${richMessage}`);
      notifyMac(`Restore failed on ${WORKER}: ${richMessage}`);
      // Keep lease marker cleared only if restored; leave state visible so operator sees failure.
      lease = null;
      syncLeaseMarker();
      throw Object.assign(new Error(richMessage), {status: error?.status});
    } finally {
      transitionPromise = null;
    }
  })();

  return {alreadyLlm: false, promise: transitionPromise};
}

// Background auto-reclaim watcher (every 20s): enforces idle timeout, max lease,
// and sustained LLM queue pressure on peer rings without ever interrupting a render.
setInterval(async () => {
  if (!lease || lease.state !== 'media' || transitionPromise) return;
  const now = Date.now();
  const status = await fetchGatewayStatus();
  const peerQueued = peerLlmQueueDepth(status, WORKER, {dedicatedMedia: DEDICATED_MEDIA});
  if (peerQueued > 0) {
    if (!Number.isFinite(lease.peer_queued_since)) lease.peer_queued_since = now;
  } else {
    lease.peer_queued_since = null;
  }
  const decision = evaluateReclaim(lease, {now, mediaBusy: hasActiveVideo() || hasActiveMusic(), peerQueued});
  if (decision.reclaim) {
    log(`auto-reclaiming ${WORKER}: ${decision.reason}`);
    try {
      await releaseSession({reason: decision.reason}).promise;
    } catch (error) {
      log(`auto-reclaim error: ${error.message}`);
    }
  }
}, 20000);

async function uploadImageToComfy(assetFilename, host = SPARK) {
  const safeName = path.basename(assetFilename);
  const localPath = path.join(ASSETS_DIR, safeName);
  if (!fs.existsSync(localPath)) throw new Error(`Unknown asset: ${safeName}`);
  const bytes = fs.readFileSync(localPath);
  const remoteTmp = `/tmp/dsg-upload-${randomUUID()}-${safeName.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
  const raw = await new Promise((resolve, reject) => {
    const cmd = `cat > ${remoteTmp} && curl -fsS --max-time 60 -F "image=@${remoteTmp};filename=${safeName.replace(/[^a-zA-Z0-9._-]/g, '_')}" -F "overwrite=true" http://127.0.0.1:${H3_PORT}/upload/image; rc=$?; rm -f ${remoteTmp}; exit $rc`;
    const child = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', host, cmd]);
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(out) : reject(new Error(err || `upload exited ${code}`)));
    child.stdin.end(bytes);
  });
  const parsed = JSON.parse(raw);
  if (!parsed?.name) throw new Error(`ComfyUI image upload failed for ${safeName}`);
  return parsed.name;
}

async function submitComfyWorkflow(payload, host = SPARK) {
  const raw = await new Promise((resolve, reject) => {
    const child = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', host, `curl -s --max-time 30 -X POST -H "content-type: application/json" -d @- http://127.0.0.1:${H3_PORT}/prompt`]);
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(out) : reject(new Error(err || `ssh exited ${code}`)));
    child.stdin.end(JSON.stringify(payload));
  });
  const value = JSON.parse(raw);
  if (!value.prompt_id) throw new Error(value.error?.message ?? value.error ?? 'ComfyUI rejected the workflow');
  if (value.node_errors && Object.keys(value.node_errors).length) {
    throw new Error(`Workflow node error: ${JSON.stringify(value.node_errors).slice(0, 240)}`);
  }
  return value.prompt_id;
}

async function waitForComfy(promptId, job, host = SPARK) {
  const deadline = Date.now() + 45 * 60 * 1000;
  const startedAt = Date.now();
  while (Date.now() < deadline) {
    await sleep(4000);
    if (lease) lease.last_activity_at = Date.now();
    const history = JSON.parse(await sshHost(host, `curl -s --max-time 8 http://127.0.0.1:${H3_PORT}/history/${promptId}`) || '{}');
    const record = history[promptId];
    if (record) {
      if (record.status?.status_str === 'error') {
        const msg = record.status?.messages?.find(m => m[0] === 'execution_error')?.[1]?.exception_message;
        throw new Error(msg ? `ComfyUI error: ${msg}` : 'ComfyUI reported an error for this job');
      }
      return record;
    }
    const queue = JSON.parse(await sshHost(host, `curl -s --max-time 8 http://127.0.0.1:${H3_PORT}/queue`) || '{}');
    const running = (queue.queue_running ?? []).some(row => row[1] === promptId);
    const elapsedS = Math.round((Date.now() - startedAt) / 1000);
    const msg = running ? `lane ${job.lane ?? 1} generating (${elapsedS}s)` : `lane ${job.lane ?? 1} waiting in ComfyUI queue (${elapsedS}s)`;
    job.detail = msg;
    log(msg);
    job.state = running ? 'generating' : 'queued';
  }
  throw new Error('Generation timed out after 45 minutes');
}

async function downloadComfyItem(item, destination, host = SPARK) {
  const params = new URLSearchParams({
    filename: item.filename,
    subfolder: item.subfolder ?? '',
    type: item.type ?? 'output',
  });
  const remote = `curl -fsS --max-time 120 "http://127.0.0.1:${H3_PORT}/view?${params.toString()}"`;
  const {stdout} = await exec('ssh', ['-o', 'BatchMode=yes', host, remote], {timeout: 180000, maxBuffer: 128 * 1024 * 1024, encoding: 'buffer'});
  if (!stdout.length) throw new Error(`empty download for ${item.filename}`);
  fs.writeFileSync(destination, stdout);
  return stdout.length;
}

async function probeMedia(filePath) {
  try {
    const {stdout} = await exec('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', filePath], {timeout: 15000});
    const info = JSON.parse(stdout);
    const v = (info.streams ?? []).find(s => s.codec_type === 'video');
    const a = (info.streams ?? []).find(s => s.codec_type === 'audio');
    return {
      duration_s: Number(info.format?.duration) || null,
      width: v?.width ?? null,
      height: v?.height ?? null,
      has_audio: Boolean(a),
    };
  } catch {
    return null;
  }
}

async function extractLastFrame(videoPath, assetFilename) {
  const destination = path.join(ASSETS_DIR, assetFilename);
  // Seek slightly before EOF and capture the final video frame as lossless PNG.
  await exec('ffmpeg', ['-y', '-sseof', '-0.12', '-i', videoPath, '-update', '1', '-frames:v', '1', destination], {timeout: 30000});
  if (!fs.existsSync(destination) || fs.statSync(destination).size === 0) {
    throw new Error('ffmpeg failed to extract final frame');
  }
  return {filename: assetFilename, path: destination, bytes: fs.statSync(destination).size};
}

async function stitchClips({title = 'stargate-movie', clipSpecs, normalizeAudio = true}) {
  if (!Array.isArray(clipSpecs) || clipSpecs.length < 1) {
    throw Object.assign(new Error('Provide at least one clip to stitch'), {status: 400});
  }
  const resolved = [];
  let targetW = null;
  let targetH = null;
  for (const spec of clipSpecs) {
    const job = jobs.find(j => j.id === spec.job_id && j.state === 'done');
    if (!job) throw Object.assign(new Error(`Unknown or unfinished job_id: ${spec.job_id}`), {status: 400});
    const mp4 = (job.files ?? []).find(f => f.name.endsWith('.mp4'));
    if (!mp4 || !fs.existsSync(mp4.path)) throw Object.assign(new Error(`Missing mp4 for job ${spec.job_id}`), {status: 400});
    const flac = (job.files ?? []).find(f => f.name.endsWith('.flac') && fs.existsSync(f.path));
    const probed = await probeMedia(mp4.path);
    const duration = probed?.duration_s ?? 5.0;
    const trimStart = Math.max(0, Number(spec.trim_start_s) || 0);
    const trimEnd = Math.max(0, Number(spec.trim_end_s) || 0);
    const keepDuration = Math.max(0.25, duration - trimStart - trimEnd);
    if (!targetW && probed?.width) targetW = probed.width;
    if (!targetH && probed?.height) targetH = probed.height;
    resolved.push({
      job_id: job.id,
      mp4Path: mp4.path,
      audioPath: flac ? flac.path : mp4.path,
      hasAudio: Boolean(flac || probed?.has_audio),
      trimStart,
      keepDuration,
    });
  }
  targetW = targetW || 608;
  targetH = targetH || 352;
  // Ensure even dimensions for yuv420p H.264.
  targetW = targetW - (targetW % 2);
  targetH = targetH - (targetH % 2);

  const movieId = randomUUID();
  const safeTitle = String(title || 'movie').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 40) || 'movie';
  const outName = `${movieId.slice(0, 8)}-${safeTitle}.mp4`;
  const outPath = path.join(OUT, outName);

  const args = ['-y'];
  const filters = [];
  const concatInputs = [];
  let inputIdx = 0;

  for (let i = 0; i < resolved.length; i++) {
    const item = resolved[i];
    const vIdx = inputIdx++;
    args.push('-ss', item.trimStart.toFixed(3), '-t', item.keepDuration.toFixed(3), '-i', item.mp4Path);
    filters.push(`[${vIdx}:v]scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease,pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2,fps=24,format=yuv420p,setsar=1,setpts=PTS-STARTPTS[v${i}]`);

    if (item.hasAudio && item.audioPath !== item.mp4Path) {
      const aIdx = inputIdx++;
      args.push('-ss', item.trimStart.toFixed(3), '-t', item.keepDuration.toFixed(3), '-i', item.audioPath);
      filters.push(`[${aIdx}:a]aresample=48000,aformat=channel_layouts=stereo,apad,atrim=0:${item.keepDuration.toFixed(3)},asetpts=PTS-STARTPTS[a${i}]`);
    } else if (item.hasAudio) {
      filters.push(`[${vIdx}:a]aresample=48000,aformat=channel_layouts=stereo,apad,atrim=0:${item.keepDuration.toFixed(3)},asetpts=PTS-STARTPTS[a${i}]`);
    } else {
      const aIdx = inputIdx++;
      args.push('-f', 'lavfi', '-t', item.keepDuration.toFixed(3), '-i', 'anullsrc=r=48000:cl=stereo');
      filters.push(`[${aIdx}:a]asetpts=PTS-STARTPTS[a${i}]`);
    }
    concatInputs.push(`[v${i}][a${i}]`);
  }

  filters.push(`${concatInputs.join('')}concat=n=${resolved.length}:v=1:a=1[vcat][acat]`);
  const audioOut = normalizeAudio ? '[anorm]' : '[acat]';
  if (normalizeAudio) {
    filters.push('[acat]loudnorm=I=-14:TP=-1:LRA=11[anorm]');
  }

  args.push(
    '-filter_complex', filters.join(';'),
    '-map', '[vcat]',
    '-map', audioOut,
    '-c:v', 'libx264',
    '-profile:v', 'high',
    '-pix_fmt', 'yuv420p',
    '-color_primaries', 'bt709',
    '-color_trc', 'bt709',
    '-colorspace', 'bt709',
    '-crf', '19',
    '-preset', 'medium',
    '-g', '48',
    '-movflags', '+faststart',
    '-c:a', 'aac',
    '-b:a', '192k',
    '-ar', '48000',
    outPath,
  );

  await exec('ffmpeg', args, {timeout: 180000, maxBuffer: 8 * 1024 * 1024});
  const probed = await probeMedia(outPath);
  const bytes = fs.statSync(outPath).size;

  const movieJob = {
    id: movieId,
    kind: 'movie',
    prompt: `Stitched movie: ${safeTitle} (${resolved.length} shots)`,
    mode: 'stitch',
    width: probed?.width ?? targetW,
    height: probed?.height ?? targetH,
    frames: null,
    steps: null,
    duration_s: probed?.duration_s ?? null,
    shots: resolved.map(r => r.job_id),
    state: 'done',
    restored: lease === null,
    files: [{name: outName, path: outPath, bytes}],
    created_at: new Date().toISOString(),
    finished_at: new Date().toISOString(),
  };
  jobs.unshift(movieJob);
  saveJobs();
  return movieJob;
}

async function runGenerationJob(job, host = SPARK) {
  const startedAt = Date.now();
  try {
    if (!lease || lease.state !== 'media') {
      job.state = 'switching';
      job.detail = 'switching ring to Media Mode';
      saveJobs();
      const {promise} = acquireSession({
        owner: job.owner || 'studio',
        reason: `generate ${job.mode}`,
        idleTimeoutMin: job.idle_timeout_min,
      });
      await promise;
    } else {
      lease.last_activity_at = Date.now();
      syncLeaseMarker();
    }

    job.state = 'uploading';
    job.detail = `uploading assets to lane ${job.lane ?? 1}`;
    saveJobs();
    let uploadedFirst = null;
    let uploadedLast = null;
    const uploadedRefs = [];
    if (job.first_frame) {
      log(`uploading first_frame ${job.first_frame} to ComfyUI lane ${job.lane ?? 1}`);
      uploadedFirst = await uploadImageToComfy(job.first_frame, host);
    }
    if (job.last_frame) {
      log(`uploading last_frame ${job.last_frame} to ComfyUI lane ${job.lane ?? 1}`);
      uploadedLast = await uploadImageToComfy(job.last_frame, host);
    }
    for (const ref of job.ref_images ?? []) {
      log(`uploading reference image ${ref} to ComfyUI lane ${job.lane ?? 1}`);
      uploadedRefs.push(await uploadImageToComfy(ref, host));
    }

    job.state = 'generating';
    job.detail = `submitting to lane ${job.lane ?? 1}`;
    log(`submitting H3 (${job.mode}) on lane ${job.lane ?? 1} · ${job.width}×${job.height} · ${job.frames}f · ${job.steps} steps`);
    saveJobs();
    const {workflow, meta} = buildH3Workflow({
      mode: job.mode,
      prompt: job.prompt,
      width: job.width,
      height: job.height,
      frames: job.frames,
      steps: job.steps,
      seed: job.seed,
      encoder: ENCODER,
      firstFrame: uploadedFirst,
      lastFrame: uploadedLast,
      refImages: uploadedRefs,
      soundscape: job.soundscape,
      music: job.music,
      filenamePrefix: `stargate_studio/${job.id.slice(0, 8)}`,
    });
    job.seed = meta.seed;
    job.frames = meta.frames;
    job.unet = meta.unet;

    const promptId = await submitComfyWorkflow({prompt: workflow, client_id: `studio-${job.id}`}, host);
    job.prompt_id = promptId;
    saveJobs();

    const record = await waitForComfy(promptId, job, host);
    const items = [];
    for (const output of Object.values(record.outputs ?? {})) {
      for (const entries of Object.values(output)) {
        for (const item of Array.isArray(entries) ? entries : []) {
          if (item?.filename) items.push(item);
        }
      }
    }

    job.state = 'saving';
    job.detail = `downloading rendered clip from lane ${job.lane ?? 1}`;
    log(`downloading rendered clip and audio from lane ${job.lane ?? 1}`);
    saveJobs();
    for (const item of items) {
      const localName = `${job.id.slice(0, 8)}-${path.basename(item.filename)}`;
      const destination = path.join(OUT, localName);
      await downloadComfyItem(item, destination, host);
      job.files.push({
        name: localName,
        url: `/api/studio/clips/${encodeURIComponent(localName)}`,
        path: destination,
        bytes: fs.statSync(destination).size,
      });
    }
    const mp4 = job.files.find(file => file.name.endsWith('.mp4'));
    if (!mp4) throw new Error('No video file was produced by ComfyUI');
    const probed = await probeMedia(mp4.path);
    job.duration_s = probed?.duration_s ?? null;
    job.render_s = Math.round((Date.now() - startedAt) / 1000);
    job.detail = '';
    job.state = 'done';
    job.finished_at = new Date().toISOString();
    if (lease) {
      lease.jobs_completed += 1;
      lease.last_activity_at = Date.now();
      syncLeaseMarker();
    }
    log(`clip ready on lane ${job.lane ?? 1} (${job.render_s}s, ${job.duration_s ? job.duration_s.toFixed(1) + 's video' : 'ok'})`);
  } catch (error) {
    job.error = error.message;
    job.detail = '';
    job.state = 'failed';
    job.finished_at = new Date().toISOString();
    log(`job failed on lane ${job.lane ?? 1}: ${error.message}`);
  } finally {
    activeJobs.delete(host);
    saveJobs();
    if (job.keep_warm === false && !hasActiveVideo() && !hasActiveMusic() && lease?.state === 'media') {
      try {
        await releaseSession({reason: 'single_shot_complete'}).promise;
        job.restored = true;
      } catch (error) {
        job.error = `${job.error ? job.error + ' · ' : ''}RESTORE FAILED: ${error.message}`;
        job.restored = false;
      }
      saveJobs();
    }
  }
}


const sshHost = async (host, command, timeout = 120000) =>
  (await exec('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', host, command], {timeout, maxBuffer: 16 * 1024 * 1024})).stdout;

async function isAceReady(host = MUSIC_HOST) {
  try {
    const out = await sshHost(host, `curl -fsS --max-time 4 http://127.0.0.1:${ACE_PORT}/health`, 12000);
    const parsed = JSON.parse(out);
    return parsed?.data?.status === 'ok' && parsed?.data?.models_initialized === true;
  } catch {
    return false;
  }
}

async function aceRequestJson(route, payload = undefined, {host = MUSIC_HOST, timeoutMs = 45000} = {}) {
  if (payload === undefined) {
    const out = await sshHost(host, `curl -fsS --max-time 15 "http://127.0.0.1:${ACE_PORT}${route}"`, timeoutMs);
    return JSON.parse(out);
  }
  const raw = await new Promise((resolve, reject) => {
    const child = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', host, `curl -sS --max-time 60 -X POST -H "content-type: application/json" -d @- "http://127.0.0.1:${ACE_PORT}${route}"`]);
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(out) : reject(new Error(err || `ssh exited ${code}`)));
    child.stdin.end(JSON.stringify(payload));
  });
  return JSON.parse(raw);
}

async function downloadAceAudio(remoteFileField, destination, host = MUSIC_HOST) {
  let queryPath = `/v1/audio?${new URLSearchParams({path: remoteFileField}).toString()}`;
  if (typeof remoteFileField === 'string' && remoteFileField.startsWith('/v1/audio?')) {
    queryPath = remoteFileField;
  }
  const remoteCmd = `curl -fsS --max-time 180 "http://127.0.0.1:${ACE_PORT}${queryPath}"`;
  const {stdout} = await exec('ssh', ['-o', 'BatchMode=yes', host, remoteCmd], {timeout: 210000, maxBuffer: 192 * 1024 * 1024, encoding: 'buffer'});
  if (!stdout.length) throw new Error(`Empty audio download from ACE-Step for ${remoteFileField}`);
  fs.writeFileSync(destination, stdout);
  return stdout.length;
}

async function stageAudioToMusicHosts(filename, bytes) {
  const targetHosts = [...new Set(activeMusicHosts())];
  const remoteRel = `${ACE_UPLOAD_REL_DIR}/${filename}`;
  await Promise.all(targetHosts.map(host => new Promise((resolve, reject) => {
    const remoteDir = `${ACE_REMOTE_DATA_DIR}/${ACE_UPLOAD_REL_DIR}`;
    const remoteFile = `${remoteDir}/${filename}`;
    const cmd = `mkdir -p "${remoteDir}" && cat > "${remoteFile}.tmp" && mv "${remoteFile}.tmp" "${remoteFile}"`;
    const child = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', host, cmd]);
    let err = '';
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error(err || `audio upload failed on ${host} (${code})`)));
    child.stdin.end(bytes);
  })));
  return remoteRel;
}

async function runSingleMusicBatch(job, host, seedChunk, batchIndex, totalBatches) {
  const takeLabel = seedChunk
    ? `take ${batchIndex + 1}/${totalBatches} (seed ${seedChunk.join(',')})`
    : `take ${batchIndex + 1}/${totalBatches}`;
  job.detail = takeLabel;
  log(`submitting ACE-Step 1.5 XL SFT ${takeLabel} on ${host} (${job.sampler_mode} · ${job.steps} steps · cfg ${job.cfg} · dcw=${job.dcw_enabled} · cot_metas=${job.use_cot_metas})`);
  saveJobs();

  const acePayload = {
    task_type: job.task_type ?? 'text2music',
    prompt: job.caption,
    lyrics: job.lyrics,
    audio_duration: job.duration,
    inference_steps: job.steps,
    guidance_scale: job.cfg,
    sampler_mode: job.sampler_mode,
    dcw_enabled: job.dcw_enabled,
    shift: job.shift,
    infer_method: job.infer_method,
    thinking: job.thinking,
    use_cot_caption: job.use_cot_caption,
    use_cot_language: false,
    use_cot_metas: job.use_cot_metas,
    vocal_language: job.vocal_language,
    instrumental: job.instrumental,
    audio_format: job.audio_format,
    batch_size: seedChunk ? seedChunk.length : job.batch_size,
    use_random_seed: seedChunk === null,
  };
  if (seedChunk) {
    acePayload.seed = seedChunk.length === 1 ? seedChunk[0] : seedChunk.join(',');
  }
  if (job.global_caption) acePayload.global_caption = job.global_caption;
  if (job.bpm !== null) acePayload.bpm = job.bpm;
  if (job.keyscale) acePayload.key_scale = job.keyscale;
  if (job.timesignature) acePayload.time_signature = String(job.timesignature);
  if (job.src_audio_path) acePayload.src_audio_path = job.src_audio_path;
  if (job.reference_audio_path) acePayload.reference_audio_path = job.reference_audio_path;
  if (job.repainting_start !== null && job.repainting_start !== undefined) acePayload.repainting_start = job.repainting_start;
  if (job.repainting_end !== null && job.repainting_end !== undefined) acePayload.repainting_end = job.repainting_end;
  if (job.repaint_mode) acePayload.repaint_mode = job.repaint_mode;
  if (job.repaint_strength !== null && job.repaint_strength !== undefined) acePayload.repaint_strength = job.repaint_strength;
  if (job.audio_cover_strength !== null && job.audio_cover_strength !== undefined) acePayload.audio_cover_strength = job.audio_cover_strength;
  if (job.cover_noise_strength !== null && job.cover_noise_strength !== undefined) acePayload.cover_noise_strength = job.cover_noise_strength;

  const submitResp = await aceRequestJson('/release_task', acePayload, {host});
  const taskId = submitResp?.data?.task_id;
  if (!taskId) {
    throw new Error(`ACE-Step rejected submission: ${JSON.stringify(submitResp).slice(0, 300)}`);
  }
  job.native_task_ids = [...(job.native_task_ids ?? []), taskId];
  job.native_task_id = taskId;
  saveJobs();

  // Per-take 45-minute deadline so 8-24 seed sequential sweeps never hit a single-take wall clock.
  const deadline = Date.now() + 45 * 60 * 1000;
  let finalItems = null;
  while (Date.now() < deadline) {
    await sleep(3000);
    if (lease) lease.last_activity_at = Date.now();
    const qResp = await aceRequestJson('/query_result', {task_id_list: [taskId]}, {host});
    const row = Array.isArray(qResp?.data) ? qResp.data.find(r => r.task_id === taskId) : null;
    if (!row || row.status === 0) continue;
    let parsedRes = row.result;
    if (typeof parsedRes === 'string') {
      try { parsedRes = JSON.parse(parsedRes); } catch {}
    }
    if (row.status === 2 && Array.isArray(parsedRes) && parsedRes.some(it => it?.status === 0)) {
      continue;
    }
    if (row.status !== 1) {
      throw new Error(`ACE-Step generation failed (status=${row.status}): ${JSON.stringify(parsedRes).slice(0, 320)}`);
    }
    finalItems = Array.isArray(parsedRes) ? parsedRes : [];
    break;
  }
  if (!finalItems) throw new Error(`ACE-Step generation timed out after 45 minutes (${takeLabel})`);

  const produced = [];
  let itemIdx = 0;
  for (const item of finalItems) {
    if (typeof item?.file !== 'string' || !item.file) continue;
    itemIdx += 1;
    const ext = path.extname(item.file.split('?')[0]) || `.${job.audio_format}`;
    const resolvedSeed = seedChunk && seedChunk[itemIdx - 1] !== undefined ? seedChunk[itemIdx - 1] : (item?.seed_value ?? null);
    const seedTag = resolvedSeed !== null && resolvedSeed !== ''
      ? `seed${String(resolvedSeed).replace(/[^a-zA-Z0-9_-]/g, '_')}`
      : `take${batchIndex + 1}${finalItems.length > 1 ? `_${itemIdx}` : ''}`;
    const localName = `${job.id.slice(0, 8)}-${seedTag}${ext}`;
    const destination = path.join(OUT, localName);
    const bytes = await downloadAceAudio(item.file, destination, host);
    const probed = await probeMedia(destination);
    const fileRecord = {
      name: localName,
      url: `/api/studio/clips/${encodeURIComponent(localName)}`,
      path: destination,
      bytes,
      duration_s: probed?.duration_s ?? null,
      seed: resolvedSeed,
      ...(item?.effective_params ? {effective_params: item.effective_params} : {}),
    };
    produced.push({order: batchIndex * 16 + itemIdx, fileRecord});
    job.files.push(fileRecord);
    job.completed_takes = job.files.length;
    saveJobs();
  }
  return produced;
}

async function runMusicGenerationJob(job, initialHosts) {
  const startedAt = Date.now();
  const claimedHosts = [...initialHosts];
  try {
    if (!lease || lease.state !== 'media') {
      job.state = 'switching';
      job.detail = 'switching ring to Media Mode';
      saveJobs();
      const {promise} = acquireSession({
        owner: job.owner || 'acefarm',
        reason: 'music generate (ace-step-v15-xl-sft)',
        idleTimeoutMin: job.idle_timeout_min,
        profile: job.profile,
      });
      await promise;
    } else {
      lease.last_activity_at = Date.now();
      syncLeaseMarker();
    }

    // Build sequential batch_size=1 chunks by default (43% faster per song on GB10 SDPA),
    // unless caller explicitly passed batch_size > 1.
    const batches = [];
    if (Array.isArray(job.seeds) && job.seeds.length) {
      const chunkSize = Math.max(1, job.batch_size || 1);
      for (let i = 0; i < job.seeds.length; i += chunkSize) {
        batches.push(job.seeds.slice(i, i + chunkSize));
      }
    } else if (job.seed !== null) {
      batches.push([job.seed]);
    } else {
      batches.push(null);
    }
    job.total_takes = Array.isArray(job.seeds) && job.seeds.length ? job.seeds.length : job.batch_size;
    job.state = 'generating';
    saveJobs();

    // If additional music lanes became free (e.g. in music-3x profile) and we have multiple batches, enlist them.
    if (batches.length > claimedHosts.length) {
      for (const extra of pickFreeMusicHosts(batches.length - claimedHosts.length)) {
        if (!claimedHosts.includes(extra)) {
          activeMusicJobs.set(extra, job);
          claimedHosts.push(extra);
        }
      }
    }

    let nextBatch = 0;
    const orderedOutputs = [];
    await Promise.all(claimedHosts.map(async host => {
      while (nextBatch < batches.length) {
        const idx = nextBatch++;
        const produced = await runSingleMusicBatch(job, host, batches[idx], idx, batches.length);
        orderedOutputs.push(...produced);
      }
    }));

    if (!job.files.length) throw new Error('ACE-Step completed without returning downloadable audio files');
    orderedOutputs.sort((a, b) => a.order - b.order);
    job.files = orderedOutputs.map(x => x.fileRecord);
    job.duration_s = job.files[0].duration_s ?? (job.duration > 0 ? job.duration : null);
    job.render_s = Math.round((Date.now() - startedAt) / 1000);
    job.detail = '';
    job.state = 'done';
    job.finished_at = new Date().toISOString();
    if (lease) {
      lease.jobs_completed += 1;
      lease.last_activity_at = Date.now();
      syncLeaseMarker();
    }
    log(`music ready (${job.files.length} file(s) in ${job.render_s}s across ${claimedHosts.length} lane(s))`);
  } catch (error) {
    job.error = error.message;
    job.detail = '';
    job.state = 'failed';
    job.finished_at = new Date().toISOString();
    log(`music job failed: ${error.message}`);
  } finally {
    for (const host of claimedHosts) {
      if (activeMusicJobs.get(host) === job) activeMusicJobs.delete(host);
    }
    saveJobs();
    if (job.keep_warm === false && !hasActiveVideo() && !hasActiveMusic() && lease?.state === 'media') {
      releaseSession({reason: 'single_music_job_complete'}).promise.catch(() => {});
    }
  }
}

const json = (res, code, value) => {
  const body = JSON.stringify(value);
  res.writeHead(code, {'content-type': 'application/json', 'cache-control': 'no-store'});
  res.end(body);
};

async function readBody(req, maxBytes = 25 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw Object.assign(new Error('Request too large'), {status: 413});
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const server = http.createServer(async (req, res) => {
  const url = req.url?.split('?')[0] ?? '/';
  res.on('finish', () => console.log(`${new Date().toISOString()} ${req.method} ${url} ${res.statusCode} ${req.headers.range ?? ''}`));

  try {
    if (req.method === 'GET' && url === '/api/help') {
      res.writeHead(200, {'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store'});
      return res.end(API_DOC);
    }
    if (req.method === 'GET' && url === '/api/config') {
      return json(res, 200, {
        ring_id: WORKER,
        dedicated: DEDICATED_MEDIA,
        standby_service: STANDBY_TARGET_LABEL,
        video_lanes_total: H3_HOSTS.length,
        presets: PRESETS,
        default_preset: 'draft',
        encoder: ENCODER,
        default_idle_timeout_min: Math.round(DEFAULT_IDLE_TIMEOUT_MS / 60000),
        modes: ['t2v', 'i2v', 'fl2v', 'ref2v'],
      });
    }
    if (req.method === 'GET' && url === '/api/session') {
      const status = await fetchGatewayStatus();
      const peerQueued = peerLlmQueueDepth(status, WORKER, {dedicatedMedia: DEDICATED_MEDIA});
      return json(res, 200, {
        ...sessionSnapshot(Date.now(), peerQueued),
        peer_llm_queued: peerQueued,
        can_enter: lease ? {ok: true, dedicated: DEDICATED_MEDIA} : canEnterMediaMode(status, WORKER, {dedicatedMedia: DEDICATED_MEDIA}),
      });
    }
    if (req.method === 'POST' && url === '/api/session/acquire') {
      const raw = await readBody(req, 16384);
      const input = raw.length ? JSON.parse(raw.toString('utf8')) : {};
      if (!lease) {
        const status = await fetchGatewayStatus();
        const guard = canEnterMediaMode(status, WORKER, {dedicatedMedia: DEDICATED_MEDIA});
        if (!guard.ok) return json(res, 409, {error: guard.reason});
      }
      const {alreadyReady, promise} = acquireSession({
        owner: input.owner ?? 'hermes',
        reason: input.reason ?? 'media session',
        idleTimeoutMin: input.idle_timeout_min,
        profile: input.profile,
      });
      promise.catch(() => {});
      return json(res, alreadyReady ? 200 : 202, sessionSnapshot());
    }
    if (req.method === 'POST' && url === '/api/session/heartbeat') {
      if (!lease || lease.state !== 'media') return json(res, 409, {error: 'No active Media Mode lease'});
      const raw = await readBody(req, 16384);
      const input = raw.length ? JSON.parse(raw.toString('utf8')) : {};
      lease.last_activity_at = Date.now();
      if (input.idle_timeout_min !== undefined) lease.idle_timeout_ms = clampIdleTimeoutMs(input.idle_timeout_min);
      if (input.owner) lease.owner = String(input.owner).slice(0, 64);
      syncLeaseMarker();
      return json(res, 200, sessionSnapshot());
    }
    if (req.method === 'POST' && url === '/api/session/release') {
      const raw = await readBody(req, 16384);
      const input = raw.length ? JSON.parse(raw.toString('utf8')) : {};
      const {alreadyLlm, promise} = releaseSession({reason: input.reason ?? 'explicit_release', force: input.force === true});
      promise.catch(() => {});
      return json(res, alreadyLlm ? 200 : 202, sessionSnapshot());
    }
    if (req.method === 'GET' && url === '/api/assets') {
      const files = fs.readdirSync(ASSETS_DIR)
        .filter(f => /\.(png|jpe?g|webp)$/i.test(f))
        .map(name => {
          const stat = fs.statSync(path.join(ASSETS_DIR, name));
          return {filename: name, bytes: stat.size, updated_at: stat.mtime.toISOString(), url: `/api/studio/assets/${encodeURIComponent(name)}`};
        })
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
      return json(res, 200, {assets: files});
    }
    if (req.method === 'GET' && url.startsWith('/api/assets/')) {
      const name = path.basename(decodeURIComponent(url.slice('/api/assets/'.length)));
      const file = path.join(ASSETS_DIR, name);
      if (!fs.existsSync(file)) return json(res, 404, {error: 'Unknown asset'});
      const type = name.endsWith('.png') ? 'image/png' : name.endsWith('.webp') ? 'image/webp' : 'image/jpeg';
      res.writeHead(200, {'content-type': type, 'cache-control': 'no-store'});
      return fs.createReadStream(file).pipe(res);
    }
    if (req.method === 'POST' && url === '/api/assets') {
      const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
      let ext = '.png';
      let baseName = 'asset';
      let bytes;
      if (contentType.startsWith('application/json')) {
        const input = JSON.parse((await readBody(req, 20 * 1024 * 1024)).toString('utf8'));
        if (!input?.data_base64 || typeof input.data_base64 !== 'string') return json(res, 400, {error: 'data_base64 is required'});
        const cleaned = input.data_base64.replace(/^data:image\/\w+;base64,/, '');
        bytes = Buffer.from(cleaned, 'base64');
        const given = String(input.filename ?? 'asset.png');
        ext = path.extname(given).toLowerCase() || '.png';
        if (!['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) ext = '.png';
        baseName = path.basename(given, path.extname(given)).replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 32) || 'asset';
      } else if (contentType.startsWith('image/')) {
        bytes = await readBody(req, 20 * 1024 * 1024);
        ext = contentType.includes('jpeg') ? '.jpg' : contentType.includes('webp') ? '.webp' : '.png';
      } else {
        return json(res, 415, {error: 'Send image/* binary or JSON {filename, data_base64}'});
      }
      if (!bytes.length) return json(res, 400, {error: 'Empty image payload'});
      const filename = `${randomUUID().slice(0, 8)}-${baseName}${ext}`;
      fs.writeFileSync(path.join(ASSETS_DIR, filename), bytes, {mode: 0o600});
      return json(res, 201, {filename, bytes: bytes.length, url: `/api/studio/assets/${encodeURIComponent(filename)}`});
    }
    if (req.method === 'GET' && url === '/api/jobs') {
      const firstVideo = firstActiveVideoJob();
      const firstMusic = firstActiveMusicJob();
      return json(res, 200, {
        jobs: jobs.slice(0, 36),
        active: firstVideo?.id ?? firstMusic?.id ?? null,
        active_video_ids: [...activeJobs.values()].map(j => j.id),
        active_music_id: firstMusic?.id ?? null,
        active_music_ids: [...new Set(activeMusicJobs.values())].map(j => j.id),
        session: sessionSnapshot(),
      });
    }
    if (req.method === 'GET' && url.startsWith('/api/jobs/')) {
      const id = url.slice('/api/jobs/'.length);
      const job = jobs.find(row => row.id === id);
      const runningVideo = activeVideoJobById(id);
      const runningMusic = activeMusicJobById(id);
      const isRunning = Boolean(runningVideo || runningMusic);
      return job ? json(res, 200, {...job, detail: runningVideo?.detail || runningMusic?.detail || (isRunning ? detail : ''), session: sessionSnapshot()}) : json(res, 404, {error: 'Unknown job'});
    }
    if (req.method === 'POST' && /^\/api\/jobs\/[^/]+\/last-frame$/.test(url)) {
      const id = url.split('/')[3];
      const job = jobs.find(row => row.id === id && row.state === 'done');
      if (!job) return json(res, 404, {error: 'Unknown or unfinished job'});
      const mp4 = (job.files ?? []).find(f => f.name.endsWith('.mp4'));
      if (!mp4 || !fs.existsSync(mp4.path)) return json(res, 404, {error: 'Clip file missing'});
      const assetName = `${job.id.slice(0, 8)}-last-frame.png`;
      const extracted = await extractLastFrame(mp4.path, assetName);
      if (lease?.state === 'media') {
        lease.last_activity_at = Date.now();
        syncLeaseMarker();
      }
      return json(res, 201, {filename: extracted.filename, bytes: extracted.bytes, url: `/api/studio/assets/${encodeURIComponent(extracted.filename)}`});
    }
    if (req.method === 'DELETE' && url.startsWith('/api/jobs/')) {
      const id = url.slice('/api/jobs/'.length);
      const job = jobs.find(row => row.id === id);
      if (!job) return json(res, 404, {error: 'Unknown job'});
      if (activeVideoJobById(id) || activeMusicJobById(id)) return json(res, 409, {error: 'This job is still running'});
      for (const file of job.files ?? []) {
        try { fs.rmSync(file.path, {force: true}); } catch {}
      }
      jobs.splice(jobs.indexOf(job), 1);
      saveJobs();
      return json(res, 200, {ok: true, deleted: id});
    }
    if (req.method === 'GET' && url.startsWith('/clips/')) {
      const name = path.basename(decodeURIComponent(url.slice('/clips/'.length)));
      const file = path.join(OUT, name);
      if (!fs.existsSync(file)) return json(res, 404, {error: 'Unknown clip'});
      const size = fs.statSync(file).size;
      const type = name.endsWith('.mp4') ? 'video/mp4' : name.endsWith('.flac') ? 'audio/flac' : 'application/octet-stream';
      const range = req.headers.range;
      if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
        if (!match) {
          res.writeHead(416, {'content-range': `bytes */${size}`});
          return res.end();
        }
        const start = match[1] ? Number(match[1]) : 0;
        const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
        if (start >= size || start > end) {
          res.writeHead(416, {'content-range': `bytes */${size}`});
          return res.end();
        }
        res.writeHead(206, {'content-type': type, 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1});
        return fs.createReadStream(file, {start, end}).pipe(res);
      }
      res.writeHead(200, {'content-type': type, 'accept-ranges': 'bytes', 'content-length': size});
      return fs.createReadStream(file).pipe(res);
    }
    if (req.method === 'POST' && url === '/api/generate') {
      if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) return json(res, 403, {error: 'Same-origin only'});
      const assignedHost = pickFreeVideoHost();
      if (!assignedHost) return json(res, 409, {error: `All ${H3_HOSTS.length} H3 video lanes are currently busy`});
      if (lease?.state === 'reclaiming') return json(res, 409, {error: 'Ring is currently returning to LLM mode'});
      const input = JSON.parse((await readBody(req, 32768)).toString('utf8'));
      const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
      if (!prompt || prompt.length > 2000) return json(res, 400, {error: 'Write a prompt of 1–2000 characters'});
      const preset = PRESETS[input.preset] ?? PRESETS.draft;
      const steps = Number.isSafeInteger(input.steps) ? Math.min(30, Math.max(4, input.steps)) : preset.steps;
      const frames = snapH3Frames(input.frames ?? preset.frames);
      const mode = ['t2v', 'i2v', 'fl2v', 'ref2v'].includes(input.mode) ? input.mode : (Array.isArray(input.ref_images) && input.ref_images.length ? 'ref2v' : (input.first_frame || input.last_frame ? 'fl2v' : 't2v'));
      const firstFrame = typeof input.first_frame === 'string' && input.first_frame.trim() ? path.basename(input.first_frame.trim()) : null;
      const lastFrame = typeof input.last_frame === 'string' && input.last_frame.trim() ? path.basename(input.last_frame.trim()) : null;
      const refImages = Array.isArray(input.ref_images) ? input.ref_images.filter(x => typeof x === 'string' && x.trim()).map(x => path.basename(x.trim())).slice(0, 9) : [];
      if (mode === 'ref2v' && !refImages.length) return json(res, 400, {error: 'ref2v mode requires at least one uploaded asset in ref_images'});
      if ((mode === 'i2v' || mode === 'fl2v') && !firstFrame && !lastFrame) return json(res, 400, {error: `${mode} mode requires first_frame and/or last_frame`});
      for (const name of [firstFrame, lastFrame, ...refImages].filter(Boolean)) {
        if (!fs.existsSync(path.join(ASSETS_DIR, name))) return json(res, 400, {error: `Asset not found: ${name}`});
      }
      if (!lease) {
        const status = await fetchGatewayStatus();
        const guard = canEnterMediaMode(status, WORKER, {dedicatedMedia: DEDICATED_MEDIA});
        if (!guard.ok) return json(res, 409, {error: guard.reason});
      }
      // Re-check host availability after any async status preflight to prevent races.
      const finalHost = !activeJobs.has(assignedHost) ? assignedHost : pickFreeVideoHost();
      if (!finalHost) return json(res, 409, {error: `All ${H3_HOSTS.length} H3 video lanes are currently busy`});
      const lane = H3_HOSTS.indexOf(finalHost) + 1;
      const job = {
        id: randomUUID(),
        kind: 'clip',
        lane,
        mode,
        prompt,
        preset: input.preset ?? 'draft',
        width: preset.width,
        height: preset.height,
        frames,
        steps,
        seed: Number.isSafeInteger(input.seed) && input.seed >= 0 ? input.seed : null,
        first_frame: firstFrame,
        last_frame: lastFrame,
        ref_images: refImages,
        soundscape: typeof input.soundscape === 'string' && input.soundscape.trim() ? input.soundscape.trim().slice(0, 400) : null,
        music: typeof input.music === 'string' && input.music.trim() ? input.music.trim().slice(0, 200) : null,
        owner: typeof input.owner === 'string' && input.owner.trim() ? input.owner.trim().slice(0, 64) : (lease?.owner ?? 'studio'),
        keep_warm: input.keep_warm !== false,
        idle_timeout_min: input.idle_timeout_min,
        state: lease?.state === 'media' ? 'uploading' : 'switching',
        detail: '',
        files: [],
        created_at: new Date().toISOString(),
      };
      jobs.unshift(job);
      activeJobs.set(finalHost, job);
      saveJobs();
      void runGenerationJob(job, finalHost);
      return json(res, 202, job);
    }
    if (req.method === 'GET' && url === '/api/music/health') {
      const mHosts = activeMusicHosts();
      const readiness = lease?.state === 'media'
        ? await Promise.all(mHosts.map(async h => ({host: h, ready: await isAceReady(h), busy: activeMusicJobs.has(h)})))
        : mHosts.map(h => ({host: h, ready: false, busy: false}));
      const ready = readiness.some(r => r.ready);
      let stats = null;
      const firstReadyHost = readiness.find(r => r.ready)?.host;
      if (firstReadyHost) {
        try { stats = (await aceRequestJson('/v1/stats', undefined, {host: firstReadyHost}))?.data ?? null; } catch {}
      }
      return json(res, 200, {
        ring_id: WORKER,
        profile: currentProfile(),
        music_host: MUSIC_HOST,
        music_lanes_total: mHosts.length,
        music_lanes_busy: activeMusicJobs.size,
        lanes: readiness,
        port: ACE_PORT,
        engine: 'acestep-v15-xl-sft',
        lm_model: 'acestep-5Hz-lm-4B',
        defaults: {sampler_mode: 'heun', dcw_enabled: false, steps: 80, cfg: 3.0, shift: 1.0, infer_method: 'ode', thinking: false, use_cot_metas: false, batch_size: 1},
        mode: lease?.state ?? 'llm',
        ready,
        music_busy: hasActiveMusic(),
        stats,
      });
    }
    if (req.method === 'POST' && url === '/api/ace-step/upload') {
      const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
      const fullUrl = new URL(req.url ?? '/api/ace-step/upload', 'http://127.0.0.1');
      let givenName = String(req.headers['x-filename'] ?? fullUrl.searchParams.get('filename') ?? 'audio.flac');
      let bytes;
      if (contentType.startsWith('application/json')) {
        const input = JSON.parse((await readBody(req, 88 * 1024 * 1024)).toString('utf8'));
        if (!input?.data_base64 || typeof input.data_base64 !== 'string') return json(res, 400, {error: 'data_base64 is required'});
        givenName = String(input.filename ?? givenName);
        const cleaned = input.data_base64.replace(/^data:audio\/[a-z0-9.+-]+;base64,/, '');
        bytes = Buffer.from(cleaned, 'base64');
      } else if (contentType.startsWith('audio/') || contentType === 'application/octet-stream') {
        bytes = await readBody(req, 64 * 1024 * 1024);
      } else {
        return json(res, 415, {error: 'Send audio/* binary (or application/octet-stream) or JSON {filename, data_base64}'});
      }
      if (!bytes.length) return json(res, 400, {error: 'Empty audio payload'});
      let ext = path.extname(givenName).toLowerCase();
      if (!['.flac', '.wav', '.mp3', '.ogg', '.m4a', '.opus', '.aac'].includes(ext)) {
        ext = contentType.includes('wav') ? '.wav' : contentType.includes('mpeg') || contentType.includes('mp3') ? '.mp3' : '.flac';
      }
      const baseName = path.basename(givenName, path.extname(givenName)).replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 40) || 'audio';
      const filename = `${randomUUID().slice(0, 8)}-${baseName}${ext}`;
      const containerPath = await stageAudioToMusicHosts(filename, bytes);
      if (lease?.state === 'media') {
        lease.last_activity_at = Date.now();
        syncLeaseMarker();
      }
      return json(res, 201, {filename, container_path: containerPath, bytes: bytes.length});
    }
    if (req.method === 'POST' && url === '/api/music/generate') {
      if (lease?.state === 'reclaiming') return json(res, 409, {error: 'Ring is currently returning to LLM mode'});
      const input = JSON.parse((await readBody(req, 128 * 1024)).toString('utf8'));
      const caption = String(input.caption ?? input.prompt ?? '').trim();
      const taskType = typeof input.task_type === 'string' && input.task_type.trim() ? input.task_type.trim() : 'text2music';
      if (!caption && taskType === 'text2music') return json(res, 400, {error: 'Provide caption (or prompt) of 1–2000 characters'});
      if (caption.length > 2000) return json(res, 400, {error: 'Caption/prompt exceeds 2000 characters'});
      const samplerMode = String(input.sampler_mode ?? input.solver ?? 'heun').trim().toLowerCase();
      if (!['heun', 'euler'].includes(samplerMode)) return json(res, 400, {error: 'sampler_mode must be "heun" or "euler"'});
      const lyrics = typeof input.lyrics === 'string' ? input.lyrics : '';
      if (!lease) {
        const status = await fetchGatewayStatus();
        const guard = canEnterMediaMode(status, WORKER, {dedicatedMedia: DEDICATED_MEDIA});
        if (!guard.ok) return json(res, 409, {error: guard.reason});
      }
      const seeds = Array.isArray(input.seeds)
        ? input.seeds.map(Number).filter(n => Number.isSafeInteger(n) && n >= 0).slice(0, 24)
        : null;
      const explicitBatch = Number.isSafeInteger(input.batch_size) && input.batch_size >= 1
        ? Math.min(8, input.batch_size)
        : null;
      const desiredLanes = seeds?.length ? Math.ceil(seeds.length / (explicitBatch ?? 1)) : 1;
      const freeHosts = pickFreeMusicHosts(desiredLanes);
      if (!freeHosts.length) {
        return json(res, 409, {error: `All ${activeMusicHosts().length} music lane(s) are currently busy`});
      }
      const rawDuration = input.duration ?? input.audio_duration;
      const parsedDuration = rawDuration === -1 || rawDuration === '-1'
        ? -1
        : Math.min(360, Math.max(10, Number(rawDuration) || 180));
      const thinking = input.thinking === true;
      const useCotMetas = typeof input.use_cot_metas === 'boolean' ? input.use_cot_metas : thinking;
      const safeRelAudio = val => (typeof val === 'string' && val.trim() && !path.isAbsolute(val.trim()) && !val.includes('..')) ? val.trim() : null;
      if (input.src_audio_path && !safeRelAudio(input.src_audio_path)) return json(res, 400, {error: 'src_audio_path must be a relative container_path from POST /api/studio/ace-step/upload'});
      if (input.reference_audio_path && !safeRelAudio(input.reference_audio_path)) return json(res, 400, {error: 'reference_audio_path must be a relative container_path from POST /api/studio/ace-step/upload'});
      const job = {
        id: randomUUID(),
        kind: 'music',
        engine: 'acestep-v15-xl-sft',
        task_type: taskType,
        caption,
        global_caption: typeof input.global_caption === 'string' ? input.global_caption.slice(0, 2000) : '',
        prompt: caption,
        lyrics,
        bpm: Number.isFinite(Number(input.bpm)) && Number(input.bpm) > 0 ? Math.round(Number(input.bpm)) : null,
        keyscale: typeof (input.keyscale ?? input.key_scale ?? input.key) === 'string' ? String(input.keyscale ?? input.key_scale ?? input.key).trim().slice(0, 32) : null,
        timesignature: input.timesignature ?? input.time_signature ?? null,
        duration: parsedDuration,
        steps: Number.isSafeInteger(input.steps ?? input.inference_steps) ? Math.min(150, Math.max(8, Number(input.steps ?? input.inference_steps))) : 80,
        cfg: Number.isFinite(Number(input.cfg ?? input.guidance_scale)) ? Number(input.cfg ?? input.guidance_scale) : 3.0,
        sampler_mode: samplerMode,
        dcw_enabled: input.dcw_enabled === true,
        shift: Number.isFinite(Number(input.shift)) ? Number(input.shift) : 1.0,
        infer_method: input.infer_method === 'sde' ? 'sde' : 'ode',
        thinking,
        use_cot_caption: input.use_cot_caption === true,
        use_cot_metas: useCotMetas,
        vocal_language: typeof input.vocal_language === 'string' ? input.vocal_language.slice(0, 12) : 'en',
        instrumental: input.instrumental === true,
        audio_format: ['flac', 'wav', 'mp3'].includes(input.audio_format) ? input.audio_format : 'flac',
        src_audio_path: safeRelAudio(input.src_audio_path),
        reference_audio_path: safeRelAudio(input.reference_audio_path),
        repainting_start: Number.isFinite(Number(input.repainting_start)) ? Number(input.repainting_start) : null,
        repainting_end: Number.isFinite(Number(input.repainting_end)) ? Number(input.repainting_end) : null,
        repaint_mode: ['conservative', 'balanced', 'aggressive'].includes(input.repaint_mode) ? input.repaint_mode : null,
        repaint_strength: Number.isFinite(Number(input.repaint_strength)) ? Number(input.repaint_strength) : null,
        audio_cover_strength: Number.isFinite(Number(input.audio_cover_strength)) ? Number(input.audio_cover_strength) : null,
        cover_noise_strength: Number.isFinite(Number(input.cover_noise_strength)) ? Number(input.cover_noise_strength) : null,
        seed: Number.isSafeInteger(input.seed) && input.seed >= 0 ? input.seed : null,
        seeds,
        // Default batch_size = 1 (sequential multi-seed loop is ~43% faster/song on GB10 SDPA) unless batch_size > 1 explicitly passed.
        batch_size: explicitBatch ?? 1,
        profile: input.profile === 'music-3x' ? 'music-3x' : 'default',
        owner: typeof input.owner === 'string' && input.owner.trim() ? input.owner.trim().slice(0, 64) : (lease?.owner ?? 'acefarm'),
        keep_warm: input.keep_warm !== false,
        idle_timeout_min: input.idle_timeout_min,
        state: lease?.state === 'media' ? 'generating' : 'switching',
        detail: '',
        completed_takes: 0,
        total_takes: seeds?.length ? seeds.length : (explicitBatch ?? 1),
        files: [],
        created_at: new Date().toISOString(),
      };
      jobs.unshift(job);
      for (const h of freeHosts) activeMusicJobs.set(h, job);
      saveJobs();
      void runMusicGenerationJob(job, freeHosts);
      return json(res, 202, job);
    }
    if (req.method === 'POST' && (url === '/api/ace-step/release_task' || url === '/api/ace-step/query_result')) {
      const payload = JSON.parse((await readBody(req, 128 * 1024)).toString('utf8'));
      if (!lease || lease.state !== 'media') {
        if (url === '/api/ace-step/query_result') return json(res, 409, {error: 'Ring 1 is not currently in Media Mode; acquire lease first via POST /api/studio/session/acquire'});
        const status = await fetchGatewayStatus();
        const guard = canEnterMediaMode(status, WORKER, {dedicatedMedia: DEDICATED_MEDIA});
        if (!guard.ok) return json(res, 409, {error: guard.reason});
        await acquireSession({owner: 'acefarm', reason: 'ace-step direct release_task'}).promise;
      } else {
        lease.last_activity_at = Date.now();
        syncLeaseMarker();
      }
      const route = url.slice('/api/ace-step'.length);
      const out = await aceRequestJson(route, payload);
      return json(res, 200, out);
    }
    if (req.method === 'GET' && url === '/api/ace-step/audio') {
      if (!lease || lease.state !== 'media') return json(res, 409, {error: 'Ring 1 is not in Media Mode'});
      const fullUrl = new URL(req.url ?? '/api/ace-step/audio', 'http://127.0.0.1');
      const audioPath = fullUrl.searchParams.get('path');
      if (!audioPath) return json(res, 400, {error: 'Missing ?path= query parameter'});
      lease.last_activity_at = Date.now();
      syncLeaseMarker();
      const queryPath = `/v1/audio?${new URLSearchParams({path: audioPath}).toString()}`;
      const {stdout} = await exec('ssh', ['-o', 'BatchMode=yes', MUSIC_HOST, `curl -fsS --max-time 180 "http://127.0.0.1:${ACE_PORT}${queryPath}"`], {timeout: 210000, maxBuffer: 192 * 1024 * 1024, encoding: 'buffer'});
      const ct = audioPath.endsWith('.wav') ? 'audio/wav' : audioPath.endsWith('.mp3') ? 'audio/mpeg' : 'audio/flac';
      res.writeHead(200, {'content-type': ct, 'content-length': stdout.length, 'cache-control': 'no-store'});
      return res.end(stdout);
    }
    if (req.method === 'POST' && url === '/api/stitch') {
      const input = JSON.parse((await readBody(req, 65536)).toString('utf8'));
      const movieJob = await stitchClips({
        title: input.title,
        clipSpecs: input.clips,
        normalizeAudio: input.normalize_audio !== false,
      });
      if (lease?.state === 'media') {
        lease.last_activity_at = Date.now();
        syncLeaseMarker();
      }
      return json(res, 201, movieJob);
    }
    return json(res, 404, {error: 'Not found'});
  } catch (error) {
    return json(res, error.status ?? 500, {error: error.message});
  }
});

server.listen(PORT, '127.0.0.1', async () => {
  console.log(`Star Gate Media Studio on http://127.0.0.1:${PORT} (ring=${WORKER}, head=${SPARK}, dedicated=${DEDICATED_MEDIA})`);
  const savedLease = readLeaseMarker(LEASE_FILE);
  const staleJobs = jobs.filter(job => !['done', 'failed'].includes(job.state));
  if (staleJobs.length) {
    for (const staleJob of staleJobs) {
      staleJob.state = 'failed';
      staleJob.error = 'Studio restarted mid-job';
      staleJob.finished_at = new Date().toISOString();
    }
    saveJobs();
  }
  if (savedLease) {
    const recoveredProfile = savedLease.profile === 'music-3x' ? 'music-3x' : 'default';
    const mediaUp = await isProfileReady(recoveredProfile);
    if (mediaUp && savedLease.state === 'media') {
      lease = {
        ...createLease({ringId: WORKER, owner: savedLease.owner ?? 'recovered', reason: savedLease.reason ?? 'recovered lease'}),
        ...savedLease,
        profile: recoveredProfile,
        state: 'media',
        last_activity_at: Date.now(),
      };
      syncLeaseMarker();
      log(`re-attached to warm Media Mode [${recoveredProfile}] lease on ${WORKER} (owner: ${lease.owner})`);
    } else {
      log(`stale lease marker found on startup (mediaUp=${mediaUp}); reclaiming ${WORKER} back to ${STANDBY_TARGET_LABEL}`);
      lease = createLease({ringId: WORKER, owner: savedLease.owner ?? 'recovery', reason: 'startup recovery'});
      lease.state = 'media';
      releaseSession({reason: 'startup_recovery', force: true}).promise.catch(() => {});
    }
  }
});

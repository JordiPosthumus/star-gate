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
const WORKER = process.env.DSG_WORKER ?? 'ds41f-ring2';
const SPARK = process.env.SPARK_HOST ?? 'Spark';
const H3_PORT = Number(process.env.H3_PORT ?? 8188);
const SESSION_SCRIPT = process.env.DSG_MEDIA_SESSION_SCRIPT ?? path.join(ROOT, 'plans', 'ring-media-session.sh');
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
POST   /session/acquire            Lease media ring {owner?, reason?, idle_timeout_min?} (202/200)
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

## 3. Generate Shots (auto-acquires lease and keeps ring warm!)
GET    /config                     Presets, frame grid (17k+5, min 124f), encoder
GET    /jobs                       Recent clips & stitched movies, newest first
GET    /jobs/{id}                  One job: state, detail, files, duration_s, seed, error
POST   /generate                   Start one shot (202); keeps ring warm by default (keep_warm: true)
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
let activeJob = null;
let lease = null; // null = ring is in LLM mode; object = entering | media | reclaiming
let transitionPromise = null;
let detail = '';
let lastReclaim = null;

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

async function isComfyReady() {
  try {
    await ssh(`curl -fsS --max-time 3 http://127.0.0.1:${H3_PORT}/system_stats >/dev/null`, 12000);
    return true;
  } catch {
    return false;
  }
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
  const evalResult = lease?.state === 'media'
    ? evaluateReclaim(lease, {now, mediaBusy: Boolean(activeJob), peerQueued})
    : {reclaim: false, reason: null, idle_remaining_ms: null, max_remaining_ms: null, pressure_remaining_ms: null};
  return {
    ring_id: WORKER,
    mode,
    warm: mode === 'media',
    busy: Boolean(activeJob) || mode === 'entering' || mode === 'reclaiming',
    active_job_id: activeJob?.id ?? null,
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

function acquireSession({owner = 'studio', reason = 'media session', idleTimeoutMin} = {}) {
  const idleTimeoutMs = clampIdleTimeoutMs(idleTimeoutMin);
  if (lease?.state === 'media') {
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

  const nextLease = createLease({
    ringId: WORKER,
    owner,
    reason,
    idleTimeoutMs,
    maxLeaseMs: DEFAULT_MAX_LEASE_MS,
    pressureReclaimMs: DEFAULT_PRESSURE_RECLAIM_MS,
  });
  lease = nextLease;
  syncLeaseMarker();

  transitionPromise = (async () => {
    try {
      log(`checking peer ring health before leasing ${WORKER}`);
      const status = await fetchGatewayStatus();
      const guard = canEnterMediaMode(status, WORKER);
      if (!guard.ok) throw new Error(guard.reason);

      log(`draining ${WORKER} and switching to Media Mode (peer LLM: ${guard.peers.join(', ')})`);
      await exec(SESSION_SCRIPT, ['start'], {
        timeout: 15 * 60 * 1000,
        env: {...process.env, DSG_WORKER: WORKER, SPARK_HOST: SPARK, H3_PORT: String(H3_PORT), DSG_LEASE_MARKER: LEASE_FILE},
      });
      nextLease.state = 'media';
      nextLease.ready_at = Date.now();
      nextLease.last_activity_at = Date.now();
      syncLeaseMarker();
      log(`Media Mode ready on ${WORKER} (owner: ${nextLease.owner})`);
      notifyMac(`${WORKER} is in Media Mode (${nextLease.owner})`);
      return nextLease;
    } catch (error) {
      log(`failed to enter Media Mode: ${error.message}`);
      // Best-effort cleanup if we never reached Media Mode cleanly.
      const comfyUp = await isComfyReady();
      if (!comfyUp) {
        lease = null;
        syncLeaseMarker();
      } else {
        nextLease.state = 'media';
        nextLease.ready_at = Date.now();
        syncLeaseMarker();
      }
      throw error;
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
  if (activeJob && !force) {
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
      log(`reclaiming ${WORKER} back to spark-ds41f (${reason})`);
      await exec(SESSION_SCRIPT, ['stop'], {
        timeout: 20 * 60 * 1000,
        env: {...process.env, DSG_WORKER: WORKER, SPARK_HOST: SPARK, H3_PORT: String(H3_PORT), DSG_LEASE_MARKER: LEASE_FILE},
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
      log(`${WORKER} restored and readmitted to LLM pool (${reason})`);
      notifyMac(`${WORKER} reclaimed back to spark-ds41f (${reason})`);
      return {restored: true, reason};
    } catch (error) {
      lastReclaim = {
        at: new Date().toISOString(),
        reason,
        owner: prevLease.owner,
        jobs_completed: prevLease.jobs_completed,
        ok: false,
        error: error.message,
      };
      log(`RESTORE FAILED on ${WORKER}: ${error.message}`);
      notifyMac(`Restore failed on ${WORKER}: ${error.message}`);
      // Keep lease marker cleared only if restored; leave state visible so operator sees failure.
      lease = null;
      syncLeaseMarker();
      throw error;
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
  const peerQueued = peerLlmQueueDepth(status, WORKER);
  if (peerQueued > 0) {
    if (!Number.isFinite(lease.peer_queued_since)) lease.peer_queued_since = now;
  } else {
    lease.peer_queued_since = null;
  }
  const decision = evaluateReclaim(lease, {now, mediaBusy: Boolean(activeJob), peerQueued});
  if (decision.reclaim) {
    log(`auto-reclaiming ${WORKER}: ${decision.reason}`);
    try {
      await releaseSession({reason: decision.reason}).promise;
    } catch (error) {
      log(`auto-reclaim error: ${error.message}`);
    }
  }
}, 20000);

async function uploadImageToComfy(assetFilename) {
  const safeName = path.basename(assetFilename);
  const localPath = path.join(ASSETS_DIR, safeName);
  if (!fs.existsSync(localPath)) throw new Error(`Unknown asset: ${safeName}`);
  const bytes = fs.readFileSync(localPath);
  const remoteTmp = `/tmp/dsg-upload-${randomUUID()}-${safeName.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
  const raw = await new Promise((resolve, reject) => {
    const cmd = `cat > ${remoteTmp} && curl -fsS --max-time 60 -F "image=@${remoteTmp};filename=${safeName.replace(/[^a-zA-Z0-9._-]/g, '_')}" -F "overwrite=true" http://127.0.0.1:${H3_PORT}/upload/image; rc=$?; rm -f ${remoteTmp}; exit $rc`;
    const child = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', SPARK, cmd]);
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

async function submitComfyWorkflow(payload) {
  const raw = await new Promise((resolve, reject) => {
    const child = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', SPARK, `curl -s --max-time 30 -X POST -H "content-type: application/json" -d @- http://127.0.0.1:${H3_PORT}/prompt`]);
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

async function waitForComfy(promptId, job) {
  const deadline = Date.now() + 45 * 60 * 1000;
  const startedAt = Date.now();
  while (Date.now() < deadline) {
    await sleep(4000);
    if (lease) lease.last_activity_at = Date.now();
    const history = JSON.parse(await ssh(`curl -s --max-time 8 http://127.0.0.1:${H3_PORT}/history/${promptId}`) || '{}');
    const record = history[promptId];
    if (record) {
      if (record.status?.status_str === 'error') {
        const msg = record.status?.messages?.find(m => m[0] === 'execution_error')?.[1]?.exception_message;
        throw new Error(msg ? `ComfyUI error: ${msg}` : 'ComfyUI reported an error for this job');
      }
      return record;
    }
    const queue = JSON.parse(await ssh(`curl -s --max-time 8 http://127.0.0.1:${H3_PORT}/queue`) || '{}');
    const running = (queue.queue_running ?? []).some(row => row[1] === promptId);
    const elapsedS = Math.round((Date.now() - startedAt) / 1000);
    log(running ? `generating on ${SPARK} (${elapsedS}s)` : `waiting in ComfyUI queue (${elapsedS}s)`);
    job.state = running ? 'generating' : 'queued';
  }
  throw new Error('Generation timed out after 45 minutes');
}

async function downloadComfyItem(item, destination) {
  const params = new URLSearchParams({
    filename: item.filename,
    subfolder: item.subfolder ?? '',
    type: item.type ?? 'output',
  });
  const remote = `curl -fsS --max-time 120 "http://127.0.0.1:${H3_PORT}/view?${params.toString()}"`;
  const {stdout} = await exec('ssh', ['-o', 'BatchMode=yes', SPARK, remote], {timeout: 180000, maxBuffer: 128 * 1024 * 1024, encoding: 'buffer'});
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

async function runGenerationJob(job) {
  const startedAt = Date.now();
  try {
    if (!lease || lease.state !== 'media') {
      job.state = 'switching';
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
    saveJobs();
    let uploadedFirst = null;
    let uploadedLast = null;
    const uploadedRefs = [];
    if (job.first_frame) {
      log(`uploading first_frame ${job.first_frame} to ComfyUI`);
      uploadedFirst = await uploadImageToComfy(job.first_frame);
    }
    if (job.last_frame) {
      log(`uploading last_frame ${job.last_frame} to ComfyUI`);
      uploadedLast = await uploadImageToComfy(job.last_frame);
    }
    for (const ref of job.ref_images ?? []) {
      log(`uploading reference image ${ref} to ComfyUI`);
      uploadedRefs.push(await uploadImageToComfy(ref));
    }

    job.state = 'generating';
    log(`submitting H3 (${job.mode}) ${job.width}×${job.height} · ${job.frames}f · ${job.steps} steps`);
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

    const promptId = await submitComfyWorkflow({prompt: workflow, client_id: `studio-${job.id}`});
    job.prompt_id = promptId;
    saveJobs();

    const record = await waitForComfy(promptId, job);
    const items = [];
    for (const output of Object.values(record.outputs ?? {})) {
      for (const entries of Object.values(output)) {
        for (const item of Array.isArray(entries) ? entries : []) {
          if (item?.filename) items.push(item);
        }
      }
    }

    job.state = 'saving';
    log('downloading rendered clip and audio');
    saveJobs();
    for (const item of items) {
      const localName = `${job.id.slice(0, 8)}-${path.basename(item.filename)}`;
      const destination = path.join(OUT, localName);
      await downloadComfyItem(item, destination);
      job.files.push({name: localName, path: destination, bytes: fs.statSync(destination).size});
    }
    const mp4 = job.files.find(file => file.name.endsWith('.mp4'));
    if (!mp4) throw new Error('No video file was produced by ComfyUI');
    const probed = await probeMedia(mp4.path);
    job.duration_s = probed?.duration_s ?? null;
    job.render_s = Math.round((Date.now() - startedAt) / 1000);
    job.state = 'done';
    job.finished_at = new Date().toISOString();
    if (lease) {
      lease.jobs_completed += 1;
      lease.last_activity_at = Date.now();
      syncLeaseMarker();
    }
    log(`clip ready (${job.render_s}s, ${job.duration_s ? job.duration_s.toFixed(1) + 's video' : 'ok'})`);
  } catch (error) {
    job.error = error.message;
    job.state = 'failed';
    job.finished_at = new Date().toISOString();
    log(`job failed: ${error.message}`);
  } finally {
    activeJob = null;
    saveJobs();
    if (job.keep_warm === false && lease?.state === 'media') {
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
        presets: PRESETS,
        default_preset: 'draft',
        encoder: ENCODER,
        default_idle_timeout_min: Math.round(DEFAULT_IDLE_TIMEOUT_MS / 60000),
        modes: ['t2v', 'i2v', 'fl2v', 'ref2v'],
      });
    }
    if (req.method === 'GET' && url === '/api/session') {
      const status = await fetchGatewayStatus();
      const peerQueued = peerLlmQueueDepth(status, WORKER);
      return json(res, 200, {
        ...sessionSnapshot(Date.now(), peerQueued),
        peer_llm_queued: peerQueued,
        can_enter: lease ? {ok: true} : canEnterMediaMode(status, WORKER),
      });
    }
    if (req.method === 'POST' && url === '/api/session/acquire') {
      const raw = await readBody(req, 16384);
      const input = raw.length ? JSON.parse(raw.toString('utf8')) : {};
      if (!lease) {
        const status = await fetchGatewayStatus();
        const guard = canEnterMediaMode(status, WORKER);
        if (!guard.ok) return json(res, 409, {error: guard.reason});
      }
      const {alreadyReady, promise} = acquireSession({
        owner: input.owner ?? 'hermes',
        reason: input.reason ?? 'media session',
        idleTimeoutMin: input.idle_timeout_min,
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
      return json(res, 200, {jobs: jobs.slice(0, 36), active: activeJob?.id ?? null, session: sessionSnapshot()});
    }
    if (req.method === 'GET' && url.startsWith('/api/jobs/')) {
      const id = url.slice('/api/jobs/'.length);
      const job = jobs.find(row => row.id === id);
      return job ? json(res, 200, {...job, detail: activeJob?.id === job.id ? detail : '', session: sessionSnapshot()}) : json(res, 404, {error: 'Unknown job'});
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
      if (activeJob?.id === id) return json(res, 409, {error: 'This job is still running'});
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
      if (activeJob) return json(res, 409, {error: 'A generation job is already running'});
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
        const guard = canEnterMediaMode(status, WORKER);
        if (!guard.ok) return json(res, 409, {error: guard.reason});
      }
      const job = {
        id: randomUUID(),
        kind: 'clip',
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
        files: [],
        created_at: new Date().toISOString(),
      };
      jobs.unshift(job);
      activeJob = job;
      saveJobs();
      void runGenerationJob(job);
      return json(res, 202, job);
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
  console.log(`Star Gate Media Studio on http://127.0.0.1:${PORT} (ring=${WORKER}, head=${SPARK})`);
  const savedLease = readLeaseMarker(LEASE_FILE);
  const staleJob = jobs.find(job => !['done', 'failed'].includes(job.state));
  if (staleJob) {
    staleJob.state = 'failed';
    staleJob.error = 'Studio restarted mid-job';
    staleJob.finished_at = new Date().toISOString();
    saveJobs();
  }
  if (savedLease) {
    const comfyUp = await isComfyReady();
    if (comfyUp && savedLease.state === 'media') {
      lease = {
        ...createLease({ringId: WORKER, owner: savedLease.owner ?? 'recovered', reason: savedLease.reason ?? 'recovered lease'}),
        ...savedLease,
        state: 'media',
        last_activity_at: Date.now(),
      };
      syncLeaseMarker();
      log(`re-attached to warm Media Mode lease on ${WORKER} (owner: ${lease.owner})`);
    } else {
      log(`stale lease marker found on startup (comfyUp=${comfyUp}); reclaiming ${WORKER} back to spark-ds41f`);
      lease = createLease({ringId: WORKER, owner: savedLease.owner ?? 'recovery', reason: 'startup recovery'});
      lease.state = 'media';
      releaseSession({reason: 'startup_recovery', force: true}).promise.catch(() => {});
    }
  }
});

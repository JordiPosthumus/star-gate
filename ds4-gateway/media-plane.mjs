// Media plane: the engine-facing half of "media mode".
//
// It owns two things Star Gate otherwise has no way to express:
//   1. a ring's *mode* — chat (the recipe) or media (an engine), switched on
//      purpose and always reversible;
//   2. the tools that only make sense while a ring is in media mode, starting
//      with `shot`: one generation with any mix of reference images and audio.
//
// The switch itself stays in plans/ring-media-session.sh so there is one tested
// implementation; this module never re-implements drain/stop/start/restore.
import http from 'node:http';
import {execFile, spawn} from 'node:child_process';
import {promisify} from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const exec = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.MEDIA_PORT ?? 30021);
const SPARK = process.env.SPARK_HOST ?? 'Spark';
const SESSION = path.join(ROOT, 'plans', 'ring-media-session.sh');
const TEMPLATE = path.join(ROOT, 'examples', 'media', 'h3-reference-files.json');
const TEMPLATE_KEYS = path.join(ROOT, 'examples', 'media', 'h3-text-to-video.json');
const TAKES = path.join(ROOT, 'runtime', 'media', 'takes');
const SPARK_INPUT = process.env.SPARK_INPUT ?? 'comfyui-aeon-spark/minimax-h3-data/input';
const ENCODER = 'qwen3vl_32b_minimax_h3_int8_convrot.safetensors';
const REF_MODEL = 'minimax_h3_ref2va_pruned_int8_convrot.safetensors';
const FL2V_MODEL = 'minimax_h3_fl2va_pruned_int8_convrot.safetensors';

fs.mkdirSync(TAKES, {recursive: true});

let mode = 'chat';           // chat | video
let switchedAt = null;
let busy = null;             // {id, started_at, prompt}
const takes = [];

const ssh = async (command, timeout = 120000) =>
  (await exec('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', SPARK, command], {timeout, maxBuffer: 8 * 1024 * 1024})).stdout;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// H3 snaps length to the 17k+5 grid; 124 is the first trained length.
const snapLength = frames => {
  const wanted = Math.max(124, Math.min(362, Number(frames) || 124));
  return Math.round((wanted - 5) / 17) * 17 + 5;
};

async function engineUp() {
  try {
    await ssh('curl -s --max-time 3 http://127.0.0.1:8188/system_stats', 15000);
    return true;
  } catch {
    return false;
  }
}

async function setMode(next) {
  // Trust the engine, not an in-process flag: the plane may have been restarted
  // while the ring stayed in media mode.
  const running = await engineUp();
  if (next === 'video' && running) { mode = 'video'; return {mode, changed: false}; }
  if (next === 'chat' && !running) { mode = 'chat'; return {mode, changed: false}; }
  if (next === mode && next === 'chat') return {mode, changed: false};
  if (next === 'video') {
    await exec(SESSION, ['start'], {timeout: 15 * 60 * 1000});
    mode = 'video';
  } else if (next === 'chat') {
    await exec(SESSION, ['stop'], {timeout: 20 * 60 * 1000});
    mode = 'chat';
  } else {
    throw new Error(`unknown mode: ${next}`);
  }
  switchedAt = new Date().toISOString();
  return {mode, changed: true, switched_at: switchedAt};
}

async function putReference(localPath, index, kind) {
  const extension = path.extname(localPath) || (kind === 'image' ? '.png' : '.wav');
  const name = `mediaplane_${index}_${randomUUID().slice(0, 8)}${extension}`;
  await exec('scp', ['-q', localPath, `${SPARK}:${SPARK_INPUT}/${name}`], {timeout: 180000});
  return name;
}

async function submit(workflow) {
  // execFile has no stdin, so the payload goes through a spawned process.
  const raw = await new Promise((resolve, reject) => {
    const child = spawn('ssh', ['-o', 'BatchMode=yes', SPARK, 'curl -s --max-time 60 -X POST -H "content-type: application/json" -d @- http://127.0.0.1:8188/prompt']);
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(out) : reject(new Error(err || `ssh exited ${code}`)));
    child.stdin.end(JSON.stringify({prompt: workflow, client_id: 'dsg-media-plane'}));
  });
  const value = JSON.parse(raw || '{}');
  if (!value.prompt_id) throw new Error(value.error?.message ?? value.error ?? 'the engine rejected the workflow');
  return value.prompt_id;
}

async function waitFor(promptId) {
  const deadline = Date.now() + 60 * 60 * 1000;
  while (Date.now() < deadline) {
    await sleep(4000);
    const history = JSON.parse(await ssh(`curl -s --max-time 5 http://127.0.0.1:8188/history/${promptId}`) || '{}');
    const record = history[promptId];
    if (!record) continue;
    if (record.status?.status_str === 'error') throw new Error('the engine reported an error');
    return record;
  }
  throw new Error('generation timed out after 60 minutes');
}

async function download(name, subfolder, destination) {
  const remote = `curl -s --max-time 180 "http://127.0.0.1:8188/view?filename=${name}&subfolder=${encodeURIComponent(subfolder ?? '')}&type=output"`;
  const {stdout} = await exec('ssh', ['-o', 'BatchMode=yes', SPARK, remote], {timeout: 240000, maxBuffer: 128 * 1024 * 1024, encoding: 'buffer'});
  if (!stdout.length) throw new Error(`empty download for ${name}`);
  fs.writeFileSync(destination, stdout);
  return fs.statSync(destination).size;
}

async function shot(input) {
  if (mode !== 'video') throw Object.assign(new Error('the ring is not in video mode; POST /media/mode first'), {status: 409});
  const prompt = String(input.prompt ?? '').trim();
  if (!prompt) throw Object.assign(new Error('prompt is required'), {status: 400});
  const images = Array.isArray(input.images) ? input.images.slice(0, 9) : [];
  const audios = Array.isArray(input.audio) ? input.audio.slice(0, 3) : [];
  for (const file of [...images, ...audios]) {
    if (!fs.existsSync(file)) throw Object.assign(new Error(`reference not found: ${file}`), {status: 400});
  }

  const width = Number(input.width) || 960;
  const height = Number(input.height) || 544;
  const length = snapLength(input.frames);
  const steps = Math.min(30, Math.max(4, Number(input.steps) || 20));
  const seed = Number.isSafeInteger(input.seed) ? input.seed : Math.floor(Math.random() * 1e9);
  const id = randomUUID();
  const directory = path.join(TAKES, id);
  fs.mkdirSync(directory, {recursive: true});

  // Drawing a shot is easier to control from a known first frame than from
  // words alone: the model then animates rather than inventing the staging.
  const firstFrame = typeof input.first_frame === 'string' ? input.first_frame : null;
  const lastFrame = typeof input.last_frame === 'string' ? input.last_frame : null;
  if ((firstFrame || lastFrame) && images.length) {
    throw Object.assign(new Error('use either reference images or first/last frames in one shot, not both'), {status: 400});
  }
  for (const file of [firstFrame, lastFrame].filter(Boolean)) {
    if (!fs.existsSync(file)) throw Object.assign(new Error(`frame not found: ${file}`), {status: 400});
  }

  const template = (firstFrame || lastFrame) ? TEMPLATE_KEYS : TEMPLATE;
  const workflow = JSON.parse(fs.readFileSync(template, 'utf8')).prompt;
  workflow['1'].inputs.unet_name = (firstFrame || lastFrame) ? FL2V_MODEL : REF_MODEL;
  workflow['2'].inputs.clip_name = ENCODER;
  delete workflow['15'];
  delete workflow['5'];
  delete workflow['7'].inputs['ref_images.ref_image_0'];
  delete workflow['7'].inputs['ref_audios.ref_audio_0'];

  let nextNode = 20;
  const notes = [];
  if (firstFrame) {
    const name = await putReference(firstFrame, 0, 'image');
    const nodeId = String(nextNode++);
    workflow[nodeId] = {class_type: 'LoadImage', inputs: {image: name}};
    workflow['7'].inputs.first_frame = [nodeId, 0];
    notes.push(`The first frame is ${path.basename(firstFrame)}`);
  }
  if (lastFrame) {
    const name = await putReference(lastFrame, 1, 'image');
    const nodeId = String(nextNode++);
    workflow[nodeId] = {class_type: 'LoadImage', inputs: {image: name}};
    workflow['7'].inputs.last_frame = [nodeId, 0];
    notes.push(`The last frame is ${path.basename(lastFrame)}`);
  }
  for (const [index, file] of images.entries()) {
    const name = await putReference(file, index, 'image');
    const nodeId = String(nextNode++);
    workflow[nodeId] = {class_type: 'LoadImage', inputs: {image: name}};
    workflow['7'].inputs[`ref_images.ref_image_${index}`] = [nodeId, 0];
    notes.push(`<Picture ${index + 1}> is ${path.basename(file)}`);
  }
  for (const [index, file] of audios.entries()) {
    const name = await putReference(file, index, 'audio');
    const nodeId = String(nextNode++);
    workflow[nodeId] = {class_type: 'LoadAudio', inputs: {audio: name}};
    workflow['7'].inputs[`ref_audios.ref_audio_${index}`] = [nodeId, 0];
    notes.push(`<Audio ${index + 1}> is ${path.basename(file)}`);
  }

  workflow['7'].inputs = {
    ...workflow['7'].inputs,
    prompt: notes.length ? `${notes.join('. ')}. ${prompt}` : prompt,
    width, height, length,
  };
  if (template === TEMPLATE) workflow['7'].inputs.ref_image_size = input.ref_image_size === 'max' ? 'max' : 'match';
  workflow['9'].inputs = {...workflow['9'].inputs, seed, steps, sampler_name: input.sampler ?? 'euler', scheduler: 'simple', cfg: 1, denoise: 1};
  // Keep every take in its own subfolder so the download never has to guess.
  if (workflow['13']) workflow['13'].inputs.filename_prefix = `mediaplane/${id}/video`;
  if (workflow['14']) workflow['14'].inputs.filename_prefix = `mediaplane/${id}/audio`;

  const promptId = await submit(workflow);
  const record = await waitFor(promptId);

  const files = [];
  for (const output of Object.values(record.outputs ?? {})) {
    for (const entries of Object.values(output)) {
      for (const item of Array.isArray(entries) ? entries : []) {
        if (!item?.filename) continue;
        const destination = path.join(directory, path.basename(item.filename));
        const bytes = await download(item.filename, item.subfolder, destination);
        files.push({name: path.basename(item.filename), path: destination, bytes});
      }
    }
  }
  const take = {
    id, prompt, images, audios, width, height, length, steps, seed,
    prompt_id: promptId, files, created_at: new Date().toISOString(),
  };
  takes.unshift(take);
  return take;
}

// The document an agent reads first. It is deliberately plain: what exists,
// what it costs, what the arguments are, and a worked example that can be
// pasted. Everything it claims is served by this process.
const GUIDE = () => `# Star Gate media API

You are talking to the media plane. It owns one ring (Ring 2) and switches it
between chat and media on demand. Chat keeps running on Ring 1 throughout.

## State
mode: ${mode}${switchedAt ? ` (since ${switchedAt})` : ''}${busy ? `\nbusy: shot ${busy.id} since ${busy.started_at}` : ''}

## Calls

POST /media/mode        {"mode":"video"} | {"mode":"chat"}
    video = drain Ring 2, stop the recipe, start the H3 engine (~4 min).
    chat  = stop the engine, restart the recipe, readmit the ring (~3 min).
    Idempotent. Returns {mode, changed, switched_at}.

POST /media/shot        {"prompt": string, ...}
    One generation. Requires mode=video. Blocks until the clip is on disk.
    prompt      required. Address references as <Picture 1>, <Video 1>, <Audio 1>.
    first_frame optional path. The shot starts from this image.
    last_frame  optional path. The shot must end on this image.
    images      optional array of local file paths, up to 9 (not with frames).
                location plates, style frames.
    audio       optional array of local file paths, up to 3. Voice timbre,
                music bed, a sound to match.
    width       default 960.    height  default 544.    Use multiples of 32.
    frames      default 124. Snapped to the 17k+5 grid, clamped to 124..362
                (5-15 s at 24 fps).
    steps       default 20, range 4..30. 20-25 for finished shots; below 8 the
                motion goes weightless and the audio degrades.
    seed        optional integer; omit for random.
    ref_image_size  "match" (default, fast) or "max" (identity, several times
                slower).
    Returns {id, files:[{name,path,bytes}], seed, length, ...}.

GET  /media/status      mode, busy job, recent takes.
GET  /media/takes       every take this process has made.
GET  /media/guide       this document.

## Worked example

curl -s -X POST http://127.0.0.1:${PORT}/media/mode -d '{"mode":"video"}'
curl -s -X POST http://127.0.0.1:${PORT}/media/shot -H 'content-type: application/json' -d '{
  "prompt": "<Picture 1> is the woman. She turns from the window and smiles. Audio: rain on glass, no music.",
  "images": ["/absolute/path/to/character.png"],
  "width": 960, "height": 544, "frames": 124, "steps": 20
}'
curl -s -X POST http://127.0.0.1:${PORT}/media/mode -d '{"mode":"chat"}'

## Costs, measured on this box
608x352 4 s: ~2 min. 960x544 4 s: ~4 min. 1344x768 4 s: ~9 min. Sampling
scales with frames. The first shot after entering video mode pays ~2 min of
model load; keep the ring in video mode while you work.

## Rules
- One shot at a time. A second POST returns 409.
- Always return the ring to chat when you are done; leaving it in video mode
  keeps Ring 2 off chat duty.
- The engine cannot do dialogue lipsync. Generate speech separately and keep
  mouths off-axis, or plan a lipsync pass.
`;

const reply = (res, status, value) => {
  res.writeHead(status, {'content-type': 'application/json', 'cache-control': 'no-store'});
  res.end(JSON.stringify(value));
};

const server = http.createServer(async (req, res) => {
  const url = req.url?.split('?')[0] ?? '/';
  try {
    if (req.method === 'GET' && (url === '/media' || url === '/media/guide')) {
      res.writeHead(200, {'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store'});
      return res.end(GUIDE());
    }
    if (req.method === 'GET' && url === '/media/status') {
      return reply(res, 200, {mode, switched_at: switchedAt, busy, takes: takes.slice(0, 20)});
    }
    if (req.method === 'GET' && url === '/media/takes') {
      return reply(res, 200, {takes});
    }
    if (req.method === 'POST' && url === '/media/mode') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const {mode: next} = JSON.parse(body || '{}');
      if (busy) return reply(res, 409, {error: 'a shot is running'});
      return reply(res, 200, await setMode(next));
    }
    if (req.method === 'POST' && url === '/media/shot') {
      if (busy) return reply(res, 409, {error: `shot ${busy.id} is still running`});
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 64 * 1024) return reply(res, 413, {error: 'request too large'});
      }
      busy = {id: 'pending', started_at: new Date().toISOString()};
      try {
        const take = await shot(JSON.parse(body || '{}'));
        return reply(res, 200, take);
      } finally {
        busy = null;
      }
    }
    return reply(res, 404, {error: 'not found'});
  } catch (error) {
    const body = {error: error.message};
    if (error.status === 409 && String(error.message).includes('video mode')) body.next = 'POST /media/mode {"mode":"video"}';
    if (error.status === 409) body.next = 'wait for the running shot, or GET /media/status';
    return reply(res, error.status ?? 500, body);
  }
});

server.listen(PORT, '127.0.0.1', () => console.log(`media plane on http://127.0.0.1:${PORT}`));

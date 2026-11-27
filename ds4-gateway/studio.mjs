// H3 studio: a small local web page for generating clips on Ring 2.
//
// It owns one job at a time. A job drains Ring 2, stops the spark-ds41f recipe,
// starts the H3 engine, submits one workflow, downloads the result, and always
// restores the recipe before it reports done. The switch itself stays in
// plans/ring-media-session.sh so there is one tested implementation, not two.
import http from 'node:http';
import {execFile, spawn} from 'node:child_process';
import {promisify} from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const exec = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.STUDIO_PORT ?? 30020);
const SPARK = process.env.SPARK_HOST ?? 'Spark';
const SESSION = path.join(ROOT, 'plans', 'ring-media-session.sh');
const WORKFLOW = path.join(ROOT, 'examples', 'media', 'h3-text-to-video.json');
const STATE = path.join(ROOT, 'runtime', 'studio-jobs.json');
const OUT = path.join(ROOT, 'runtime', 'studio-clips');
const ENCODER = 'qwen3vl_32b_minimax_h3_int8_convrot.safetensors';

const API_DOC = `# Video API — MiniMax H3 on Ring 2

Base URL (through the dashboard)   http://127.0.0.1:30010/api/studio
Base URL (studio directly)         http://127.0.0.1:30020   (no /studio prefix)

GET    /config          presets, encoder name, default preset
GET    /jobs            recent jobs, newest first (up to 50)
GET    /jobs/{id}       one job: state, error, files, restored
POST   /generate        start one job; 409 if one is already running
DELETE /jobs/{id}       delete a finished job and its files; 409 while running
GET    /clips/{name}    the mp4 or flac; supports HTTP Range (206)

POST /generate body (only prompt is required):
{
  "prompt": "a paper boat on a calm pond at sunrise, gentle ripples",
  "preset": "draft",        // draft | standard | high
  "steps": 12,              // 4..30
  "frames": 96              // 24..241, 24 fps, so 96 = 4 s
}

Presets:  draft 608x352 · standard 960x544 · high 1344x768

Job states: switching -> generating -> restoring -> done | failed
"done" is reported only after the spark-ds41f recipe is running and readmitted
to the gateway, so a finished job never leaves the ring in media mode.

Start a job:
curl -s -X POST http://127.0.0.1:30010/api/studio/generate \
  -H 'content-type: application/json' \
  -d '{"prompt":"a paper boat on a calm pond at sunrise","preset":"draft","steps":12}'

Poll it:
curl -s http://127.0.0.1:30010/api/studio/jobs/<id>

Download the result (filename comes from the job's files[]):
curl -sO http://127.0.0.1:30010/api/studio/clips/<filename>

The engine itself is ComfyUI on the Spark at 127.0.0.1:8188 (workflow API:
POST /prompt, GET /history/<id>, GET /view). It is only reachable while a job
holds the ring, and it is not exposed on the LAN.
`;
const PRESETS = {
  draft: {label: 'Draft · 608×352 · 4 s', width: 608, height: 352, frames: 96, steps: 12},
  standard: {label: 'Standard · 960×544 · 4 s', width: 960, height: 544, frames: 96, steps: 12},
  high: {label: 'High · 1344×768 · 4 s', width: 1344, height: 768, frames: 96, steps: 12},
};

fs.mkdirSync(OUT, {recursive: true});
const jobs = load();
let active = null;
let phase = 'idle';
let detail = '';

function load() {
  try {
    const value = JSON.parse(fs.readFileSync(STATE, 'utf8'));
    return Array.isArray(value.jobs) ? value.jobs : [];
  } catch {
    return [];
  }
}

function save() {
  const temporary = `${STATE}.${randomUUID()}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify({schema: 1, jobs: jobs.slice(0, 50)}, null, 2) + '\n', {mode: 0o600});
  fs.renameSync(temporary, STATE);
}

const ssh = async (command, timeout = 120000) => (await exec('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', SPARK, command], {timeout, maxBuffer: 4 * 1024 * 1024})).stdout;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const log = message => { detail = message; };

async function submit(payload) {
  const raw = await new Promise((resolve, reject) => {
    const child = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', SPARK, 'curl -s --max-time 30 -X POST -H "content-type: application/json" -d @- http://127.0.0.1:8188/prompt']);
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(out) : reject(new Error(err || `ssh exited ${code}`)));
    child.stdin.end(JSON.stringify(payload));
  });
  const value = JSON.parse(raw);
  if (!value.prompt_id) throw new Error(value.error ?? 'ComfyUI rejected the workflow');
  if (value.node_errors && Object.keys(value.node_errors).length) throw new Error('Workflow node error');
  return value.prompt_id;
}

async function waitFor(promptId, job) {
  const deadline = Date.now() + 45 * 60 * 1000;
  while (Date.now() < deadline) {
    await sleep(4000);
    const history = JSON.parse(await ssh(`curl -s --max-time 5 http://127.0.0.1:8188/history/${promptId}`) || '{}');
    const record = history[promptId];
    if (record) {
      if (record.status?.status_str === 'error') throw new Error('ComfyUI reported an error for this job');
      return record;
    }
    const queue = JSON.parse(await ssh('curl -s --max-time 5 http://127.0.0.1:8188/queue') || '{}');
    const running = (queue.queue_running ?? []).some(row => row[1] === promptId);
    log(running ? 'generating on Spark' : 'waiting for the engine');
    job.state = running ? 'generating' : 'queued';
  }
  throw new Error('Generation timed out after 45 minutes');
}

async function download(name, destination) {
  const remote = `curl -s --max-time 120 "http://127.0.0.1:8188/view?filename=${name}&subfolder=stargate_examples&type=output"`;
  const {stdout} = await exec('ssh', ['-o', 'BatchMode=yes', SPARK, remote], {timeout: 180000, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer'});
  if (!stdout.length) throw new Error(`empty download for ${name}`);
  fs.writeFileSync(destination, stdout);
  return stdout.length;
}

async function run(job) {
  try {
    phase = 'starting';
    job.state = 'switching';
    log('draining Ring 2 and stopping the recipe');
    save();
    await exec(SESSION, ['start'], {timeout: 15 * 60 * 1000});

    phase = 'generating';
    job.state = 'generating';
    log('engine ready, submitting the workflow');
    save();
    const workflow = JSON.parse(fs.readFileSync(WORKFLOW, 'utf8')).prompt;
    workflow['2'].inputs.clip_name = ENCODER;
    workflow['5'].inputs = {...workflow['5'].inputs, width: job.width, height: job.height, length: job.frames};
    workflow['7'].inputs = {...workflow['7'].inputs, width: job.width, height: job.height, length: job.frames, prompt: job.prompt};
    workflow['9'].inputs.steps = job.steps;
    const promptId = await submit({prompt: workflow, client_id: `studio-${job.id}`});
    job.prompt_id = promptId;
    save();
    const record = await waitFor(promptId, job);
    const files = [];
    for (const output of Object.values(record.outputs ?? {})) {
      for (const entries of Object.values(output)) {
        for (const item of Array.isArray(entries) ? entries : []) {
          if (item?.filename) files.push(item.filename);
        }
      }
    }
    phase = 'saving';
    log('downloading the clip');
    for (const name of files) {
      const destination = path.join(OUT, `${job.id}-${path.basename(name)}`);
      await download(name, destination);
      job.files.push({name: path.basename(name), path: destination, bytes: fs.statSync(destination).size});
    }
    if (!job.files.some(file => file.name.endsWith('.mp4'))) throw new Error('No video file was produced');
  } catch (error) {
    job.error = error.message;
  } finally {
    phase = 'restoring';
    job.state = 'restoring';
    log('restoring the spark-ds41f recipe');
    save();
    try {
      await exec(SESSION, ['stop'], {timeout: 20 * 60 * 1000});
      job.restored = true;
    } catch (error) {
      job.error = `${job.error ? job.error + ' · ' : ''}RESTORE FAILED: ${error.message}`;
      job.restored = false;
    }
    job.state = job.restored && !job.error ? 'done' : 'failed';
    job.finished_at = new Date().toISOString();
    phase = 'idle';
    detail = '';
    active = null;
    save();
    return;
  }
}

const page = String.raw`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Star Gate · Video</title>
<style>
:root{--bg:#11161c;--panel:#1a2129;--line:#2b3540;--text:#e6ebf0;--muted:#8d99a6;--accent:#9fc46b;--warn:#d9a94a}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}
main{max-width:960px;margin:0 auto;padding:32px 20px 64px}h1{font-size:20px;margin:0 0 4px}
.sub{color:var(--muted);margin:0 0 24px}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:18px;margin-bottom:18px}
label{display:block;color:var(--muted);font-size:12px;letter-spacing:.06em;text-transform:uppercase;margin-bottom:6px}
textarea,select,input{width:100%;background:#0e1319;color:var(--text);border:1px solid var(--line);border-radius:6px;padding:10px;font:inherit}
textarea{min-height:90px;resize:vertical}
.row{display:grid;grid-template-columns:2fr 1fr 1fr;gap:12px;margin-top:12px}
button{background:var(--accent);color:#10150b;border:0;border-radius:6px;padding:12px 18px;font:600 14px ui-monospace,monospace;cursor:pointer}
button:disabled{opacity:.45;cursor:default}
.status{margin-top:14px;color:var(--muted);min-height:22px}
.banner{display:none;background:#2a2415;border:1px solid #5b4a1f;color:var(--warn);padding:10px 12px;border-radius:8px;margin-bottom:18px}
.banner.on{display:block}
video{width:100%;border-radius:8px;margin-top:12px;background:#000}
.gallery{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:14px}
.clip{border:1px solid var(--line);border-radius:8px;padding:10px;font-size:12px}
.clip video{width:100%;margin:0 0 8px}.clip .meta{color:var(--muted);word-break:break-word}
a{color:var(--accent)}
</style></head><body><main>
<h1>Star Gate · Video</h1>
<p class="sub">MiniMax H3 on Ring 2. Generating switches the ring to media and puts the recipe back when it finishes.</p>
<div id="banner" class="banner">Ring 2 is in media. Chat capacity is on Ring 1 until this finishes or you restore.</div>
<div class="panel">
  <label for="prompt">Prompt</label>
  <textarea id="prompt" maxlength="1500" placeholder="A paper boat floating on a calm pond at sunrise, gentle ripples, natural birdsong"></textarea>
  <div class="row">
    <div><label for="preset">Preset</label><select id="preset"></select></div>
    <div><label for="steps">Steps</label><input id="steps" type="number" min="4" max="30" value="12"></div>
    <div><label>&nbsp;</label><button id="go">Generate</button></div>
  </div>
  <p id="status" class="status"></p>
</div>
<div class="panel"><label>Latest</label><div id="latest"><p class="sub" style="margin:0">Nothing yet.</p></div></div>
<div class="panel"><label>History</label><div id="gallery" class="gallery"></div></div>
</main>
<script>
const $=id=>document.getElementById(id);
let presets={},job=null,timer=null;
fetch('/api/config').then(r=>r.json()).then(c=>{
  presets=c.presets;
  $('preset').innerHTML=Object.entries(presets).map(([k,v])=>'<option value="'+k+'">'+v.label+'</option>').join('');
  $('preset').value=c.default_preset||'draft';
  $('steps').value=presets[$('preset').value].steps;
});
$('preset').addEventListener('change',()=>{ $('steps').value=presets[$('preset').value].steps; });
$('go').addEventListener('click',async()=>{
  const prompt=$('prompt').value.trim(); if(!prompt)return;
  $('go').disabled=true; $('status').textContent='Starting…';
  const p=$('preset').value;
  const body={prompt,preset:p,steps:Number($('steps').value)};
  const response=await fetch('/api/generate',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  const value=await response.json();
  if(!response.ok){ $('status').textContent=value.error||'Could not start'; $('go').disabled=false; return; }
  job=value; poll();
});
async function poll(){
  clearTimeout(timer);
  if(!job)return;
  const r=await fetch('/api/jobs/'+job.id), v=await r.json();
  job=v;
  $('banner').className='banner'+(['switching','queued','generating','restoring'].includes(v.state)?' on':'');
  $('status').textContent=v.state+(v.detail?' · '+v.detail:'')+(v.error?' · '+v.error:'');
  if(v.state==='done'||v.state==='failed'){ $('go').disabled=false; render(); return; }
  timer=setTimeout(poll,3000);
}
function render(){
  const latest=(job&&job.files||[]).find(f=>f.name.endsWith('.mp4'));
  $('latest').innerHTML=latest?'<video controls src="/clips/'+latest.name+'"></video><p class="sub"><a href="/clips/'+latest.name+'" download>Download '+latest.name+'</a></p>':'<p class="sub" style="margin:0">Nothing yet.</p>';
}
async function gallery(){
  const r=await fetch('/api/jobs'),v=await r.json();
  const clips=v.jobs.filter(j=>j.state==='done');
  $('gallery').innerHTML=clips.map(j=>{
    const f=(j.files||[]).find(x=>x.name.endsWith('.mp4'));
    return f?'<div class="clip"><video controls preload="none" src="/clips/'+f.name+'"></video><div class="meta">'+j.prompt+'<br>'+j.width+'×'+j.height+' · '+j.steps+' steps · '+new Date(j.finished_at).toLocaleString()+'<br><a href="/clips/'+f.name+'" download>Download</a></div></div>':'';
  }).join('')||'<p class="sub">No finished clips yet.</p>';
}
gallery();
</script>
</body></html>`;

const json = (res, code, value) => {
  const body = JSON.stringify(value);
  res.writeHead(code, {'content-type': 'application/json', 'cache-control': 'no-store'});
  res.end(body);
};

const server = http.createServer(async (req, res) => {
  const url = req.url?.split('?')[0] ?? '/';
  res.on('finish', () => console.log(`${new Date().toISOString()} ${req.method} ${url} ${res.statusCode} ${req.headers.range ?? ''}`));
  if (req.method === 'GET' && url === '/') {
    res.writeHead(200, {'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store'});
    return res.end(page);
  }
  if (req.method === 'GET' && url === '/api/help') {
    res.writeHead(200, {'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store'});
    return res.end(API_DOC);
  }
  if (req.method === 'GET' && url === '/api/config') {
    return json(res, 200, {presets: PRESETS, default_preset: 'draft', encoder: ENCODER});
  }
  if (req.method === 'GET' && url === '/api/jobs') {
    return json(res, 200, {jobs: jobs.slice(0, 24), active: active?.id ?? null, phase, detail});
  }
  if (req.method === 'GET' && url.startsWith('/api/jobs/')) {
    const job = jobs.find(row => row.id === url.slice('/api/jobs/'.length));
    return job ? json(res, 200, {...job, detail: active?.id === job.id ? detail : ''}) : json(res, 404, {error: 'Unknown job'});
  }
  if (req.method === 'DELETE' && url.startsWith('/api/jobs/')) {
    const id = url.slice('/api/jobs/'.length);
    const job = jobs.find(row => row.id === id);
    if (!job) return json(res, 404, {error: 'Unknown job'});
    if (active?.id === id) return json(res, 409, {error: 'This job is still running'});
    for (const file of job.files ?? []) {
      try { fs.rmSync(file.path, {force: true}); } catch {}
    }
    jobs.splice(jobs.indexOf(job), 1);
    save();
    return json(res, 200, {ok: true, deleted: id});
  }
  if (req.method === 'GET' && url.startsWith('/clips/')) {
    const name = path.basename(url.slice('/clips/'.length));
    const file = path.join(OUT, name);
    if (!fs.existsSync(file)) return json(res, 404, {error: 'Unknown clip'});
    const size = fs.statSync(file).size;
    const type = name.endsWith('.mp4') ? 'video/mp4' : name.endsWith('.flac') ? 'audio/flac' : 'application/octet-stream';
    // Browsers, Safari especially, will not play a video from a server that
    // ignores Range: answer 206 with the requested slice or the full file.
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
    if (active) return json(res, 409, {error: 'A job is already running'});
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 8192) return json(res, 413, {error: 'Request too large'});
    }
    let input;
    try { input = JSON.parse(body); } catch { return json(res, 400, {error: 'Invalid JSON'}); }
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    const preset = PRESETS[input.preset] ?? PRESETS.draft;
    const steps = Number.isSafeInteger(input.steps) ? Math.min(30, Math.max(4, input.steps)) : preset.steps;
    const frames = Number.isSafeInteger(input.frames) ? Math.min(241, Math.max(24, input.frames)) : preset.frames;
    if (!prompt || prompt.length > 1500) return json(res, 400, {error: 'Write a prompt of 1–1500 characters'});
    const job = {id: randomUUID(), prompt, preset: input.preset ?? 'draft', width: preset.width, height: preset.height, frames, steps, state: 'switching', files: [], created_at: new Date().toISOString()};
    jobs.unshift(job);
    active = job;
    save();
    void run(job);
    return json(res, 202, job);
  }
  return json(res, 404, {error: 'Not found'});
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`H3 studio on http://127.0.0.1:${PORT}`);
  // A job that was mid-flight when the studio stopped has no owner. Restore
  // first, then report; never resume a generation automatically.
  const stale = jobs.find(job => !['done', 'failed'].includes(job.state));
  if (stale) {
    console.log(`restoring after interrupted job ${stale.id}`);
    exec(SESSION, ['stop'], {timeout: 20 * 60 * 1000})
      .then(() => { stale.state = 'failed'; stale.error = 'Studio restarted mid-job; the ring was restored'; stale.restored = true; save(); })
      .catch(error => { stale.error = `RESTORE FAILED: ${error.message}`; save(); });
  }
});

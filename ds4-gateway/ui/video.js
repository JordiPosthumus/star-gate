// Video Studio tab: Leased Ring Media Mode, multi-shot H3 generation (T2V, I2V, REF2V),
// last-frame chaining, and ffmpeg movie stitching via the dashboard's /api/studio proxy.
const $ = id => document.getElementById(id);
let presets = {};
let current = null;
let timer = null;
let sessionTimer = null;
const selectedForStitch = new Set();

const esc = s => String(s ?? '').replace(/[<>&"]/g, c => ({'<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;'}[c]));

const request = async (path, options) => {
  const response = await fetch(`/api/studio${path}`, {cache: 'no-store', ...options});
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(value.error ?? `Request failed (${response.status})`);
  return value;
};

function status(text, isError = false) {
  const node = $('video-status');
  if (!node) return;
  node.textContent = text;
  node.dataset.error = String(isError);
}

function fmtCountdown(seconds) {
  if (!Number.isFinite(seconds)) return '—';
  const m = Math.floor(seconds / 60), s = seconds % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

function renderSession(session) {
  const stateEl = $('video-lease-state');
  const metaEl = $('video-lease-meta');
  const acquireBtn = $('video-lease-acquire');
  const extendBtn = $('video-lease-extend');
  const releaseBtn = $('video-lease-release');
  if (!stateEl) return;

  const mode = session?.mode ?? 'llm';
  const dedicated = session?.dedicated === true;
  const standbyLabel = session?.standby_service ?? (dedicated ? 'standby media service' : 'spark-ds41f');
  const lanesTotal = Number.isSafeInteger(session?.video_lanes_total) ? session.video_lanes_total : 1;
  const lanesBusy = Number.isSafeInteger(session?.video_lanes_busy) ? session.video_lanes_busy : (session?.video_busy ? 1 : 0);
  if ($('video-generate')) $('video-generate').disabled = lanesBusy >= lanesTotal || mode === 'reclaiming';
  document.body.dataset.ringInMedia = String(mode !== 'llm' && !dedicated);
  if (mode === 'media') {
    stateEl.textContent = dedicated
      ? `H3 Video Mode · warm (${session.ring_id})`
      : `Media Mode · warm (${session.ring_id})`;
    const parts = [`owner: ${session.lease?.owner ?? 'studio'}`, `H3 lanes: ${lanesBusy}/${lanesTotal} busy`];
    if (session.music_busy) parts.push('ACE-Step: rendering');
    if (session.lease?.idle_remaining_s != null) parts.push(`auto-reclaim in ${fmtCountdown(session.lease.idle_remaining_s)}`);
    if (session.lease?.jobs_completed) parts.push(`${session.lease.jobs_completed} job(s)`);
    if (session.peer_llm_queued > 0) parts.push(`peer LLM queue: ${session.peer_llm_queued}`);
    metaEl.textContent = parts.join(' · ');
    acquireBtn.hidden = true;
    extendBtn.hidden = false;
    releaseBtn.hidden = false;
    releaseBtn.disabled = Boolean(session.video_busy || session.music_busy);
  } else if (mode === 'entering' || mode === 'reclaiming') {
    stateEl.textContent = mode === 'entering'
      ? `Switching ${session.ring_id} to Media Mode…`
      : `Returning ${session.ring_id} to ${standbyLabel}…`;
    metaEl.textContent = session.detail || 'transition in progress';
    acquireBtn.hidden = true;
    extendBtn.hidden = true;
    releaseBtn.hidden = true;
  } else {
    stateEl.textContent = dedicated
      ? `Standby (${session.ring_id ?? 'dedicated-media'})`
      : `LLM Mode (${session.ring_id ?? 'Ring 2'})`;
    const last = session.last_reclaim
      ? `Last reclaim: ${session.last_reclaim.reason} (${session.last_reclaim.ok ? 'restored' : 'failed'})`
      : (dedicated ? 'Dedicated media host ready (LLM rings stay 100% on recipe)' : 'Ready to lease for a warm media session');
    metaEl.textContent = session.can_enter?.ok === false ? `Blocked: ${session.can_enter.reason}` : last;
    acquireBtn.hidden = false;
    acquireBtn.disabled = session.can_enter?.ok === false;
    extendBtn.hidden = true;
    releaseBtn.hidden = true;
  }
}

async function refreshSession() {
  try {
    const session = await request('/session');
    renderSession(session);
    const activeVideo = session.active_video_jobs?.[0]?.id ?? (session.video_busy ? session.active_job_id : null);
    if (activeVideo && (!current || current.id !== activeVideo)) {
      current = {id: activeVideo};
      void poll();
    }
  } catch {}
}

async function loadAssets(selectFilename = null) {
  const select = $('video-asset-select');
  if (!select) return;
  try {
    const {assets} = await request('/assets');
    const prev = selectFilename ?? select.value;
    select.innerHTML = '<option value="">None</option>' + (assets ?? []).map(a => `<option value="${esc(a.filename)}">${esc(a.filename)} (${Math.round(a.bytes / 1024)} KB)</option>`).join('');
    if (prev && [...select.options].some(o => o.value === prev)) select.value = prev;
  } catch {}
}

function updateStitchButton() {
  const btn = $('video-stitch-btn');
  if (!btn) return;
  btn.disabled = selectedForStitch.size < 2;
  btn.textContent = selectedForStitch.size >= 2 ? `Stitch ${selectedForStitch.size} shots → Movie` : 'Stitch selected → Movie';
}

function renderJob(job) {
  const latest = $('video-latest');
  if (!latest) return;
  const file = (job?.files ?? []).find(item => item.name.endsWith('.mp4'));
  if (!file) {
    latest.innerHTML = '<p class="muted">No clip yet. Write a prompt and press Generate.</p>';
    return;
  }
  const dur = Number.isFinite(job.duration_s) ? `${job.duration_s.toFixed(1)}s · ` : '';
  const modeTag = job.kind === 'movie' ? 'MOVIE · ' : job.mode ? `${job.mode.toUpperCase()} · ` : '';
  latest.innerHTML = `<video controls preload="metadata" src="/api/studio/clips/${encodeURIComponent(file.name)}"></video>
    <p class="muted">${esc(modeTag)}${dur}${job.width}×${job.height}${job.steps ? ` · ${job.steps} steps` : ''}${job.seed ? ` · seed ${job.seed}` : ''} · ${new Date(job.finished_at ?? job.created_at).toLocaleString()} ·
    <a href="/api/studio/clips/${encodeURIComponent(file.name)}" download>download</a></p>`;
}

async function renderGallery() {
  const host = $('video-gallery');
  if (!host) return;
  try {
    const {jobs} = await request('/jobs');
    const done = (jobs ?? []).filter(job => job.state === 'done');
    host.innerHTML = done.map(job => {
      const file = (job.files ?? []).find(item => item.name.endsWith('.mp4'));
      if (!file) return '';
      const isMovie = job.kind === 'movie';
      const checked = selectedForStitch.has(job.id) ? ' checked' : '';
      const dur = Number.isFinite(job.duration_s) ? `${job.duration_s.toFixed(1)}s · ` : '';
      return `<article class="video-clip" data-kind="${isMovie ? 'movie' : 'clip'}"><video controls preload="none" src="/api/studio/clips/${encodeURIComponent(file.name)}"></video>
        <p class="muted">${isMovie ? '<strong>MOVIE</strong> · ' : ''}${dur}${job.width}×${job.height}${job.steps ? ` · ${job.steps} steps` : ''} · ${new Date(job.finished_at ?? job.created_at).toLocaleString()}</p>
        <p>${esc(job.prompt)}</p>
        <p class="video-clip-actions">
          ${!isMovie ? `<label class="video-check"><input type="checkbox" class="video-stitch-pick" data-job="${esc(job.id)}"${checked}> Stitch</label>` : ''}
          ${!isMovie ? `<button type="button" class="button video-chain" data-job="${esc(job.id)}">Chain next</button>` : ''}
          <a href="/api/studio/clips/${encodeURIComponent(file.name)}" download>download</a>
          <button type="button" class="button video-delete" data-job="${esc(job.id)}">delete</button>
        </p></article>`;
    }).join('') || '<p class="muted">No finished clips yet.</p>';

    for (const box of host.querySelectorAll('.video-stitch-pick')) {
      box.addEventListener('change', () => {
        if (box.checked) selectedForStitch.add(box.dataset.job);
        else selectedForStitch.delete(box.dataset.job);
        updateStitchButton();
      });
    }
    for (const button of host.querySelectorAll('.video-chain')) {
      button.addEventListener('click', async () => {
        button.disabled = true;
        try {
          status('extracting final frame…');
          const res = await request(`/jobs/${encodeURIComponent(button.dataset.job)}/last-frame`, {method: 'POST'});
          await loadAssets(res.filename);
          $('video-mode').value = 'i2v';
          $('video-asset-row').hidden = false;
          status(`Attached ${res.filename} as first frame — write the next shot prompt and press Generate.`);
        } catch (error) {
          status(error.message, true);
        } finally {
          button.disabled = false;
        }
      });
    }
    for (const button of host.querySelectorAll('.video-delete')) {
      button.addEventListener('click', async () => {
        button.disabled = true;
        try {
          selectedForStitch.delete(button.dataset.job);
          updateStitchButton();
          await request(`/jobs/${encodeURIComponent(button.dataset.job)}`, {method: 'DELETE'});
          await renderGallery();
          if (current?.id === button.dataset.job) { current = null; $('video-latest').innerHTML = '<p class="muted">Clip deleted.</p>'; }
        } catch (error) {
          button.disabled = false;
          status(error.message, true);
        }
      });
    }
  } catch (error) {
    host.innerHTML = `<p class="muted">${esc(error.message)}</p>`;
  }
}

async function poll() {
  clearTimeout(timer);
  if (!current) return;
  try {
    current = await request(`/jobs/${encodeURIComponent(current.id)}`);
    if (current.session) renderSession(current.session);
    const laneTag = current.lane ? `lane ${current.lane} · ` : '';
    status(`${laneTag}${current.state}${current.detail ? ` · ${current.detail}` : ''}`);
    if (['done', 'failed'].includes(current.state)) {
      if (current.state === 'failed') status(current.error ?? 'Generation failed', true);
      else { status(`clip ready${current.lane ? ` on lane ${current.lane}` : ''} (ring stays warm until released or idle)`); renderJob(current); void renderGallery(); }
      const nextRunning = current.session?.active_video_jobs?.find(j => j.id !== current.id);
      if (nextRunning) {
        current = {id: nextRunning.id};
        timer = setTimeout(poll, 2000);
        return;
      }
      current = null;
      return;
    }
    renderJob(current);
    timer = setTimeout(poll, 3000);
  } catch (error) {
    status(error.message, true);
    $('video-generate').disabled = false;
  }
}

async function load() {
  try {
    const [config, help] = await Promise.all([
      request('/config'),
      fetch('/api/studio/help', {cache: 'no-store'}).then(r => r.text()).catch(() => ''),
    ]);
    if (help && $('video-api')) $('video-api').textContent = help;
    presets = config.presets ?? {};
    const select = $('video-preset');
    select.innerHTML = Object.entries(presets).map(([key, value]) => `<option value="${esc(key)}">${esc(value.label)}</option>`).join('');
    select.value = config.default_preset ?? 'draft';
    $('video-steps').value = presets[select.value]?.steps ?? 12;
    await Promise.all([refreshSession(), loadAssets(), renderGallery()]);
    const {jobs} = await request('/jobs');
    const newest = (jobs ?? []).find(job => job.state === 'done' && (job.files ?? []).some(file => file.name.endsWith('.mp4')));
    if (newest) renderJob(newest);
    status('ready');
  } catch {
    status('Studio is not running. Start it with: npm run studio', true);
    if ($('video-lease-state')) $('video-lease-state').textContent = 'Studio offline';
  }
}

export function initVideo() {
  const select = $('video-preset');
  if (!select) return;
  select.addEventListener('change', () => {
    $('video-steps').value = presets[select.value]?.steps ?? 12;
  });
  $('video-mode')?.addEventListener('change', () => {
    const mode = $('video-mode').value;
    $('video-asset-row').hidden = mode === 't2v';
    if (mode !== 't2v') void loadAssets();
  });
  $('video-asset-upload')?.addEventListener('change', async event => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      status(`uploading ${file.name}…`);
      const buf = await file.arrayBuffer();
      const b64 = btoa(String.fromCharCode(...new Uint8Array(buf)));
      const uploaded = await request('/assets', {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({filename: file.name, data_base64: b64}),
      });
      await loadAssets(uploaded.filename);
      status(`Uploaded ${uploaded.filename}`);
    } catch (error) {
      status(error.message, true);
    } finally {
      event.target.value = '';
    }
  });
  $('video-lease-acquire')?.addEventListener('click', async () => {
    try {
      status('entering Media Mode…');
      renderSession(await request('/session/acquire', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({owner: 'dashboard', idle_timeout_min: 20})}));
    } catch (error) { status(error.message, true); }
  });
  $('video-lease-extend')?.addEventListener('click', async () => {
    try {
      renderSession(await request('/session/heartbeat', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({owner: 'dashboard', idle_timeout_min: 20})}));
      status('Media Mode lease extended (+20m)');
    } catch (error) { status(error.message, true); }
  });
  $('video-lease-release')?.addEventListener('click', async () => {
    try {
      status('reclaiming ring back to spark-ds41f…');
      renderSession(await request('/session/release', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({reason: 'dashboard_release'})}));
    } catch (error) { status(error.message, true); }
  });
  $('video-stitch-btn')?.addEventListener('click', async () => {
    if (selectedForStitch.size < 2) return;
    const btn = $('video-stitch-btn');
    btn.disabled = true;
    try {
      status('stitching movie with ffmpeg…');
      const movie = await request('/stitch', {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({title: 'studio-short', clips: [...selectedForStitch].map(job_id => ({job_id}))}),
      });
      selectedForStitch.clear();
      updateStitchButton();
      renderJob(movie);
      await renderGallery();
      status(`Movie ready (${movie.duration_s ? movie.duration_s.toFixed(1) + 's' : 'ok'})`);
    } catch (error) {
      status(error.message, true);
      updateStitchButton();
    }
  });
  $('video-api-copy')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('video-api').textContent);
      status('API reference copied');
    } catch {
      status('Copy failed; select the text instead', true);
    }
  });
  $('video-generate').addEventListener('click', async () => {
    const prompt = $('video-prompt').value.trim();
    if (!prompt) { status('write a prompt first', true); return; }
    const mode = $('video-mode')?.value ?? 't2v';
    const asset = $('video-asset-select')?.value || null;
    if (mode !== 't2v' && !asset) { status('select or upload an image first for this mode', true); return; }
    $('video-generate').disabled = true;
    status('starting…');
    try {
      const payload = {
        prompt,
        mode,
        preset: $('video-preset').value,
        steps: Number($('video-steps').value),
        frames: Number($('video-duration').value),
        owner: 'dashboard',
        keep_warm: true,
        ...(mode === 'i2v' ? {first_frame: asset} : {}),
        ...(mode === 'ref2v' ? {ref_images: [asset]} : {}),
      };
      current = await request('/generate', {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify(payload),
      });
      await refreshSession();
      void poll();
    } catch (error) {
      status(error.message, true);
      $('video-generate').disabled = false;
    }
  });
  document.addEventListener('workspace:activated', event => {
    if (event.detail === 'video') void load();
  });
  clearInterval(sessionTimer);
  sessionTimer = setInterval(() => {
    if (!document.hidden && $('view-video')?.hidden === false) void refreshSession();
  }, 5000);
  if (document.getElementById('view-video')?.hidden === false) void load();
  void load();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initVideo);
else initVideo();

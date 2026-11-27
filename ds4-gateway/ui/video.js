// Video tab: prompt, preset, progress and results for H3 on a ring.
// All requests go to the dashboard's /api/studio proxy; this module never talks
// to the studio process directly, so the dashboard CSP and origin rules hold.
const $ = id => document.getElementById(id);
let presets = {};
let current = null;
let timer = null;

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

function renderJob(job) {
  const latest = $('video-latest');
  if (!latest) return;
  const file = (job?.files ?? []).find(item => item.name.endsWith('.mp4'));
  if (!file) {
    latest.innerHTML = '<p class="muted">No clip yet. Write a prompt and press Generate.</p>';
    return;
  }
  latest.innerHTML = `<video controls preload="metadata" src="/api/studio/clips/${encodeURIComponent(file.name)}"></video>
    <p class="muted">${job.width}×${job.height} · ${job.steps} steps · ${new Date(job.finished_at ?? job.created_at).toLocaleString()} ·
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
      return `<article class="video-clip"><video controls preload="none" src="/api/studio/clips/${encodeURIComponent(file.name)}"></video>
        <p class="muted">${job.width}×${job.height} · ${job.steps} steps · ${new Date(job.finished_at ?? job.created_at).toLocaleString()}</p>
        <p>${job.prompt.replace(/[<>&]/g, character => ({'<': '&lt;', '>': '&gt;', '&': '&amp;'}[character]))}</p>
        <p><a href="/api/studio/clips/${encodeURIComponent(file.name)}" download>download</a> ·
        <button type="button" class="button video-delete" data-job="${job.id}">delete</button></p></article>`;
    }).join('') || '<p class="muted">No finished clips yet.</p>';
    for (const button of host.querySelectorAll('.video-delete')) {
      button.addEventListener('click', async () => {
        button.disabled = true;
        try {
          await request(`/jobs/${encodeURIComponent(button.dataset.job)}`, {method: 'DELETE'});
          const help = await fetch('/api/studio/help', {cache: 'no-store'}).then(response => response.text()).catch(() => '');
    if (help && $('video-api')) $('video-api').textContent = help;
    await renderGallery();
          if (current?.id === button.dataset.job) { current = null; $('video-latest').innerHTML = '<p class="muted">Clip deleted.</p>'; }
        } catch (error) {
          button.disabled = false;
          status(error.message, true);
        }
      });
    }
  } catch (error) {
    host.innerHTML = `<p class="muted">${error.message}</p>`;
  }
}

async function poll() {
  clearTimeout(timer);
  if (!current) return;
  try {
    current = await request(`/jobs/${encodeURIComponent(current.id)}`);
    status(`${current.state}${current.detail ? ` · ${current.detail}` : ''}`);
    document.body.dataset.ringInMedia = String(['switching', 'queued', 'generating', 'restoring'].includes(current.state));
    if (['done', 'failed'].includes(current.state)) {
      $('video-generate').disabled = false;
      document.body.dataset.ringInMedia = 'false';
      if (current.state === 'failed') status(current.error ?? 'Generation failed', true);
      else { status('clip ready'); renderJob(current); void renderGallery(); }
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
    const config = await request('/config');
    presets = config.presets ?? {};
    const select = $('video-preset');
    select.innerHTML = Object.entries(presets).map(([key, value]) => `<option value="${key}">${value.label}</option>`).join('');
    select.value = config.default_preset ?? 'draft';
    $('video-steps').value = presets[select.value]?.steps ?? 12;
    await renderGallery();
    const {jobs} = await request('/jobs');
    const newest = (jobs ?? []).find(job => job.state === 'done' && (job.files ?? []).some(file => file.name.endsWith('.mp4')));
    if (newest) renderJob(newest);
    status('ready');
  } catch (error) {
    status('Studio is not running. Start it with: npm run studio', true);
  }
}

export function initVideo() {
  const select = $('video-preset');
  if (!select) return;
  select.addEventListener('change', () => {
    $('video-steps').value = presets[select.value]?.steps ?? 12;
  });
  $('video-api-copy')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('video-api').textContent);
      status('API block copied');
    } catch {
      status('Copy failed; select the text instead', true);
    }
  });
  $('video-generate').addEventListener('click', async () => {
    const prompt = $('video-prompt').value.trim();
    if (!prompt) { status('write a prompt first', true); return; }
    $('video-generate').disabled = true;
    status('starting');
    try {
      current = await request('/generate', {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({prompt, preset: $('video-preset').value, steps: Number($('video-steps').value), frames: Number($('video-duration').value)}),
      });
      void poll();
    } catch (error) {
      status(error.message, true);
      $('video-generate').disabled = false;
    }
  });
  document.addEventListener('workspace:activated', event => {
    if (event.detail === 'video') void load();
  });
  if (document.getElementById('view-video')?.hidden === false) void load();
  void load();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initVideo);
else initVideo();

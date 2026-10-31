import { normalizeStatus } from './capacity.mjs';

async function fetchJson(url, { apiKey, timeout = 3_000, fetchImpl = fetch } = {}) {
  const response = await fetchImpl(url, {
    method: 'GET',
    redirect: 'error',
    headers: {
      accept: 'application/json',
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    },
    signal: AbortSignal.timeout(timeout),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`Stargate status returned HTTP ${response.status}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('Stargate status was not JSON');
  }
}

/**
 * Read the dashboard's ring snapshot. The dashboard is the authoritative place
 * where ring mode and worker capacity are joined; a bare gateway status does not
 * know recipe/media/paused mode and is intentionally not guessed.
 */
export async function fetchStargateStatus(config, { fetchImpl = fetch, now = Date.now() } = {}) {
  let snapshot;
  let source = config.status_url;
  try {
    snapshot = await fetchJson(config.status_url, { timeout: config.status_timeout_ms, fetchImpl });
  } catch (dashboardError) {
    if (!config.gateway_status_url) throw dashboardError;
    snapshot = await fetchJson(config.gateway_status_url, {
      apiKey: config.api_key,
      timeout: config.status_timeout_ms,
      fetchImpl,
    });
    source = config.gateway_status_url;
  }
  const normalized = normalizeStatus(snapshot, { fetchedAt: now, now });
  if (!normalized.rings.length) throw new Error('Stargate status has no ring_console rings; start the dashboard');
  return { ...normalized, source };
}

export async function discoverModel(config, { fetchImpl = fetch } = {}) {
  if (config.model) return config.model;
  const response = await fetchImpl(`${config.stargate_url.replace(/\/+$/, '')}/models`, {
    method: 'GET',
    redirect: 'error',
    headers: {
      accept: 'application/json',
      ...(config.api_key ? { authorization: `Bearer ${config.api_key}` } : {}),
    },
    signal: AbortSignal.timeout(config.status_timeout_ms),
  });
  if (!response.ok) throw new Error(`Stargate model discovery returned HTTP ${response.status}`);
  const body = await response.json();
  const ids = Array.isArray(body?.data) ? body.data.map(item => item?.id).filter(id => typeof id === 'string') : [];
  return ids.find(id => /deepseek/i.test(id)) ?? ids[0] ?? null;
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverModel, fetchStargateStatus } from '../lib/stargate.mjs';

const config = {
  status_url: 'http://127.0.0.1:30010/api/status',
  gateway_status_url: null,
  stargate_url: 'http://127.0.0.1:30000/v1',
  api_key: 'key',
  model: null,
  status_timeout_ms: 1000,
};

const snapshot = {
  ring_console: { rings: [{ id: 'r1', label: 'Ring 1', healthy: true, mode: 'recipe', worker: {
    is_healthy: true, load: 1, queued: 0, max_concurrent_requests: 8,
    execution_capacity: { running: 1, waiting: 0, engine_execution: 8 },
  } }] },
  model_routes: { 'sidecar-ring1': ['r1'] },
};

test('status fetch normalizes ring capacity and never returns private snapshot fields', async () => {
  const status = await fetchStargateStatus(config, {
    now: 1000,
    fetchImpl: async url => {
      assert.equal(url, config.status_url);
      return new Response(JSON.stringify({ ...snapshot, private: 'do-not-return' }), { status: 200 });
    },
  });
  assert.equal(status.rings.length, 1);
  assert.equal(status.rings[0].free, 7);
  assert.equal(status.rings[0].route, 'sidecar-ring1');
  assert.equal(status.private, undefined);
  assert.equal(status.fetched_at, 1000);
});

test('status fetch refuses a snapshot with no Rings console', async () => {
  await assert.rejects(
    () => fetchStargateStatus(config, { fetchImpl: async () => new Response(JSON.stringify({ workers: [] }), { status: 200 }) }),
    /no ring_console/,
  );
});

test('model discovery prefers a DeepSeek alias and uses configured model first', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ data: [{ id: 'other' }, { id: 'deepseek-v4.1-flash' }] }), { status: 200 });
  assert.equal(await discoverModel(config, { fetchImpl }), 'deepseek-v4.1-flash');
  assert.equal(await discoverModel({ ...config, model: 'fixed' }, { fetchImpl }), 'fixed');
});

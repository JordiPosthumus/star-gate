import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildHelperInvocation, runHelper } from '../lib/helper.mjs';

const config = {
  stargate_url: 'http://127.0.0.1:30000/v1',
  api_key: 'local-key',
  sandbox: '/tmp/SideCar',
  model_context: 1_048_576,
  model_max_tokens: 32_768,
  helper_thinking: 'low',
};

function fakePi(root, body) {
  const file = path.join(root, 'fake-pi');
  fs.writeFileSync(file, `#!/usr/bin/env node\n${body}\n`, { mode: 0o700 });
  return file;
}

test('runHelper spawns the helper, captures JSON output and never exposes the key in argv', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-helper-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const record = path.join(root, 'record.json');
  const binary = fakePi(root, `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(record)},JSON.stringify({argv:process.argv.slice(2),key:process.env.SIDECAR_API_KEY,route:process.env.SIDECAR_ROUTE}));console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'{"summary":"ok","findings":[]}'}],usage:{input:1,output:2}}}));`);
  const invocation = buildHelperInvocation({
    config,
    project: root,
    promptPath: path.join(root, 'prompt.md'),
    model: 'deepseek-v4.1-flash',
    route: 'sidecar-ring2',
    piBin: binary,
  });
  const result = await runHelper(invocation, { timeout: 5_000 });
  assert.equal(result.text, '{"summary":"ok","findings":[]}');
  const seen = JSON.parse(fs.readFileSync(record, 'utf8'));
  assert.equal(seen.key, 'local-key');
  assert.equal(seen.route, 'sidecar-ring2');
  assert.ok(seen.argv.includes('--no-session'));
  assert.ok(!seen.argv.join(' ').includes('local-key'));
});

test('runHelper reports a non-zero helper instead of accepting partial output', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-helper-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const binary = fakePi(root, `console.error('model unavailable');process.exit(2);`);
  const invocation = buildHelperInvocation({
    config,
    project: root,
    promptPath: path.join(root, 'prompt.md'),
    model: 'deepseek-v4.1-flash',
    piBin: binary,
  });
  await assert.rejects(() => runHelper(invocation, { timeout: 5_000 }), /exited 2.*model unavailable/);
});

test('runHelper times out a hung helper', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-helper-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const binary = fakePi(root, `setTimeout(()=>{}, 60000);`);
  const invocation = buildHelperInvocation({
    config,
    project: root,
    promptPath: path.join(root, 'prompt.md'),
    model: 'deepseek-v4.1-flash',
    piBin: binary,
  });
  await assert.rejects(() => runHelper(invocation, { timeout: 50 }), /timed out/);
});

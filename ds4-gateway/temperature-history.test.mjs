import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {TemperatureHistory} from './temperature-history.mjs';

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dsg-temperature-'));
const fileIn = dir => path.join(dir, 'temperature-history.json');
const sample = (time, temperatures, extra = {}) => ({node: 'spark-1', time, temperatures, ...extra});

test('temperature history keeps one point per minute and the hottest reading from each sensor', () => {
  let now = 1_000_000_000;
  const dir = tempDir();
  const history = new TemperatureHistory(fileIn(dir), {now: () => now});
  assert.equal(history.observe(sample(now - 30_000, [
    {sensor: 'nvidia_gpu', scope: 'gpu', celsius: 60},
    {sensor: 'acpitz0', scope: 'board', celsius: 80, critical_celsius: 104.8},
  ])), true);
  assert.equal(history.observe(sample(now - 10_000, [
    {sensor: 'nvidia_gpu', scope: 'gpu', celsius: 70},
    {sensor: 'acpitz0', scope: 'board', celsius: 85, critical_celsius: 104.8},
  ], {thermal_throttling: false})), true);
  const snapshot = history.snapshot('spark-1', {now});
  assert.equal(snapshot.status, 'ready');
  assert.equal(snapshot.points.length, 1);
  assert.equal(snapshot.points[0].samples, 2);
  assert.equal(snapshot.points[0].temperatures.find(row => row.sensor === 'nvidia_gpu').celsius, 70);
  assert.equal(snapshot.points[0].temperatures.find(row => row.sensor === 'acpitz0').critical_celsius, 104.8);
  assert.equal(snapshot.sensors.find(row => row.sensor === 'nvidia_gpu').max_celsius, 70);
  assert.equal(snapshot.sensors.find(row => row.sensor === 'acpitz0').max_celsius, 85);
  fs.rmSync(dir, {recursive: true, force: true});
});

test('temperature history rejects unknown nodes, invalid fields and samples outside retention', () => {
  const now = 1_000_000_000;
  const dir = tempDir();
  const history = new TemperatureHistory(fileIn(dir), {now: () => now});
  assert.equal(history.observe(sample(now, [{sensor: 'nvidia_gpu', scope: 'gpu', celsius: 60}], {node: '../private'})), false);
  assert.equal(history.observe(sample(now, [{sensor: 'nvidia_gpu', scope: 'gpu', celsius: 60, path: '/private'}] )), true);
  const snapshot = history.snapshot('spark-1', {now});
  assert.equal(JSON.stringify(snapshot).includes('/private'), false);
  assert.equal(history.observe(sample(now + 10_000, [{sensor: 'nvidia_gpu', scope: 'gpu', celsius: 60}])), false);
  assert.equal(history.observe(sample(now - 25 * 60 * 60 * 1000, [{sensor: 'nvidia_gpu', scope: 'gpu', celsius: 60}])), false);
  assert.equal(history.snapshot('missing', {now}).status, 'empty');
  fs.rmSync(dir, {recursive: true, force: true});
});

test('temperature history persists and reloads only bounded, allowlisted points', () => {
  let now = 1_000_000_000;
  const dir = tempDir();
  const file = fileIn(dir);
  const first = new TemperatureHistory(file, {now: () => now});
  first.observe(sample(now, [
    {sensor: 'nvidia_gpu', scope: 'gpu', celsius: 61},
    {sensor: 'acpitz0', scope: 'board', celsius: 81, critical_celsius: 104.8},
  ]));
  assert.equal(first.save(), 'ready');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const second = new TemperatureHistory(file, {now: () => now});
  assert.equal(second.status, 'loaded');
  assert.equal(second.meta().saved_at, now);
  const snapshot = second.snapshot('spark-1', {now});
  assert.equal(snapshot.points.length, 1);
  assert.equal(snapshot.points[0].temperatures.length, 2);
  assert.equal(snapshot.sensors.find(row => row.sensor === 'acpitz0').critical_celsius, 104.8);
  fs.rmSync(dir, {recursive: true, force: true});
});

test('temperature trends downsample to one hottest reading per scope per bucket', () => {
  let now = 1_000_000_000;
  const dir = tempDir();
  const history = new TemperatureHistory(fileIn(dir), {now: () => now});
  const at = (minutes, gpu, board) => history.observe(sample(now - minutes * 60_000, [
    {sensor: 'nvidia_gpu', scope: 'gpu', celsius: gpu},
    {sensor: 'acpitz0', scope: 'board', celsius: board, critical_celsius: 104.8},
  ]));
  at(50, 60, 78);
  at(49, 64, 82);
  at(20, 68, 86);
  at(0, 70, 88);
  const trends = history.trends(['spark-1'], {hours: 1, bucketMs: 15 * 60_000, now});
  assert.equal(trends.nodes.length, 1);
  const node = trends.nodes[0];
  assert.equal(node.status, 'ready');
  assert.deepEqual(node.scopes.map(row => row.scope), ['board', 'gpu']);
  const gpu = node.scopes.find(row => row.scope === 'gpu');
  assert.equal(gpu.latest, 70);
  assert.equal(gpu.max_celsius, 70);
  assert.equal(gpu.points.length, 3);
  assert.equal(gpu.points[0][1], 64);
  assert.equal(node.scopes.find(row => row.scope === 'board').critical_celsius, 104.8);
  assert.equal(JSON.stringify(trends).includes('nvidia_gpu'), false);
  fs.rmSync(dir, {recursive: true, force: true});
});

test('temperature history marks old points stale and keeps them visible', () => {
  const now = 1_000_000_000;
  const dir = tempDir();
  const history = new TemperatureHistory(fileIn(dir), {now: () => now});
  history.observe(sample(now - 2 * 60 * 60 * 1000, [{sensor: 'nvidia_gpu', scope: 'gpu', celsius: 60}]));
  const snapshot = history.snapshot('spark-1', {now});
  assert.equal(snapshot.status, 'stale');
  assert.equal(snapshot.points.length, 1);
  assert.equal(history.snapshot('spark-1', {now, hours: 1}).points.length, 0);
  fs.rmSync(dir, {recursive: true, force: true});
});

test('temperature history stays bounded to 24 hours and one point per minute', () => {
  let now = 1_000_000_000;
  const dir = tempDir(), file = fileIn(dir);
  const history = new TemperatureHistory(file, {now: () => now});
  for (let i = 0; i < 1500; i++) {
    now += 60_000;
    history.observe(sample(now, [
      {sensor: 'nvidia_gpu', scope: 'gpu', celsius: 60 + (i % 10)},
      {sensor: 'acpitz0', scope: 'board', celsius: 80 + (i % 10), critical_celsius: 104.8},
    ]));
  }
  const snapshot = history.snapshot('spark-1', {now});
  assert.equal(snapshot.points.length, 1440);
  assert.equal(snapshot.points.at(-1).time, Math.floor(now / 60_000) * 60_000);
  assert.equal(history.save(), 'ready');
  assert.ok(fs.statSync(file).size < 8 * 1024 * 1024);
  fs.rmSync(dir, {recursive: true, force: true});
});
test('temperature history does not follow a symlink when loading or saving', () => {
  const now = 1_000_000_000;
  const dir = tempDir(), target = path.join(dir, 'target.json'), link = path.join(dir, 'link.json');
  fs.writeFileSync(target, JSON.stringify({schema: 1, nodes: {}}));
  fs.symlinkSync(target, link);
  const history = new TemperatureHistory(link, {now: () => now});
  assert.equal(history.status, 'unavailable');
  history.observe(sample(now, [{sensor: 'nvidia_gpu', scope: 'gpu', celsius: 60}]));
  assert.equal(history.save(), 'unavailable');
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  fs.rmSync(dir, {recursive: true, force: true});
});

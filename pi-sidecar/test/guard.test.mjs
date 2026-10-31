import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { commandForAction, isSensitivePath, isPathInside, outputLimit } from '../lib/guard.mjs';

const project = '/repo';

test('guard keeps commands fixed and inside the project', () => {
  const status = commandForAction('git_status', { cwd: project });
  assert.deepEqual(status.args, ['status', '--short', '--branch']);
  const diff = commandForAction('git_diff', { cwd: project, path: 'src/app.js' });
  assert.deepEqual(diff.args.slice(0, 4), ['diff', '--no-ext-diff', '--no-color', '--']);
  assert.equal(diff.args.at(-1), path.join('src', 'app.js'));
  const search = commandForAction('search', { cwd: project, pattern: 'coordinate', path: 'src' });
  assert.equal(search.command, 'rg');
  assert.ok(search.args.includes('!.env*'));
  assert.equal(search.args.at(-2), 'coordinate');
  const syntax = commandForAction('syntax_check', { cwd: project, path: 'src/app.mjs', node: '/usr/bin/node' });
  assert.equal(syntax.command, '/usr/bin/node');
  assert.deepEqual(syntax.args, ['--check', path.join(project, 'src', 'app.mjs')]);
});

test('guard refuses writes, traversal and private paths', () => {
  assert.throws(() => commandForAction('git_diff', { cwd: project, path: '../outside' }), /outside/);
  assert.throws(() => commandForAction('git_diff', { cwd: project, path: '.env' }), /private/);
  assert.throws(() => commandForAction('git_diff', { cwd: project, path: 'config.local.json' }), /private/);
  assert.throws(() => commandForAction('search', { cwd: project, pattern: 'x', path: 'runtime' }), /private/);
  assert.throws(() => commandForAction('syntax_check', { cwd: project, path: 'README.md' }), /JavaScript/);
  assert.throws(() => commandForAction('rm', { cwd: project }), /unsupported/);
});

test('sensitive path detection covers common credential and generated locations', () => {
  assert.equal(isSensitivePath('.env', { cwd: project }), true);
  assert.equal(isSensitivePath('src/.env.production', { cwd: project }), true);
  assert.equal(isSensitivePath('config.local.json', { cwd: project }), true);
  assert.equal(isSensitivePath('node_modules/pkg/index.js', { cwd: project }), true);
  assert.equal(isSensitivePath('.git/config', { cwd: project }), true);
  assert.equal(isSensitivePath('certs/server.pem', { cwd: project }), true);
  assert.equal(isSensitivePath('src/app.js', { cwd: project }), false);
  assert.equal(isSensitivePath('../outside.txt', { cwd: project }), true);
  assert.equal(isPathInside(path.join(project, 'src'), project), true);
  assert.equal(isPathInside('/other', project), false);
});

test('output limits never return an unbounded tool result', () => {
  assert.equal(outputLimit('short'), 'short');
  assert.match(outputLimit('x'.repeat(100), 10), /truncated 90/);
});

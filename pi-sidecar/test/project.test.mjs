import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseProjectRoot, parseWorktrees, recentFilePaths } from '../lib/project.mjs';

const toolCall = (argumentsValue) => ({ type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', name: 'edit', arguments: argumentsValue }] } });

test('project root follows a linked worktree touched by the session', () => {
  const entries = [toolCall({ path: '/worktrees/bucket-grid/src/grid.js' }), toolCall({ file_path: 'src/other.js' })];
  assert.deepEqual(recentFilePaths(entries), ['/worktrees/bucket-grid/src/grid.js', 'src/other.js']);
  assert.deepEqual(parseWorktrees('worktree /production\nHEAD abc\n\nworktree /worktrees/bucket-grid\nHEAD def\n'), ['/production', '/worktrees/bucket-grid']);
  const resolved = chooseProjectRoot({
    cwd: '/production',
    entries,
    worktrees: ['/production', '/worktrees/bucket-grid'],
  });
  assert.equal(resolved.root, '/worktrees/bucket-grid');
  assert.equal(resolved.source, 'worktree');
});

test('project root stays on cwd when no file operation names another worktree', () => {
  const resolved = chooseProjectRoot({ cwd: '/production', entries: [], worktrees: ['/production', '/worktrees/other'] });
  assert.equal(resolved.root, '/production');
  assert.equal(resolved.source, 'cwd');
});

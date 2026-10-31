import test from 'node:test';
import assert from 'node:assert/strict';
import { readGitSnapshot } from '../lib/git.mjs';

test('git snapshot combines staged and unstaged evidence without writing', async () => {
  const calls = [];
  const exec = async (command, args, options) => {
    calls.push({ command, args, options });
    if (args[0] === 'rev-parse') return { stdout: 'true\n', stderr: '', code: 0 };
    if (args[0] === 'status') return { stdout: ' M src/a.js\n', stderr: '', code: 0 };
    if (args[0] === 'diff' && args.includes('--cached') && args.includes('--stat')) return { stdout: ' src/a.js | 1 +\n', stderr: '', code: 0 };
    if (args[0] === 'diff' && args.includes('--cached')) return { stdout: '+cached\n', stderr: '', code: 0 };
    if (args[0] === 'diff' && args.includes('--check')) return { stdout: '', stderr: '', code: 0 };
    if (args[0] === 'diff' && args.includes('--stat')) return { stdout: ' src/b.js | 2 +-\n', stderr: '', code: 0 };
    if (args[0] === 'diff') return { stdout: '+unstaged\n', stderr: '', code: 0 };
    if (args[0] === 'log') return { stdout: 'abc initial\n', stderr: '', code: 0 };
    return { stdout: '', stderr: '', code: 1 };
  };
  const snapshot = await readGitSnapshot(exec, '/repo');
  assert.equal(snapshot.available, true);
  assert.match(snapshot.diff, /\+unstaged/);
  assert.match(snapshot.diff, /\+cached/);
  assert.match(snapshot.diffStat, /src\/a\.js/);
  assert.match(snapshot.diffStat, /src\/b\.js/);
  assert.ok(calls.every(call => call.command === 'git'));
});

test('non-repository snapshots are labeled, not invented', async () => {
  const snapshot = await readGitSnapshot(async () => ({ stdout: '', stderr: 'not a git repository', code: 128 }), '/tmp');
  assert.equal(snapshot.available, false);
  assert.match(snapshot.reason, /not a git repository/);
});

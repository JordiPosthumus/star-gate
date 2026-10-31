function clean(text) {
  return typeof text === 'string' ? text.trimEnd() : '';
}

async function run(exec, args, cwd, timeout) {
  try {
    return await exec('git', args, { cwd, timeout });
  } catch (error) {
    return { stdout: '', stderr: error instanceof Error ? error.message : String(error), code: 1, killed: false };
  }
}

/** Read-only Git evidence for the reviewer. No command can write. */
export async function readGitSnapshot(exec, cwd, { timeout = 5_000 } = {}) {
  const inside = await run(exec, ['rev-parse', '--is-inside-work-tree'], cwd, timeout);
  if (inside.code !== 0 || clean(inside.stdout) !== 'true') {
    return { available: false, reason: clean(inside.stderr) || 'not a Git work tree' };
  }
  const [status, diffStat, cachedStat, diff, cachedDiff, diffCheck, log] = await Promise.all([
    run(exec, ['status', '--short', '--branch'], cwd, timeout),
    run(exec, ['diff', '--stat', '--no-ext-diff', '--no-color'], cwd, timeout),
    run(exec, ['diff', '--cached', '--stat', '--no-ext-diff', '--no-color'], cwd, timeout),
    run(exec, ['diff', '--no-ext-diff', '--no-color'], cwd, timeout),
    run(exec, ['diff', '--cached', '--no-ext-diff', '--no-color'], cwd, timeout),
    run(exec, ['diff', '--check', '--no-ext-diff'], cwd, timeout),
    run(exec, ['log', '-n', '5', '--oneline', '--decorate'], cwd, timeout),
  ]);
  const statParts = [clean(diffStat.stdout), clean(cachedStat.stdout)].filter(Boolean);
  const diffParts = [clean(diff.stdout), clean(cachedDiff.stdout)].filter(Boolean);
  return {
    available: true,
    status: clean(status.stdout),
    diffStat: statParts.join('\n'),
    diff: diffParts.join('\n\n'),
    diffCheck: clean(diffCheck.stdout) || clean(diffCheck.stderr),
    log: clean(log.stdout),
  };
}

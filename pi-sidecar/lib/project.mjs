import path from 'node:path';

const PATH_KEYS = ['path', 'file_path', 'cwd', 'workdir', 'directory'];

/** Absolute or cwd-relative paths named by the session's file operations. */
export function recentFilePaths(entries = []) {
  const result = [];
  for (const entry of entries) {
    const content = entry?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block?.type !== 'toolCall' || !block.arguments || typeof block.arguments !== 'object') continue;
      for (const key of PATH_KEYS) {
        const value = block.arguments[key];
        if (typeof value === 'string' && value.trim()) result.push(value.trim());
      }
    }
  }
  return result;
}

export function parseWorktrees(output) {
  return String(output ?? '')
    .split(/\r?\n/)
    .filter(line => line.startsWith('worktree '))
    .map(line => line.slice('worktree '.length).trim())
    .filter(Boolean);
}

/**
 * Prefer a linked worktree that contains a path the agent actually touched.
 * A clean parent checkout is not evidence that the session's work is missing.
 */
export function chooseProjectRoot({ cwd, entries = [], worktrees = [] } = {}) {
  const base = path.resolve(cwd || '.');
  const candidates = recentFilePaths(entries).map(value => path.isAbsolute(value) ? path.normalize(value) : path.resolve(base, value));
  const normalized = worktrees.map(value => path.resolve(value));
  const matches = normalized.filter(worktree => candidates.some(candidate => candidate === worktree || candidate.startsWith(worktree + path.sep)));
  if (matches.length) {
    matches.sort((a, b) => b.length - a.length);
    return { root: matches[0], source: 'worktree', evidence: 'recent file operation' };
  }
  return { root: base, source: 'cwd', evidence: null };
}

export async function readWorktrees(exec, cwd, { timeout = 3_000 } = {}) {
  try {
    const result = await exec('git', ['worktree', 'list', '--porcelain'], { cwd, timeout });
    return parseWorktrees(result?.stdout);
  } catch {
    return [];
  }
}

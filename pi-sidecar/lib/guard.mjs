import fs from 'node:fs';
import path from 'node:path';

export const READONLY_ACTIONS = Object.freeze([
  'git_status',
  'git_diff',
  'git_diff_stat',
  'git_diff_check',
  'git_log',
  'git_show',
  'search',
  'syntax_check',
]);

const SENSITIVE_SEGMENTS = new Set(['.git', '.ssh', '.aws', '.gnupg', '.pi', 'node_modules', 'runtime', 'private', 'secrets']);
const SENSITIVE_NAMES = new Set(['.env', 'config.local.json', 'auth.json', 'id_rsa', 'id_ed25519', 'credentials', 'models-store.json']);
const SENSITIVE_SUFFIXES = ['.pem', '.key', '.p12', '.pfx'];

export function isPathInside(child, parent) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function isSensitivePath(input, { cwd = process.cwd() } = {}) {
  if (typeof input !== 'string' || !input.trim()) return false;
  const resolved = path.resolve(cwd, input);
  if (!isPathInside(resolved, cwd)) return true;
  const relative = path.relative(cwd, resolved);
  const segments = relative.split(path.sep).filter(Boolean);
  if (segments.some(segment => SENSITIVE_SEGMENTS.has(segment))) return true;
  const name = segments.at(-1) ?? '';
  if (SENSITIVE_NAMES.has(name) || name.startsWith('.env')) return true;
  return SENSITIVE_SUFFIXES.some(suffix => name.toLowerCase().endsWith(suffix));
}

function safePath(input, cwd) {
  if (typeof input !== 'string' || !input.trim()) return cwd;
  const resolved = path.resolve(cwd, input);
  if (!isPathInside(resolved, cwd)) throw new Error('path is outside the project');
  if (isSensitivePath(resolved, { cwd })) throw new Error('path is private or ignored');
  try {
    const real = fs.realpathSync(resolved);
    if (!isPathInside(real, cwd) || isSensitivePath(real, { cwd })) throw new Error('path resolves outside the project or into a private location');
    return real;
  } catch (error) {
    if (error.code === 'ENOENT') return resolved;
    throw error;
  }
}

function boundedLimit(value, fallback = 40) {
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, 200) : fallback;
}

/**
 * Build a fixed, non-mutating command. There is deliberately no generic shell
 * action: the helper cannot turn a review into an edit by appending flags.
 */
export function commandForAction(action, {
  cwd = process.cwd(),
  path: inputPath,
  pattern,
  limit = 40,
  node = process.execPath,
} = {}) {
  if (!READONLY_ACTIONS.includes(action)) throw new Error(`unsupported read-only action: ${action}`);
  const project = path.resolve(cwd);
  if (action === 'git_status') return { command: 'git', args: ['status', '--short', '--branch'], cwd: project };
  if (action === 'git_diff') {
    const target = inputPath ? safePath(inputPath, project) : project;
    return { command: 'git', args: ['diff', '--no-ext-diff', '--no-color', '--', path.relative(project, target) || '.'], cwd: project };
  }
  if (action === 'git_diff_stat') {
    const target = inputPath ? safePath(inputPath, project) : project;
    return { command: 'git', args: ['diff', '--stat', '--no-ext-diff', '--no-color', '--', path.relative(project, target) || '.'], cwd: project };
  }
  if (action === 'git_diff_check') return { command: 'git', args: ['diff', '--check', '--no-ext-diff'], cwd: project };
  if (action === 'git_log') return { command: 'git', args: ['log', `-n${boundedLimit(limit, 10)}`, '--oneline', '--decorate'], cwd: project };
  if (action === 'git_show') return { command: 'git', args: ['show', '--stat', '--oneline', 'HEAD'], cwd: project };
  if (action === 'syntax_check') {
    if (!inputPath) throw new Error('syntax_check needs a path');
    const target = safePath(inputPath, project);
    if (!/\.(?:m?js|cjs)$/i.test(target)) throw new Error('syntax_check only accepts JavaScript files');
    return { command: node, args: ['--check', target], cwd: project };
  }
  if (action === 'search') {
    if (typeof pattern !== 'string' || !pattern.trim() || pattern.length > 300) throw new Error('search needs a pattern of 1–300 characters');
    const target = safePath(inputPath ?? '.', project);
    const globs = [
      '!.git/**', '!.env*', '!node_modules/**', '!runtime/**', '!private/**',
      '!**/*.key', '!**/*.pem', '!config.local.json',
    ];
    return {
      command: 'rg',
      args: ['-n', '--no-heading', '--color', 'never', '--glob', globs[0], '--glob', globs[1], '--glob', globs[2], '--glob', globs[3], '--glob', globs[4], '--glob', globs[5], '--glob', globs[6], '--', pattern, path.relative(project, target) || '.'],
      cwd: project,
    };
  }
  throw new Error(`unsupported read-only action: ${action}`);
}

export function outputLimit(text, max = 30_000) {
  if (typeof text !== 'string') return '';
  return text.length > max ? `${text.slice(0, max)}\n[SideCar truncated ${text.length - max} characters]` : text;
}

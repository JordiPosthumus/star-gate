import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

function assertDirectory(directory) {
  let stat;
  try {
    stat = fs.lstatSync(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  if (stat.isSymbolicLink()) throw new Error('SideCar sandbox must not be a symlink');
  if (!stat.isDirectory()) throw new Error('SideCar sandbox path is not a directory');
  return true;
}

export function ensureSandbox(directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw new Error('SideCar sandbox must be an absolute path');
  if (!assertDirectory(directory)) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const child of ['prompts', 'reviews']) {
    const target = path.join(directory, child);
    if (!assertDirectory(target)) fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  }
  fs.chmodSync(directory, 0o700);
  return directory;
}

export function reviewId(now = Date.now(), id = randomUUID()) {
  return `${new Date(now).toISOString().replace(/[:.]/g, '-')}-${id}`;
}

export function writePrivateFile(directory, filename, text) {
  const target = path.join(directory, filename);
  const descriptor = fs.openSync(target, 'wx', 0o600);
  try {
    fs.writeFileSync(descriptor, text, 'utf8');
  } finally {
    fs.closeSync(descriptor);
  }
  return target;
}

export function writePrompt(config, id, text) {
  ensureSandbox(config.sandbox);
  return writePrivateFile(path.join(config.sandbox, 'prompts'), `${id}.md`, text);
}

export function writeReview(config, id, value) {
  ensureSandbox(config.sandbox);
  return writePrivateFile(path.join(config.sandbox, 'reviews'), `${id}.json`, JSON.stringify(value, null, 2));
}

export function removePrompt(config, promptPath) {
  try {
    fs.unlinkSync(promptPath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export function readLatestReview(config) {
  const directory = path.join(config.sandbox, 'reviews');
  let names;
  try {
    names = fs.readdirSync(directory).filter(name => name.endsWith('.json'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  let latest = null;
  for (const name of names) {
    const target = path.join(directory, name);
    let stat;
    try {
      stat = fs.lstatSync(target);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) continue;
    if (!latest || stat.mtimeMs > latest.mtimeMs) latest = { target, name, mtimeMs: stat.mtimeMs };
  }
  if (!latest) return null;
  try {
    return { id: latest.name.replace(/\.json$/, ''), path: latest.target, data: JSON.parse(fs.readFileSync(latest.target, 'utf8')) };
  } catch {
    return null;
  }
}

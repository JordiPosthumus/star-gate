import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureSandbox, readLatestReview, removePrompt, reviewId, writePrompt, writeReview } from '../lib/sandbox.mjs';

test('sandbox creates private prompt/review directories and refuses symlinks', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-sandbox-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sandbox = path.join(root, 'SideCar');
  ensureSandbox(sandbox);
  const prompt = writePrompt({ sandbox }, 'review-1', 'private brief');
  assert.equal(fs.statSync(path.join(sandbox, 'prompts')).mode & 0o777, 0o700);
  assert.equal(fs.statSync(prompt).mode & 0o777, 0o600);
  const review = writeReview({ sandbox }, 'review-1', { findings: [] });
  assert.match(review, /reviews\/review-1\.json$/);
  removePrompt({ sandbox }, prompt);
  assert.equal(fs.existsSync(prompt), false);
  const link = path.join(root, 'link');
  fs.symlinkSync(sandbox, link);
  assert.throws(() => ensureSandbox(link), /symlink/);
  assert.match(reviewId(0, 'abc'), /^1970-01-01T00-00-00-000Z-abc$/);
  const latest = readLatestReview({ sandbox });
  assert.equal(latest.id, 'review-1');
  assert.deepEqual(latest.data.findings, []);
});

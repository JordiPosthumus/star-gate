import test from 'node:test';
import assert from 'node:assert/strict';
import { buildReviewBrief, extractMessages, findingFingerprint, filterNewFindings, formatCompactNote, formatNote, formatReviewSummary, notePreview, parseReview, recentActions } from '../lib/review.mjs';

const entries = [
  { type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'Fix the coordinate conversion in the camera.' }] } },
  { type: 'message', message: { role: 'assistant', content: [
    { type: 'text', text: 'I will update the camera transform.' },
    { type: 'toolCall', name: 'edit', arguments: { path: 'src/camera.js' } },
  ] } },
  { type: 'message', message: { role: 'toolResult', toolName: 'edit', isError: false, content: [{ type: 'text', text: 'ok' }] } },
  { type: 'message', message: { role: 'toolResult', toolName: 'bash', isError: true, content: [{ type: 'text', text: 'test failed: expected local, got world' }] } },
];

test('brief extracts the goal, latest claim, actions and evidence', () => {
  const brief = buildReviewBrief({
    entries,
    cwd: '/repo',
    lastRing: 'ds41f-ring',
    git: { available: true, status: ' M src/camera.js', diffStat: ' src/camera.js | 2 +-', diff: '-local\n+world', log: 'abc initial' },
    now: 0,
  });
  assert.match(brief.text, /Fix the coordinate conversion/);
  assert.match(brief.text, /I will update the camera transform/);
  assert.match(brief.text, /edit \(path=src\/camera.js\)/);
  assert.match(brief.text, /test failed/);
  assert.match(brief.text, /ds41f-ring/);
  assert.equal(brief.last_ring, 'ds41f-ring');
  assert.match(brief.fingerprint, /^[a-f0-9]{64}$/);
  assert.deepEqual(extractMessages(entries).length, 4);
  assert.deepEqual(recentActions(extractMessages(entries)), ['edit (path=src/camera.js)', 'edit: ok', 'bash: ERROR']);
});

test('brief caps large diffs and reports a missing repository honestly', () => {
  const brief = buildReviewBrief({ entries, cwd: '/repo', git: { available: false, reason: 'not a Git repository' }, maxChars: 1_000 });
  assert.ok(brief.text.length <= 1_100);
  assert.match(brief.text, /truncated|not a Git repository/);
});

test('review parsing accepts fenced JSON and drops findings without evidence', () => {
  const review = parseReview('```json\n{"summary":"One issue","findings":[{"severity":"warning","title":"Frame mismatch","evidence":"src/camera.js:42","why":"world vs local","check":"trace the transform"},{"severity":"note","title":"No evidence"}]}\n```', { maxFindings: 3 });
  assert.equal(review.summary, 'One issue');
  assert.equal(review.findings.length, 1);
  assert.equal(review.findings[0].title, 'Frame mismatch');
  assert.equal(review.findings[0].severity, 'warning');
  assert.throws(() => parseReview('not json'), /valid review JSON/);
});

test('notes are deduped and rendered with evidence and advisory boundary', () => {
  const review = parseReview({ summary: 'One issue', findings: [{ severity: 'blocker', title: 'Frame mismatch', evidence: 'src/camera.js:42', why: 'world vs local', check: 'trace it' }] });
  const fingerprint = findingFingerprint(review.findings[0]);
  const filtered = filterNewFindings(review, new Map([[fingerprint, Date.now()]]));
  assert.equal(filtered.findings.length, 0);
  const note = formatNote(review, { ring: 'Ring 2', model: 'deepseek', pinned: true, elapsedMs: 42_000 });
  assert.match(note, /Blocker/);
  assert.match(note, /src\/camera\.js:42/);
  assert.match(note, /advisory only/);
  assert.match(note, /ring-pinned/);
});

test('note preview is compact and reads the structured finding titles', () => {
  const review = parseReview({ summary: 'Two issues', findings: [
    { severity: 'warning', title: 'Frame mismatch', evidence: 'src/camera.js:42', why: 'world vs local', check: 'trace it' },
    { severity: 'note', title: 'Docs drift', evidence: 'README.md:1' },
  ] });
  const note = formatNote(review, { ring: 'Ring 2', elapsedMs: 175_000 });
  const preview = notePreview(note, { summary: review.summary, finding_titles: ['warning: Frame mismatch', 'note: Docs drift'], findings: 2, ring: 'Ring 2', elapsed_ms: 175_000 });
  assert.equal(preview.count, 2);
  assert.equal(preview.summary, 'Two issues');
  assert.deepEqual(preview.titles, [{severity: 'warning', title: 'Frame mismatch'}, {severity: 'note', title: 'Docs drift'}]);
  assert.equal(preview.ring, 'Ring 2');
  assert.equal(preview.elapsedMs, 175_000);
  assert.match(note, /Why it matters/);
  assert.match(note, /Evidence/);
});

test('parseReview keeps a later blocker when the cap is reached', () => {
  const review = parseReview({ summary: 'Severity order', findings: [
    { severity: 'note', title: 'Note one', evidence: 'a:1' },
    { severity: 'note', title: 'Note two', evidence: 'b:2' },
    { severity: 'note', title: 'Note three', evidence: 'c:3' },
    { severity: 'blocker', title: 'Late blocker', evidence: 'd:4' },
  ] }, { maxFindings: 3 });
  assert.equal(review.findings.length, 3);
  assert.equal(review.findings[0].title, 'Late blocker');
  assert.equal(review.findings[0].severity, 'blocker');
  const duplicate = parseReview({ summary: 'Duplicate', findings: [
    { severity: 'warning', title: 'Same', evidence: 'x:1' },
    { severity: 'warning', title: 'Same', evidence: 'x:1' },
  ] }, { maxFindings: 3 });
  assert.equal(duplicate.findings.length, 1);
});

test('repeated findings collapse and severity escalates once', () => {
  const review = parseReview({ summary: 'Repeated', findings: [
    { severity: 'warning', title: 'Frame mismatch', evidence: 'src/camera.js:42' },
    { severity: 'note', title: 'Frame mismatch', evidence: 'src/camera.js:43' },
  ] });
  assert.equal(review.findings.length, 1);
  assert.equal(review.findings[0].severity, 'warning');
  const fingerprint = findingFingerprint(review.findings[0]);
  const seen = new Map([[fingerprint, { at: Date.now(), severity: 'warning' }]]);
  assert.equal(filterNewFindings(parseReview({ summary: 'Lower', findings: [{ severity: 'note', title: 'Frame mismatch', evidence: 'src/camera.js:44' }] }), seen).findings.length, 0);
  assert.equal(filterNewFindings(parseReview({ summary: 'Higher', findings: [{ severity: 'blocker', title: 'Frame mismatch', evidence: 'src/camera.js:45' }] }), seen).findings.length, 1);
});

test('compact delivery keeps evidence and drops why/check from model context', () => {
  const review = parseReview({ summary: 'Three issues', findings: [
    { severity: 'note', title: 'Low note', evidence: 'README.md:2', why: 'low why', check: 'low check' },
    { severity: 'warning', title: 'Middle warning', evidence: 'src/a.js:10', why: 'middle why', check: 'middle check' },
    { severity: 'blocker', title: 'Top blocker', evidence: 'src/b.js:20', why: 'top why', check: 'top check' },
  ] });
  const note = formatCompactNote(review, { ring: 'Ring 1', maxFindings: 2, elapsedMs: 10_000 });
  assert.match(note, /Top blocker/);
  assert.match(note, /Middle warning/);
  assert.doesNotMatch(note, /Low note/);
  assert.doesNotMatch(note, /middle why/);
  assert.match(note, /Evidence: src\/a\.js:10/);
  assert.match(note, /1 more finding in \/sidecar last/);
  const summary = formatReviewSummary(review);
  assert.match(summary, /Why: top why/);
  assert.match(summary, /Check: top check/);
});

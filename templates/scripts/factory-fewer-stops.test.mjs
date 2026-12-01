// Tests for the changes that remove avoidable stops of a factory run (round 5): the evidence the driver writes itself, the guard's
// set-step command, the repair rows `shots-stale` and `worker-retry` of the fixer, and the supervisor's numbering of its files.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { BUCKET_STEPS, githubSettingNotes, setStep, writeEvidence } from './factory-guard.mjs';
import { RECOVERIES, nextSupervisorNumber, recoveryFor } from './factory-run.mjs';

const roots = [];
const tempRoot = (files = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'fewer-stops-'));
  roots.push(root);
  mkdirSync(join(root, '.claude', 'factory'), { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(root, name, '..'), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return root;
};
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const evidenceOf = (root, id) => readFileSync(join(root, '.claude', 'factory', 'evidence', `${id}.md`), 'utf8');
const stateOf = (root) => JSON.parse(readFileSync(join(root, '.claude', 'factory', 'driver-state.json'), 'utf8'));
const withState = (steps) => ({ '.claude/factory/driver-state.json': JSON.stringify({ buckets: Object.fromEntries(Object.entries(steps).map(([id, step]) => [id, { name: `Bucket ${id}`, step, shots: ['old.png'] }])) }) });

describe('writeEvidence', () => {
  it('records a passing run as "all passed", with the command and the end of its output', () => {
    const root = tempRoot();
    const { ok, evidence } = writeEvidence(root, '10', { results: [{ name: 'test', command: 'npm test', exit: 0, tail: '109 passed', preExisting: false }], e2e: true, shots: 128, by: 'factory-run.mjs (the driver)' });
    assert.equal(ok, true);
    assert.ok(existsSync(evidence));
    const text = evidenceOf(root, '10');
    assert.match(text, /by factory-run\.mjs \(the driver\)\. Result: all passed\./);
    assert.match(text, /Command: `npm test`/);
    assert.match(text, /109 passed/);
    assert.match(text, /Screenshots copied to \.claude\/factory\/shots\/10\/: 128/);
  });

  it('records a failing check as "NOT passed", so a reviewer is never told a failed run passed', () => {
    const root = tempRoot();
    const { ok } = writeEvidence(root, '3', { results: [{ name: 'e2e', command: 'npm run e2e', exit: 1, tail: '4 failed', preExisting: false }], e2e: true });
    assert.equal(ok, false);
    assert.match(evidenceOf(root, '3'), /Result: NOT passed\./);
    assert.match(evidenceOf(root, '3'), /## e2e: FAILS \(exit 1\)/);
  });

  it('does not count a failure that was already there before the run', () => {
    const root = tempRoot();
    const { ok } = writeEvidence(root, '4', { results: [{ name: 'lint', command: 'npm run lint', exit: 1, tail: 'old warning', preExisting: true }] });
    assert.equal(ok, true);
    assert.match(evidenceOf(root, '4'), /fails \(exit 1\), as it did before the run/);
  });

  it('is not passed while the handoff has problems', () => {
    const root = tempRoot();
    assert.equal(writeEvidence(root, '5', { handoff: ['no Changed section'] }).ok, false);
  });
});

describe('set-step', () => {
  it('changes only the step, and logs who asked, the old and the new step, and the reason', () => {
    const root = tempRoot(withState({ 11: 'done', 12: 'review' }));
    const result = setStep(root, '12', 'verify', 'the screenshots filter changed', { now: () => new Date('2026-12-01T10:00:00Z') });
    assert.equal(result.ok, true);
    assert.deepEqual([result.from, result.to], ['review', 'verify']);
    const state = stateOf(root);
    assert.equal(state.buckets['12'].step, 'verify');
    assert.equal(state.buckets['11'].step, 'done', 'another bucket is not touched');
    assert.deepEqual(state.buckets['12'].shots, ['old.png'], 'nothing but the step changes');
    const log = readFileSync(join(root, '.claude', 'factory', 'interventions.md'), 'utf8');
    assert.match(log, /2026-12-01T10:00:00\.000Z bucket 12: step review -> verify\. Reason: the screenshots filter changed/);
  });

  it('adds to the log, and does not replace it', () => {
    const root = tempRoot(withState({ 1: 'review', 2: 'review' }));
    setStep(root, '1', 'verify', 'first');
    setStep(root, '2', 'build', 'second');
    const log = readFileSync(join(root, '.claude', 'factory', 'interventions.md'), 'utf8');
    assert.match(log, /bucket 1: step review -> verify\. Reason: first/);
    assert.match(log, /bucket 2: step review -> build\. Reason: second/);
  });

  it('refuses an unknown step, a missing reason, an unknown bucket and a missing state, and changes nothing', () => {
    const root = tempRoot(withState({ 1: 'review' }));
    for (const [bucket, step, reason] of [['1', 'finished', 'x'], ['1', 'verify', ''], ['9', 'verify', 'x'], [undefined, 'verify', 'x']]) {
      assert.equal(setStep(root, bucket, step, reason).ok, false, `${bucket} ${step} ${reason}`);
    }
    assert.equal(stateOf(root).buckets['1'].step, 'review');
    assert.equal(existsSync(join(root, '.claude', 'factory', 'interventions.md')), false);
    assert.equal(setStep(tempRoot(), '1', 'verify', 'x').ok, false, 'no driver-state.json');
  });

  it('knows exactly the steps of the driver', () => {
    assert.deepEqual(BUCKET_STEPS, ['build', 'verify', 'review', 'commit', 'done']);
  });
});

describe('repair rows added after round 5', () => {
  const NO_SHOT = 'Bucket 12: the reviewer did not compare the whole design after 2 more tries, so the review cannot be trusted.';
  const shotsStale = RECOVERIES.find((recovery) => recovery.name === 'shots-stale');

  it('shots-stale answers the design-not-covered stop', () => {
    assert.equal(recoveryFor(NO_SHOT)?.name, 'shots-stale');
    assert.equal(shotsStale.limit, 1);
  });

  it('sends the bucket back to verify when a reference has no build screenshot (a stale list), and logs it', () => {
    const root = tempRoot({
      ...withState({ 12: 'review' }),
      '.claude/factory/report.md': '# Factory stopped\n\n- No dark screenshot for web-1440: the reference web-web-1440-dark.png was never checked against the build.\n',
    });
    const done = shotsStale.apply({ root, reason: NO_SHOT });
    assert.equal(done.ok, true, done.note);
    assert.equal(stateOf(root).buckets['12'].step, 'verify');
    assert.match(readFileSync(join(root, '.claude', 'factory', 'interventions.md'), 'utf8'), /bucket 12: step review -> verify\. Reason: .*shots-stale/);
  });

  it('does nothing when the reviewer only skipped a pair (running the e2e again would not help): the supervisor gets it', () => {
    const root = tempRoot({
      ...withState({ 12: 'review' }),
      '.claude/factory/report.md': '# Factory stopped\n\n- The reviewer never opened a mobile dark screenshot or the dark reference, whatever its text says.\n',
    });
    const done = shotsStale.apply({ root, reason: NO_SHOT });
    assert.equal(done.ok, false);
    assert.equal(stateOf(root).buckets['12'].step, 'review');
    assert.equal(existsSync(join(root, '.claude', 'factory', 'interventions.md')), false);
  });

  it('worker-retry runs a fixer again that changed no files and wrote no handoff, but not a builder', () => {
    assert.equal(recoveryFor('Bucket 12: the fixer worker finished but changed no files and wrote no handoff (after 2 attempts).')?.name, 'worker-retry');
    assert.equal(recoveryFor('Bucket 10: the builder worker finished but changed no files and wrote no handoff (after 2 attempts).'), null, 'a builder that wrote nothing twice is not helped by a third call');
  });
});

describe('githubSettingNotes: the repository settings that broke round 5 are said before a run', () => {
  const RELEASE = 'name: Release Bump\njobs:\n  x:\n    steps:\n      - run: gh pr create --base main --head release/next\n';
  const DELETE = 'name: Delete Merged Branch\njobs:\n  x:\n    steps:\n      - run: gh api -X DELETE repos/o/r/git/refs/heads/$BRANCH\n';
  // A stand-in for `gh api`: `permissions` is the JSON of the Actions workflow permissions, `deleteBranch` the value of delete_branch_on_merge.
  const gh = ({ permissions = '{"can_approve_pull_request_reviews":true}', deleteBranch = 'true', status = 0 } = {}) => (program, args) => {
    assert.equal(program, 'gh');
    if (args.includes('repos/{owner}/{repo}/actions/permissions/workflow')) return { status, stdout: permissions };
    if (args.includes('.delete_branch_on_merge')) return { status, stdout: `${deleteBranch}\n` };
    return { status: 1, stdout: '' };
  };

  it('says it when Actions may not create pull requests and a workflow of the project opens one, with the command that allows it', () => {
    const root = tempRoot({ '.github/workflows/release_bump.yaml': RELEASE });
    const notes = githubSettingNotes(root, gh({ permissions: '{"can_approve_pull_request_reviews":false}' }));
    assert.equal(notes.length, 1);
    assert.match(notes[0], /not allowed to create pull requests/);
    assert.match(notes[0], /gh api -X PUT repos\/\{owner\}\/\{repo\}\/actions\/permissions\/workflow .*can_approve_pull_request_reviews=true/);
  });

  it('says nothing about it when Actions may create pull requests, or no workflow opens one', () => {
    assert.deepEqual(githubSettingNotes(tempRoot({ '.github/workflows/release_bump.yaml': RELEASE }), gh()), []);
    assert.deepEqual(githubSettingNotes(tempRoot({ '.github/workflows/ci.yml': 'name: ci\n' }), gh({ permissions: '{"can_approve_pull_request_reviews":false}' })), []);
  });

  it('says that merged branches are not deleted when neither the setting nor a workflow does it', () => {
    const notes = githubSettingNotes(tempRoot(), gh({ deleteBranch: 'false' }));
    assert.equal(notes.length, 1);
    assert.match(notes[0], /Merged branches are not deleted/);
    assert.match(notes[0], /gh repo edit --delete-branch-on-merge/);
    assert.match(notes[0], /workflow\.delete-merged-branch/);
  });

  it('says nothing about branches when the setting is on or a workflow of the project deletes them', () => {
    assert.deepEqual(githubSettingNotes(tempRoot(), gh({ deleteBranch: 'true' })), []);
    assert.deepEqual(githubSettingNotes(tempRoot({ '.github/workflows/delete_merged_branch.yaml': DELETE }), gh({ deleteBranch: 'false' })), []);
  });

  it('adds no note when gh cannot answer (no access to the settings), and never changes anything', () => {
    assert.deepEqual(githubSettingNotes(tempRoot({ '.github/workflows/release_bump.yaml': RELEASE }), gh({ status: 1, permissions: '', deleteBranch: '' })), []);
    const calls = [];
    githubSettingNotes(tempRoot({ '.github/workflows/release_bump.yaml': RELEASE }), (program, args) => {
      calls.push(args);
      return { status: 0, stdout: '{}' };
    });
    assert.ok(calls.every((args) => args[0] === 'api' && !args.includes('-X') && !args.includes('--method')), 'only reads');
  });
});

describe('numbering of the supervisor files', () => {
  it('starts at 1 when there is no folder or it is empty', () => {
    assert.equal(nextSupervisorNumber(join(tempRoot(), 'nowhere')), 1);
    const root = tempRoot();
    mkdirSync(join(root, 'supervisor'));
    assert.equal(nextSupervisorNumber(join(root, 'supervisor')), 1);
  });

  it('continues after the highest number on disk, so a restart never overwrites an earlier result', () => {
    const root = tempRoot({ 'supervisor/prompt-1.md': 'x', 'supervisor/log-1.log': 'x', 'supervisor/result-1.md': 'x', 'supervisor/result-4.md': 'x', 'supervisor/history.jsonl': '{}', 'supervisor/fixer-note.json': '{}' });
    assert.equal(nextSupervisorNumber(join(root, 'supervisor')), 5);
  });
});

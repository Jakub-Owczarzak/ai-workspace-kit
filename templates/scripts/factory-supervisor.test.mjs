import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isOwnersStop, specConflictLines, supervisorPrompt, withBudgetCap } from './factory-run.mjs';

describe('what the supervisor leaves to the owner', () => {
  it('leaves the budget, the default branch, merges, logins, product questions and plan-versus-design conflicts alone', () => {
    for (const reason of [
      'Run budget reached: $20.00 spent of $20.00.',
      'Sources: raise budgetUsd in .claude/orchestrator.json',
      'Bucket 1: bucket branch main is a protected branch name.',
      'Bucket 2: refused to push to the default branch',
      'Sources: the plan names a Figma file, but the FIGMA_TOKEN environment variable is not set.',
      'Bucket 3: the gh command is missing or not logged in',
      'Sources: figma server is needs-auth',
      'Bucket 3: the builder is blocked: which colour should the CTA be?',
      'Bucket 5: the reviewer found a conflict between the written spec and the design, which only you can decide.',
      'PLAN.md not found. Agree a plan first with the goal-first-planner skill.',
      'Bucket 1 has no plan in PLAN.md.',
      'You\'ve hit your 5-hour usage limit',
      'a merge conflict while restacking',
    ]) {
      assert.equal(isOwnersStop(reason), true, reason);
    }
  });
  it('takes the stops that are about the environment or the tooling', () => {
    for (const reason of [
      'Bucket 3: the builder worker failed (exit code 3).',
      'Bucket 4: git switch failed: could not switch to factory/4-sort.',
      'Bucket 2: the PR text writer changed files; it must only read.',
      'Bucket 6: the e2e server did not start (port 4173 is in use).',
      'Bucket 1: git commit failed (a commit hook refused, or git reported an error).',
      'The driver hit an unexpected error: spawn EPERM',
    ]) {
      assert.equal(isOwnersStop(reason), false, reason);
    }
  });
});

describe('withBudgetCap', () => {
  it('lowers the per-call budget of the command, never raises it, and leaves a command without one alone', () => {
    const command = ['claude', '-p', 'x', '--max-budget-usd', '2.5', '--model', 'sonnet'];
    assert.deepEqual(withBudgetCap(command, 1.5), ['claude', '-p', 'x', '--max-budget-usd', '1.5', '--model', 'sonnet']);
    assert.deepEqual(withBudgetCap(['claude', '--max-budget-usd', '0.4'], 1.5), ['claude', '--max-budget-usd', '0.4']);
    assert.deepEqual(withBudgetCap(['node', 'worker.mjs'], 1.5), ['node', 'worker.mjs']);
    assert.deepEqual(command[4], '2.5', 'the given command is not changed');
  });
});

describe('the instructions of the supervisor', () => {
  const prompt = supervisorPrompt({ reason: 'Bucket 3: the builder worker failed (exit code 3).', report: '# Factory stopped\nReason: x', root: 'C:/p' });
  it('carry the stop, the report and where to look', () => {
    assert.match(prompt, /Bucket 3: the builder worker failed \(exit code 3\)\./);
    assert.match(prompt, /# Factory stopped/);
    assert.match(prompt, /Project folder: C:\/p/);
    assert.match(prompt, /handoff\/.*logs\/.*evidence\//s);
  });
  it('demand evidence before and after, and forbid product code, the plan, git, installs and the budget', () => {
    assert.match(prompt, /Reproduce the failure yourself/);
    assert.match(prompt, /show that it now works/);
    assert.match(prompt, /Change product code, tests, the design files, or the git history/);
    assert.match(prompt, /puts back every change outside \.claude\/factory\/ and e2e-out\//);
    assert.match(prompt, /Change PLAN\.md, except as below/);
    assert.match(prompt, /never switch end-to-end tests off/);
    assert.match(prompt, /Install, add or upgrade a package, except restoring the dependencies from the lockfile/);
    assert.match(prompt, /Raise a budget/);
    assert.match(prompt, /Decide something about what to build/);
  });
  it('end with one of three status lines, and ask for a proposed recovery when a script could repeat the fix', () => {
    assert.match(prompt, /`Status: fixed: /);
    assert.match(prompt, /`Status: not fixed: /);
    assert.match(prompt, /`Status: needs the owner: /);
    assert.match(prompt, /`Status: send to fixer: /);
    assert.match(prompt, /Proposed recovery:.*proposals\.md/s);
  });
});

describe('specConflictLines', () => {
  it('finds the lines that report a conflict between the written spec and the design', () => {
    const review = ['Blocking: 1', '1. [spec-conflict] PLAN.md says a column picker; the design has none.', '2. [bug] x'].join('\n');
    assert.deepEqual(specConflictLines(review), ['1. [spec-conflict] PLAN.md says a column picker; the design has none.']);
    assert.equal(specConflictLines('A `[SPEC-CONFLICT]` was found in the header.').length, 1);
  });
  it('does not count a line that only denies one (round 5, arm 2, bucket 8)', () => {
    for (const line of [
      '5. [nit] The plan wording looks odd, but I opened both images. There is no `[spec-conflict]`.',
      'This is not a [spec-conflict]: the light and dark shots follow their own references.',
      'No [spec-conflict] was found.',
      'I did not raise a [spec-conflict] for it.',
      'It is none of it a [spec-conflict].',
    ]) {
      assert.deepEqual(specConflictLines(line), [], line);
    }
  });
  it('is empty for text without the tag, and for no text', () => {
    assert.deepEqual(specConflictLines('Blocking: 0'), []);
    assert.deepEqual(specConflictLines(undefined), []);
  });
});

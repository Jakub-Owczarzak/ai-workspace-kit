import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ALWAYS_DENY, MANAGER_DENY, WORKER_DENY, claudeAutonomyArgs, makeAutonomous } from './autonomy.mjs';

const BUILDER = ['claude', '-p', 'Read the file {prompt_file}', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits', '--max-budget-usd', '1.2', '--allowedTools', 'Bash(git *) Bash(node *) Read Write Edit'];

describe('the deny lists', () => {
  it('keep what must never happen unattended in every list', () => {
    for (const list of [ALWAYS_DENY, WORKER_DENY, MANAGER_DENY]) {
      for (const rule of ['Bash(git push --force *)', 'Bash(git push * main)', 'Bash(gh pr merge *)', 'Bash(git switch main*)', 'Bash(git reset --hard*)', 'Bash(rm -rf *)', 'Read(**/.env*)']) {
        assert.ok(list.includes(rule), `${rule} is missing`);
      }
    }
  });
  it('stop a worker from committing, pushing and changing branch, which the script does, but not the manager', () => {
    for (const rule of ['Bash(git commit *)', 'Bash(git push *)', 'Bash(git checkout *)', 'Bash(git branch *)', 'Bash(gh *)']) {
      assert.ok(WORKER_DENY.includes(rule), `${rule} is missing from the worker list`);
      assert.equal(MANAGER_DENY.includes(rule), false, `${rule} must not be denied to the manager`);
    }
  });
  it('do not deny an install: a bucket plan can name a dependency to add', () => {
    assert.equal(WORKER_DENY.some((rule) => /npm install|npm i /.test(rule)), false);
  });
});

describe('claudeAutonomyArgs', () => {
  it('asks for no prompts and the deny list of its kind', () => {
    assert.deepEqual(claudeAutonomyArgs('worker'), ['--permission-mode', 'bypassPermissions', '--disallowedTools', WORKER_DENY.join(' ')]);
    assert.deepEqual(claudeAutonomyArgs('manager'), ['--permission-mode', 'bypassPermissions', '--disallowedTools', MANAGER_DENY.join(' ')]);
  });
});

describe('makeAutonomous', () => {
  it('replaces the permission mode and the allowed-tools list, keeps every other flag', () => {
    const { command, applied } = makeAutonomous(BUILDER, 'builder');
    assert.equal(applied, true);
    assert.equal(command.includes('acceptEdits'), false);
    assert.equal(command.includes('--allowedTools'), false);
    assert.equal(command[command.indexOf('--permission-mode') + 1], 'bypassPermissions');
    assert.equal(command[command.indexOf('--disallowedTools') + 1], WORKER_DENY.join(' '));
    assert.equal(command[command.indexOf('--max-budget-usd') + 1], '1.2');
    assert.deepEqual(command.slice(0, 6), BUILDER.slice(0, 6));
  });
  it('widens the builder, the fixer and the escalation, never the reviewer or the writer', () => {
    for (const role of ['builder', 'fixer', 'escalation']) assert.equal(makeAutonomous(BUILDER, role).applied, true, role);
    for (const role of ['reviewer', 'writer', 'sources']) {
      const result = makeAutonomous(BUILDER, role);
      assert.equal(result.applied, false, role);
      assert.deepEqual(result.command, BUILDER);
    }
  });
  it('leaves a command with its own deny list or a plan or manual mode as the owner wrote it', () => {
    const own = [...BUILDER, '--disallowedTools', 'Bash(git push *)'];
    assert.deepEqual(makeAutonomous(own, 'builder'), { command: own, applied: false });
    const plan = ['claude', '-p', 'x', '--permission-mode', 'plan'];
    assert.deepEqual(makeAutonomous(plan, 'builder'), { command: plan, applied: false });
  });
  it('removes the dangerous skip flag the owner may have written, and does not duplicate flags', () => {
    const { command } = makeAutonomous([...BUILDER, '--dangerously-skip-permissions'], 'builder');
    assert.equal(command.includes('--dangerously-skip-permissions'), false);
    assert.equal(command.filter((part) => part === '--permission-mode').length, 1);
    assert.equal(command.filter((part) => part === '--disallowedTools').length, 1);
  });
});

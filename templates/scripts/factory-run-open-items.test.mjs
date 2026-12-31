// The open items of the test runs: process listing, usage-limit wait, repeated failures, the supervisor and duplicate items.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ENV, makeProject } from '../../test-support/factory-run-fixtures.mjs';
import { endStarted, failureFingerprint, isOwnersStop, processTable, supervisorPrompt, usageWait } from './factory-run.mjs';
import { updateLedger } from './factory-ledger.mjs';
import { usageLimitStop } from './autonomy.mjs';

describe('listing the processes', () => {
  const row = process.platform === 'win32' ? '10|1|5|node.exe' : '10 1 Mon Dec 14 10:00:00 2026 node';

  it('asks again when the first try fails, and says null when both do', async () => {
    let calls = 0;
    const once = (program, args, options, done) => done((calls += 1) === 1 ? new Error('timed out') : null, calls === 1 ? '' : row);
    assert.equal((await processTable(once)).length, 1);
    assert.equal(calls, 2);
    assert.equal(await processTable((program, args, options, done) => done(new Error('timed out'), '')), null);
  });
});

describe('ending what a worker left running', () => {
  /** Runs `check` with a real process, as { pid, parent, born, name } of the process list, and a way to ask whether it ended. */
  const withProcess = async (check) => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    const ended = new Promise((resolve) => child.on('exit', () => resolve(true)));
    const endedSoon = (ms) => Promise.race([ended, new Promise((resolve) => setTimeout(() => resolve(false), ms))]);
    try {
      const item = (await processTable()).find(({ pid }) => pid === child.pid);
      await check(item, endedSoon);
    } finally {
      child.kill('SIGKILL');
    }
  };
  const seenAs = (item) => new Map([[item.pid, item]]);

  it('ends a noted process also when the processes cannot be listed, or the list misses it', async () => {
    for (const table of [null, []]) {
      await withProcess(async (item, endedSoon) => {
        assert.deepEqual(endStarted(table, seenAs(item)), [item.name]);
        assert.equal(await endedSoon(5000), true);
      });
    }
  });

  it('leaves a process that only took over the id: another start time, or another program', async () => {
    await withProcess(async (item, endedSoon) => {
      assert.deepEqual(endStarted([{ ...item, born: item.born + 5000 }], seenAs(item)), []);
      assert.deepEqual(endStarted(null, seenAs({ ...item, name: 'other-program' })), []);
      assert.equal(await endedSoon(500), false);
    });
  });
});

describe('a usage limit', () => {
  const now = new Date('2026-12-14T08:00:00Z');

  it('is waited out when its reset is near', () => {
    const wait = usageWait(`${usageLimitStop({ kind: 'session', resets: 'resets 11am (Europe/Warsaw)' })} The builder worker was cut off.`, now);
    assert.equal(wait?.ms, 2 * 3_600_000 + 60_000);
  });

  it('is left to the owner when the reset is not named, and any other stop is not waited on', () => {
    assert.equal(usageWait(usageLimitStop({ kind: 'weekly', resets: null }), now), null);
    assert.equal(usageWait('Bucket 1: the builder is blocked: which colour?', now), null);
  });
});

describe('the same failure twice', () => {
  it('is the same though passing lines and counts changed', () => {
    const first = 'ok 1 - a\nnot ok 2 - totals\n  expected: 3\n  actual: 4\n10 passed, 1 failed in 3s';
    const second = 'ok 1 - a\nok 5 - new one\nnot ok 2 - totals\n  expected: 3\n  actual: 4\n11 passed, 1 failed in 4s';
    assert.equal(failureFingerprint(first), failureFingerprint(second));
    assert.notEqual(failureFingerprint(first), failureFingerprint(first.replace('actual: 4', 'actual: 5')));
  });

  it('compares a text with no failure line whole', () => {
    assert.notEqual(failureFingerprint('one thing'), failureFingerprint('another thing'));
  });
});

describe('fixes that did not work', () => {
  it('go to the supervisor, which is told it may send them to the fixer', () => {
    for (const reason of ['Bucket 1: the review still finds problems after 3 fix rounds (1 blocking, 0 [bug]).', 'Bucket 1: still failing after 3 fix rounds: node check.mjs', 'Bucket 1: the fix did not change the failure (x failed the same way twice).']) {
      assert.equal(isOwnersStop(reason), false, reason);
      assert.match(supervisorPrompt({ reason, report: '', root: '.' }), /## The fixes did not work/);
    }
    assert.doesNotMatch(supervisorPrompt({ reason: 'a port is in use', report: '', root: '.' }), /## The fixes did not work/);
  });
});

const env = { ...ENV, REVIEW_MODE: 'advisory' };
const rolesOf = (project, bucket) => project.calls().filter((call) => String(call.bucket) === bucket).map((call) => call.role);

describe('in a whole run', () => {
  it('the supervisor sends used-up review rounds to the fixer, and the bucket is not built again', async () => {
    const blocked = { say: 'Blocking findings\n1. the file says the wrong thing\n\nBlocking: 1' };
    const project = makeProject({
      names: ['Alpha'],
      review: {},
      settings: { supervisor: true },
      scenario: {
        '1:reviewer:1': blocked, '1:reviewer:2': blocked, '1:reviewer:3': blocked, '1:reviewer:4': blocked,
        'supervisor:supervisor:1': { handoff: 'none', stdout: ['Status: send to fixer: write the right thing in 1.txt'] },
      },
    });
    const result = await project.run({ env });
    assert.equal(result.status, 'done', project.output.join('\n'));
    const roles = project.calls().map((call) => call.role);
    assert.equal(roles.filter((role) => role === 'builder').length, 1, roles.join());
    assert.deepEqual(roles.slice(-3), ['supervisor', 'fixer', 'reviewer']);
  });

  it('with full autonomy a bug an earlier bucket left is fixed instead of holding the commit', async () => {
    const project = makeProject({
      names: ['Alpha', 'Beta', 'Gamma'],
      review: {},
      settings: { autonomy: 'full' },
      scenario: {
        '1:reviewer': { say: 'Other findings\n1. [bug] the total is wrong\n\nBlocking: 0' },
        '3:reviewer:2': { say: 'Ledger\n- L1: closed: the new test passes\n\nBlocking: 0' },
      },
    });
    const result = await project.run({ env });
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.deepEqual(rolesOf(project, '3'), ['builder', 'reviewer', 'fixer', 'reviewer'], `${project.output.join('\n')}\n${readFileSync(join(project.root, '.claude', 'factory', 'ledger.md'), 'utf8')}`);
    assert.match(project.calls().find((call) => String(call.bucket) === '3' && call.role === 'fixer').prompt, /the total is wrong/);
    assert.match(readFileSync(join(project.root, '.claude', 'factory', 'ledger.md'), 'utf8'), /\| L1 \| 1 \| bug \| closed in bucket 3 \|/);
  });
});

describe('one finding in two wordings', () => {
  const listed = (...lines) => {
    const state = {};
    lines.forEach((line, index) => updateLedger(state, { bucket: String(index + 1), leftBugs: [line] }));
    return state.ledger.items.length;
  };

  it('is listed once', () => {
    assert.equal(listed('src/a.ts:4 the total of the basket ignores the discount', 'src/a.ts:9 the total of the basket still ignores the discount'), 1);
  });

  it('stays two when the file, the code named or the words differ', () => {
    assert.equal(listed('src/a.ts the total ignores the discount', 'src/b.ts the total ignores the discount'), 2);
    assert.equal(listed('src/a.ts `price` has no null check before the total', 'src/a.ts `name` has no null check before the total'), 2);
    assert.equal(listed('src/a.ts the total ignores the discount', 'src/a.ts the list is not sorted by date'), 2);
  });
});

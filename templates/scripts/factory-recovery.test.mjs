import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recoverFromStop, recoveryFor, restoreDependencies } from './factory-run.mjs';

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});
const tempRoot = (files = []) => {
  const root = mkdtempSync(join(tmpdir(), 'factory-recovery-'));
  roots.push(root);
  mkdirSync(join(root, '.claude', 'factory'), { recursive: true });
  for (const file of files) writeFileSync(join(root, file), '{}');
  return root;
};
const fakeRun = (status = 0, stderr = '') => {
  const calls = [];
  const run = (program, args, options) => {
    calls.push({ program, args, cwd: options.cwd });
    return { status, stderr };
  };
  return { run, calls };
};

// The two stops of the main-view experiment that a person had to answer, word for word.
const ARM2_FIRST = 'Bucket 3: the builder is blocked: npm test cannot run because node_modules lacks @vitest/runner and @vitest/expect; may I reinstall dependencies (npm install)?';
const ARM2_SECOND = 'Bucket 3: the builder is blocked: npm test fails with missing @vitest/runner and @vitest/expect; reinstall the dependencies';

describe('which stops are repaired', () => {
  it('repairs the two real "reinstall the dependencies" questions', () => {
    assert.equal(recoveryFor(ARM2_FIRST)?.name, 'dependencies');
    assert.equal(recoveryFor(ARM2_SECOND)?.name, 'dependencies');
  });
  it('repairs a builder that only asks whether it may run a project command', () => {
    assert.equal(recoveryFor('Bucket 2: the builder is blocked: may I run npm test again after the change?')?.name, 'command-permission');
    assert.equal(recoveryFor('Bucket 4: the builder is blocked: is it ok to start the dev server for the e2e run?')?.name, 'command-permission');
  });
  it('runs a worker again that left out its handoff or the review line', () => {
    for (const reason of ['Bucket 1: the worker finished without writing its handoff file (x.md).', 'Bucket 2: the reviewer\'s report has no "Blocking: <number>" line', 'Bucket 2: the review could not be recorded.']) {
      assert.equal(recoveryFor(reason)?.name, 'worker-retry', reason);
    }
  });
  it('never repairs what only a person decides', () => {
    for (const reason of [
      'Bucket 2: the builder is blocked: should I use a modal or a page for the sort sheet?',
      'Bucket 2: the builder is blocked: spec conflict: the README says dark, the images show light',
      'Bucket 5: the builder is blocked: which colour should the CTA be?',
      'Bucket 2: the reviewer found a conflict between the written spec and the design, which only you can decide.',
      'Run budget reached: $20.00 spent of $20.00.',
      'Bucket 1: bucket branch main is a protected branch name.',
      'Sources: the plan names a Figma file, but the FIGMA_TOKEN environment variable is not set.',
      'Bucket 3: still failing after 3 fix rounds: the table header is wrong',
      '',
      undefined,
    ]) {
      assert.equal(recoveryFor(reason), null, String(reason));
    }
  });
});

describe('restoreDependencies', () => {
  it('uses the lockfile the project has, and never an install that could change it', () => {
    for (const [lock, program, args] of [['package-lock.json', 'npm', ['ci']], ['pnpm-lock.yaml', 'pnpm', ['install', '--frozen-lockfile']], ['yarn.lock', 'yarn', ['install', '--frozen-lockfile']], ['bun.lockb', 'bun', ['install', '--frozen-lockfile']]]) {
      const root = tempRoot([lock]);
      const { run, calls } = fakeRun();
      const result = restoreDependencies(root, { run });
      assert.equal(result.ok, true);
      assert.deepEqual(calls, [{ program, args, cwd: root }]);
      assert.match(result.note, new RegExp(lock.replace('.', '\\.')));
    }
  });
  it('refuses without a lockfile and reports a failing install with its last lines', () => {
    assert.equal(restoreDependencies(tempRoot(), { run: fakeRun().run }).ok, false);
    const failed = restoreDependencies(tempRoot(['package-lock.json']), { run: fakeRun(1, 'npm error code E401\nnpm error Unable to authenticate').run });
    assert.equal(failed.ok, false);
    assert.match(failed.note, /npm ci failed \(exit 1\): npm error code E401 npm error Unable to authenticate/);
  });
});

describe('recoverFromStop', () => {
  const stopped = (root, reason) => {
    writeFileSync(join(root, '.claude', 'factory', 'report.md'), `# Factory stopped\n\nReason: ${reason}\n`);
    return { status: 'stopped', reason };
  };

  it('restores the dependencies, answers the builder, moves the report aside, logs it, and says the run starts again', async () => {
    const root = tempRoot(['package-lock.json']);
    const said = [];
    const { run, calls } = fakeRun();
    const again = await recoverFromStop({ root, out: (line) => said.push(line), result: stopped(root, ARM2_FIRST), use: new Map(), run });
    assert.equal(again, true);
    assert.equal(calls.length, 1);
    const answer = readFileSync(join(root, '.claude', 'factory', 'answers', '3.md'), 'utf8');
    assert.match(answer, /dependencies were restored from package-lock\.json/i);
    assert.match(answer, /as often as you need/);
    assert.equal(existsSync(join(root, '.claude', 'factory', 'report.md')), false);
    assert.match(readFileSync(join(root, '.claude', 'factory', 'report.recovered.md'), 'utf8'), /Reason: Bucket 3/);
    const log = JSON.parse(readFileSync(join(root, '.claude', 'factory', 'recoveries.jsonl'), 'utf8').trim());
    assert.equal(log.fix, 'dependencies');
    assert.match(log.reason, /^Bucket 3: the builder is blocked/);
    assert.match(said.join('\n'), /Recovered \(dependencies\): the dependencies were restored from package-lock\.json.*starts again from its saved state/);
  });
  it('answers a permission question with a yes for commands only, and installs nothing', async () => {
    const root = tempRoot(['package-lock.json']);
    const { run, calls } = fakeRun();
    assert.equal(await recoverFromStop({ root, out: () => {}, result: stopped(root, 'Bucket 2: the builder is blocked: may I run npm test again?'), use: new Map(), run }), true);
    assert.equal(calls.length, 0);
    const answer = readFileSync(join(root, '.claude', 'factory', 'answers', '2.md'), 'utf8');
    assert.match(answer, /Do not install or upgrade packages yourself, and do not use git/);
  });
  it('leaves a stop it does not know, and a stop where the repair fails, exactly as it was', async () => {
    const root = tempRoot();
    const said = [];
    assert.equal(await recoverFromStop({ root, out: (line) => said.push(line), result: stopped(root, 'Bucket 2: the builder is blocked: which colour?'), use: new Map(), run: fakeRun().run }), false);
    assert.equal(existsSync(join(root, '.claude', 'factory', 'report.md')), true);
    const broken = tempRoot(['package-lock.json']);
    assert.equal(await recoverFromStop({ root: broken, out: (line) => said.push(line), result: stopped(broken, ARM2_FIRST), use: new Map(), run: fakeRun(1, 'boom').run }), false);
    assert.equal(existsSync(join(broken, '.claude', 'factory', 'report.md')), true, 'the stop report stays');
    assert.equal(existsSync(join(broken, '.claude', 'factory', 'answers')), false, 'no answer is written for a repair that failed');
    assert.match(said.join('\n'), /The run stays stopped: recovery "dependencies" did not work \(npm ci failed \(exit 1\): boom\)/);
  });
  it('stops for good when the same stop comes back after its repair, and after four repairs in all', async () => {
    const root = tempRoot(['package-lock.json']);
    const said = [];
    const use = new Map();
    const { run } = fakeRun();
    assert.equal(await recoverFromStop({ root, out: (line) => said.push(line), result: stopped(root, ARM2_FIRST), use, run }), true);
    assert.equal(await recoverFromStop({ root, out: (line) => said.push(line), result: stopped(root, ARM2_SECOND), use, run }), false);
    assert.match(said.at(-1), /No further recovery: "dependencies" was already tried 1 time\(s\)/);
    const busy = new Map([['worker-retry', 1], ['command-permission', 1], ['dependencies', 1], ['other', 1]]);
    assert.equal(await recoverFromStop({ root, out: (line) => said.push(line), result: stopped(root, 'Bucket 1: the worker finished without writing its handoff file (x).'), use: busy, run }), false);
  });
});

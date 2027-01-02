// What verify makes of a check that never really ran: a command missing at the baseline, or a machine that ran out of
// something. Run: node --test factory-guard-verify-machine.test.mjs
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { failedAtBaseline, missingProgram, recordBaseline, runPlaywright, verifyBucket } from './factory-guard.mjs';

const folders = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function project(...lines) {
  const root = mkdtempSync(join(tmpdir(), 'factory-machine-'));
  folders.push(root);
  writeFileSync(join(root, 'AGENTS.md'), `## Commands\n\n\`\`\`\n${lines.join('\n')}\n\`\`\`\n`);
  return root;
}

describe('what a baseline entry excuses', () => {
  it('only a check that really ran and failed', () => {
    assert.equal(failedAtBaseline({ exit: 1 }), true);
    for (const saved of [undefined, { exit: 0 }, { exit: 127, cannotRun: true }, { exit: 1, machine: 'ENOSPC' }]) {
      assert.equal(failedAtBaseline(saved), false);
    }
  });
});

describe('a command that was missing at the baseline', () => {
  it('is not excused as failing before the run', () => {
    const root = project('pnpm lint   # lint');
    const run = () => ({ status: 9009, stderr: "'pnpm' is not recognized as an internal or external command\n" });
    recordBaseline(root, { run });
    const { ok, results } = verifyBucket(root, '1', { run });
    assert.equal(results[0].preExisting, false);
    assert.equal(ok, false);
  });
});

describe('a program the shell cannot find', () => {
  it('is named as a setup problem, not only as a failed check', () => {
    for (const stderr of ["'pnpm' is not recognized as an internal or external command,\n", 'bash: line 1: pnpm: command not found\n', 'sh: 1: pnpm: not found\n']) {
      const root = project('pnpm lint   # lint');
      const { ok, results, evidence } = verifyBucket(root, '1', { run: () => ({ status: 1, stderr }) });
      assert.equal(ok, false);
      assert.equal(results[0].missing, 'pnpm');
      assert.match(readFileSync(evidence, 'utf8'), /the program `pnpm` was not found, so the check never ran/);
    }
  });

  it('is not claimed for another program the check calls, or for a script path', () => {
    assert.equal(missingProgram('pnpm lint', 1, "'eslint' is not recognized as an internal or external command\n"), null);
    assert.equal(missingProgram('./check.sh', 127, './check.sh: not found\n'), null);
    assert.equal(missingProgram('pnpm test', 1, 'file pnpm-lock.yaml: not found\n'), null);
  });
});

describe('the time a check gets', () => {
  it('is longer for e2e, and running out of it is named', () => {
    const root = project('npm test   # test', 'npm run e2e   # e2e');
    const limits = {};
    const run = (command, { timeoutMs }) => {
      limits[command] = timeoutMs;
      return command === 'npm test' ? { status: 0 } : { status: null, error: { code: 'ETIMEDOUT' } };
    };
    const { ok, evidence } = verifyBucket(root, '1', { e2e: true, run });
    assert.deepEqual(limits, { 'npm test': 600000, 'npm run e2e': 7200000 });
    assert.equal(ok, false);
    assert.match(readFileSync(evidence, 'utf8'), /## e2e: FAILS \(exit 1\): stopped at the time limit of 120 minutes, before it finished/);
  });
});

describe('the browser workers of the e2e command', () => {
  function ran(freeGigabytes, settings, others = []) {
    const root = project('npm run e2e   # e2e');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { e2e: 'playwright test' } }));
    if (settings) {
      mkdirSync(join(root, '.claude'));
      writeFileSync(join(root, '.claude', 'orchestrator.json'), JSON.stringify(settings));
    }
    const commands = [];
    const run = (command) => {
      commands.push(command);
      return { status: 0 };
    };
    const e2eRunsDir = join(root, 'runs');
    mkdirSync(e2eRunsDir);
    for (const pid of others) writeFileSync(join(e2eRunsDir, String(pid)), '');
    verifyBucket(root, '1', { e2e: true, run, freeBytes: freeGigabytes * 2 ** 30, e2eRunsDir });
    return commands.at(-1);
  }

  it('are shared with another run that is testing now, and not with one that is gone', () => {
    // The parent of this process is alive and is not this process; no process has the second id.
    assert.equal(ran(20, undefined, [process.ppid]), 'npm run e2e -- --workers=4');
    assert.equal(ran(20, undefined, [2 ** 30]), 'npm run e2e -- --workers=8');
  });

  it('cap a playwright run started by hand, keeping its arguments and a smaller number it asked for', () => {
    const root = project('npm run e2e   # e2e');
    mkdirSync(join(root, 'node_modules', '@playwright', 'test'), { recursive: true });
    writeFileSync(join(root, 'node_modules', '@playwright', 'test', 'cli.js'), '');
    const e2eRunsDir = join(root, 'runs');
    const started = (args) => {
      let seen;
      const run = (command, argv) => {
        seen = argv.slice(1);
        return { status: 3 };
      };
      assert.equal(runPlaywright(root, args, { run, freeBytes: 9 * 2 ** 30, e2eRunsDir }), 3);
      return seen;
    };
    assert.deepEqual(started(['a.spec.ts', '--last-failed']), ['test', 'a.spec.ts', '--last-failed', '--workers=6']);
    for (const asked of [['--workers=8'], ['--workers', '8'], ['-j', '8'], ['-j8']]) assert.deepEqual(started(asked), ['test', '--workers=6']);
    assert.deepEqual(started(['--workers=2']), ['test', '--workers=2']);
    assert.deepEqual(readdirSync(e2eRunsDir), []);
  });

  it('are not started in a project without Playwright', () => {
    const root = project('maestro test   # e2e');
    const run = () => assert.fail('nothing to start');
    assert.equal(runPlaywright(root, [], { run, e2eRunsDir: join(root, 'runs') }), 1);
  });

  it('fit the free memory, from 2 to 8, keeping 3 GB for the rest of the machine', () => {
    for (const [free, workers] of [[0.5, 2], [5.5, 2], [7, 4], [9, 6], [20, 8]]) {
      assert.equal(ran(free), `npm run e2e -- --workers=${workers}`);
    }
  });

  it('are the number the project sets', () => {
    assert.equal(ran(20, { limits: { e2eWorkers: 4 } }), 'npm run e2e -- --workers=4');
  });
});

describe('a machine that ran out of something', () => {
  const emfile = { status: 1, stderr: 'Error: EMFILE: too many open files, watch\n' };

  it('runs the e2e command once more and reports it as flaky when it then passes', () => {
    const root = project('npm run e2e   # e2e');
    let calls = 0;
    const run = () => (calls++ === 0 ? emfile : { status: 0, stdout: '3 passed\n' });
    const { results } = verifyBucket(root, '1', { e2e: true, run });
    assert.equal(calls, 2);
    assert.equal(results[0].exit, 0);
    assert.equal(results[0].flaky.exit, 1);
  });

  it('still fails, and says which resource ran out', () => {
    const root = project('npm run e2e   # e2e');
    const { ok, results, evidence } = verifyBucket(root, '1', { e2e: true, run: () => emfile });
    assert.equal(ok, false);
    assert.equal(results[0].machine, 'EMFILE');
    assert.match(readFileSync(evidence, 'utf8'), /## e2e: FAILS \(exit 1, tried twice\): it ran out of a system resource \(EMFILE\)/);
  });

  it('does not run an ordinary e2e failure again', () => {
    const root = project('npm run e2e   # e2e');
    let calls = 0;
    const run = () => {
      calls += 1;
      return { status: 1, stdout: 'expected "Save" to be visible\n' };
    };
    const { results } = verifyBucket(root, '1', { e2e: true, run });
    assert.equal(calls, 1);
    assert.equal(results[0].machine, undefined);
  });
});

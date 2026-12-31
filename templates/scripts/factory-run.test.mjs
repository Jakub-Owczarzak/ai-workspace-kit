// Run: node --test factory-run.test.mjs
// The factory driver: the command line, a plain run, what stops it, limits, recovery and resuming.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import {
  intentAnchorText, prFacts, changelogBump, cleanStartFor, handoffSection, loadOrchestratorConfig, missingPlatform,
  parseArgs, verifyBy, blockerKey, supervisorSettings, takeSupervisorNote, redCheck,
} from './factory-run.mjs';
import { canonicalRoot } from './factory-guard.mjs';
import { ENV, roots, git, makeProject } from '../../test-support/factory-run-fixtures.mjs';

describe('command line', () => {
  it('--local runs in local mode this once, without changing the caller environment', () => {
    const env = { FACTORY_MODE: 'pr', OTHER: 'x' };
    const parsed = parseArgs(['--root', 'some/dir', '--local'], env);
    assert.equal(parsed.root, canonicalRoot('some/dir'), 'the folder is spelled the way the file system spells it');
    assert.deepEqual(parsed.env, { FACTORY_MODE: 'local', OTHER: 'x' });
    assert.equal(env.FACTORY_MODE, 'pr', 'the given environment is not changed');
  });

  it('without --local the mode comes from the project and the environment as before', () => {
    const env = { FACTORY_MODE: 'pr' };
    const parsed = parseArgs([], env);
    assert.equal(parsed.env, env);
    assert.equal(parsed.root, canonicalRoot(process.cwd()));
  });
});

describe('MCP servers for a clean-start worker', () => {
  const claudeWorker = (cleanStart, command = ['claude', '-p', 'x', '--allowedTools', 'Read Edit']) => ({ tool: 'claude', command, env: {}, cleanStart });
  const paths = { mcp: 'clean/mcp-builder.json', settings: 'clean/settings.json' };
  const figma = { figma: { type: 'http', url: 'https://mcp.figma.com/mcp' } };

  it('gives a worker only the servers it names, and allows their tools', () => {
    const clean = cleanStartFor(claudeWorker({ mcp: figma }), 'builder', paths);
    assert.deepEqual(JSON.parse(clean.files.mcp), { mcpServers: figma });
    assert.ok(clean.command.includes('--strict-mcp-config'));
    assert.equal(clean.command[clean.command.indexOf('--allowedTools') + 1], 'Read Edit mcp__figma', 'added to the existing allow list');
    assert.deepEqual(clean.mcpServers, ['figma']);
    assert.ok(clean.notes.includes('only the MCP servers figma'));
    assert.ok(clean.notes.includes('claude.ai connectors are off'), 'everything else stays clean');
  });

  it('a worker without an MCP list still gets none, and a command without an allow list gets one for the servers', () => {
    const none = cleanStartFor(claudeWorker(undefined), 'reviewer', paths);
    assert.deepEqual(JSON.parse(none.files.mcp), { mcpServers: {} });
    assert.deepEqual(none.mcpServers, []);
    const bare = cleanStartFor(claudeWorker({ mcp: figma }, ['claude', '-p', 'x']), 'builder', paths);
    assert.equal(bare.command[bare.command.indexOf('--allowedTools') + 1], 'mcp__figma');
  });

  it('accepts an mcp object in the worker file and refuses a malformed one', () => {
    const root = mkdtempSync(join(tmpdir(), 'mcp-config-'));
    roots.push(root);
    mkdirSync(join(root, '.claude'), { recursive: true });
    const write = (cleanStart) => writeFileSync(join(root, '.claude', 'orchestrator.json'), JSON.stringify({ workers: { builder: { tool: 'claude', side: 'paid', command: ['claude', '-p', 'x'], cleanStart } } }));
    write({ mcp: figma });
    assert.deepEqual(loadOrchestratorConfig(root).problems, []);
    write({ mcp: ['figma'] });
    assert.match(loadOrchestratorConfig(root).problems.join('\n'), /"cleanStart" must be/);
  });
});

describe('commit step: a file that is tracked and git-ignored', () => {
  /** A project that tracks files its .gitignore lists, by name and by folder (round 6: an edited .claude/orchestrator.json). */
  const projectWithIgnoredTracked = (options) => {
    const project = makeProject(options);
    mkdirSync(join(project.root, 'local'));
    writeFileSync(join(project.root, 'local', 'settings.json'), 'committed\n');
    writeFileSync(join(project.root, 'local-notes.txt'), 'committed\n');
    writeFileSync(join(project.root, '.gitignore'), '.claude/factory/\nlocal/\nlocal-notes.txt\nscratch.log\n');
    git(project.root, 'add', '.gitignore');
    git(project.root, 'add', '-f', 'local/settings.json', 'local-notes.txt');
    git(project.root, 'commit', '-q', '-m', 'track ignored files');
    return project;
  };
  const filesOfBucket = (root, id) => git(root, 'show', '--name-only', '--format=', git(root, 'log', '--all', '--format=%H', `--grep=(factory bucket ${id})`)).split('\n').filter(Boolean);

  it('leaves the changed files out of the commit, says so, and goes on with the next bucket', async () => {
    const project = projectWithIgnoredTracked({ scenario: { '1:builder': { writes: { '1.txt': 'built 1', 'local/settings.json': 'edited\n', 'local-notes.txt': 'edited\n', 'scratch.log': 'noise' } } } });
    const result = await project.run();
    assert.equal(result.status, 'done', JSON.stringify(result));
    for (const id of [1, 2]) {
      const files = filesOfBucket(project.root, id);
      assert.ok(files.includes(`${id}.txt`), `bucket ${id} committed its file: ${files.join(', ')}`);
      assert.ok(!files.includes('local/settings.json') && !files.includes('local-notes.txt'), `the tracked and ignored files stay out of the commit: ${files.join(', ')}`);
      assert.ok(!files.includes('scratch.log'), 'an ignored untracked file stays out');
    }
    assert.equal(readFileSync(join(project.root, 'local', 'settings.json'), 'utf8'), 'edited\n', 'the local change is kept');
    assert.ok(project.output.some((line) => /local\/settings\.json/.test(line) && /local-notes\.txt/.test(line) && /not committed/.test(line)), project.output.join('\n'));
    const state = JSON.parse(readFileSync(join(project.root, '.claude', 'factory', 'driver-state.json'), 'utf8'));
    assert.ok(prFacts({ root: project.root, state, ids: ['1'] }).gaps.some((line) => /Not committed.*local\/settings\.json/.test(line)), 'the pull request lists it under Known gaps');
  });

  it('starts a run although such a file is already changed, because it will not be committed', async () => {
    const project = projectWithIgnoredTracked({ names: ['Alpha'] });
    writeFileSync(join(project.root, 'local', 'settings.json'), 'edited by hand\n');
    const result = await project.run();
    assert.equal(result.status, 'done', `${JSON.stringify(result)}\n${project.output.join('\n')}`);
    assert.ok(!filesOfBucket(project.root, 1).includes('local/settings.json'));
  });
});

describe('a worker time-out ends the whole process tree', () => {
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const gone = async (pid) => {
    for (let tries = 0; tries < 50 && alive(pid); tries += 1) await pause(100);
    return !alive(pid);
  };
  const pidIn = (project, name) => Number(readFileSync(join(dirname(project.root), 'outside', name), 'utf8'));
  const stopProcess = (pid) => {
    try {
      process.kill(pid);
    } catch {
      // Already gone.
    }
  };
  const freePort = () => new Promise((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

  it('stops the children of the worker too, and does not wait for them', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder': { spawnChild: true, sleepMs: 60000 } }, worker: { timeoutSeconds: 4 } });
    const started = Date.now();
    const result = await project.run();
    const child = pidIn(project, 'child.pid');
    try {
      assert.equal(result.status, 'stopped');
      assert.ok(await gone(child), 'the child of the worker is gone');
      assert.ok(Date.now() - started < 20000, 'the run did not wait for the child');
    } finally {
      stopProcess(child);
    }
  });

  it('goes on when a worker ends but its background process still holds the output, and ends that process', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder': { spawnChild: true, leaveRunning: true, sleepMs: 6000 } }, worker: { timeoutSeconds: 120 }, settings: { limits: { handoffQuietSeconds: 6 } } });
    const started = Date.now();
    const result = await project.run();
    const child = pidIn(project, 'child.pid');
    try {
      assert.equal(result.status, 'done', project.output.join('\n'));
      assert.ok(await gone(child), `what the worker left running is gone\n${project.output.join('\n')}`);
      assert.ok(Date.now() - started < 25000, 'the run did not wait for it');
      assert.match(project.output.join('\n'), /ended what the builder worker left running: .*node/i);
    } finally {
      stopProcess(child);
    }
  });

  it('ends a worker that wrote its handoff and then stays silent without ending', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder': { spawnChild: true, sleepAfter: 90000 } }, worker: { timeoutSeconds: 120 }, settings: { limits: { handoffQuietSeconds: 3 } } });
    const started = Date.now();
    const result = await project.run();
    const child = pidIn(project, 'child.pid');
    try {
      assert.equal(result.status, 'done', project.output.join('\n'));
      assert.ok(await gone(child), `what the worker left running is gone\n${project.output.join('\n')}`);
      assert.ok(Date.now() - started < 60000, 'the run did not wait for the time limit');
    } finally {
      stopProcess(child);
    }
  });

  it('frees a listed port from a process left behind by the worker', async () => {
    const port = await freePort();
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder': { orphanServer: port, sleepMs: 60000 } }, worker: { timeoutSeconds: 6 }, settings: { ports: [port] } });
    const result = await project.run();
    const server = pidIn(project, 'server.pid');
    try {
      assert.equal(result.status, 'stopped');
      assert.ok(await gone(server), `the left-over server is gone\n${project.output.join('\n')}`);
      assert.ok(project.output.some((line) => line.includes(String(port)) && /stopped/.test(line)), project.output.join('\n'));
    } finally {
      stopProcess(server);
    }
  });

  it('leaves a process that held a listed port before the worker started, and names it', async () => {
    const port = await freePort();
    const own = spawn(process.execPath, ['-e', `require('node:net').createServer().listen(${port}, '127.0.0.1', () => console.log('up')); setTimeout(() => process.exit(), 60000);`], { stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      await new Promise((resolve) => own.stdout.once('data', resolve));
      await pause(2500);
      const project = makeProject({ names: ['Alpha'], scenario: { '1:builder': { sleepMs: 60000 } }, worker: { timeoutSeconds: 3 }, settings: { ports: [port] } });
      await project.run();
      assert.ok(alive(own.pid), 'a process the worker did not start is not stopped');
      assert.ok(project.output.some((line) => line.includes(String(port)) && line.includes(String(own.pid)) && /not stopped/.test(line)), project.output.join('\n'));
    } finally {
      own.kill();
    }
  });

  it('refuses a port list that is not a list of port numbers', () => {
    const project = makeProject({ settings: { ports: ['4174'] } });
    assert.match(loadOrchestratorConfig(project.root).problems.join('\n'), /"ports" must be/);
  });
});

describe('the red check of a test-first bucket', () => {
  // The "test command" here passes on a project without the test, and runs the test when there is one.
  const RUN = "const fs = require('node:fs'); if (fs.existsSync('tests/wanted.txt') && !fs.existsSync(fs.readFileSync('tests/wanted.txt', 'utf8').trim())) process.exit(1);";
  const check = async (wanted, command = 'node run.cjs') => {
    const project = makeProject({ names: ['Alpha'] });
    writeFileSync(join(project.root, 'run.cjs'), RUN);
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '-m', 'runner');
    mkdirSync(join(project.root, 'tests'), { recursive: true });
    writeFileSync(join(project.root, 'tests', 'wanted.txt'), wanted);
    writeFileSync(join(project.root, 'new.txt'), 'the change');
    const result = await redCheck({ root: project.root, base: git(project.root, 'rev-parse', 'HEAD'), files: ['tests/wanted.txt'], command, timeoutSeconds: 30 });
    assert.equal(git(project.root, 'worktree', 'list').split('\n').length, 1, 'the copy is gone');
    assert.ok(existsSync(join(project.root, 'new.txt')), 'the working tree is not touched');
    return result;
  };

  it('is red when the new test fails on the old code', async () => {
    assert.equal((await check('new.txt')).state, 'red');
  });

  it('is green when the new test passes on the old code too', async () => {
    assert.equal((await check('check.mjs')).state, 'green');
  });

  it('claims nothing when the old code fails without the new test', async () => {
    assert.equal((await check('new.txt', 'node missing.cjs')).state, 'unknown');
  });
});

describe('a start after a stop', () => {
  const factoryFile = (project, name) => join(project.root, '.claude', 'factory', name);
  const STAMP = /\d{4}-\d\d-\d\d \d\d:\d\d:\d\d local, \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ UTC/;

  it('says when and why the run stopped last, and clears the old stop reports', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { exit: 1 } } });
    assert.equal((await project.run()).status, 'stopped');
    const stopLine = project.output.findIndex((line) => line.startsWith('Stopped: '));
    assert.match(project.output.slice(stopLine).join('\n'), STAMP, 'the stop is shown with local and UTC time');
    assert.match(readFileSync(factoryFile(project, 'report.md'), 'utf8'), /^Time: \d{4}-\d\d-\d\dT[\d:.]+Z \(local \d{4}-\d\d-\d\d \d\d:\d\d:\d\d\)$/m);
    writeFileSync(factoryFile(project, 'report.recovered.md'), '# Factory stopped\n\nTime: 2000-01-01T00:00:00.000Z\nReason: a much older stop\n');
    writeFileSync(factoryFile(project, 'report.stale.md'), '# Factory stopped\n\nReason: older still\n');
    const before = project.output.length;
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
    const said = project.output.slice(before).find((line) => line.startsWith('The last stop'));
    assert.match(said ?? '', STAMP);
    assert.match(said ?? '', /Bucket 1: /);
    assert.ok(!(said ?? '').includes('much older'), 'the newest stop is the one named');
    assert.equal(existsSync(factoryFile(project, 'report.md')), false);
    assert.equal(existsSync(factoryFile(project, 'report.recovered.md')), false, 'a left-over recovery report is removed');
    assert.match(readFileSync(factoryFile(project, 'report.stale.md'), 'utf8'), /Reason: Bucket 1: /, 'the report of the last stop is kept as stale');
  });
});

describe('what every worker is told of the plan', () => {
  it('reads the Intent Anchor section of a plan, and nothing when there is none', () => {
    const plan = '# Plan: x\n\n## Intent Anchor\n\nApproved.\n\n**Design source:** Figma file `abc123`.\n\n## Bucket map\n\n| 1 | A | b | todo |\n';
    assert.equal(intentAnchorText(plan), '## Intent Anchor\n\nApproved.\n\n**Design source:** Figma file `abc123`.');
    assert.equal(intentAnchorText('# Plan: y\n\nno anchor here\n'), '');
  });

  it('puts the Intent Anchor into the prompt of the builder, the fixer and the reviewer, before the bucket (seen live: a worker asked for a file key the plan already held)', async () => {
    const project = makeProject({ names: ['Alpha'], review: {}, scenario: { '1:reviewer:1': { say: 'Blocking findings\n1. `1.txt:1` is wrong. Why: x.\n\nBlocking: 1' } } });
    const plan = readFileSync(join(project.root, 'PLAN.md'), 'utf8').replace('**Goal:** Build the demo.', '**Goal:** Build the demo.\n\n**Design source:** Figma file `KEY123456789012345678`.');
    writeFileSync(join(project.root, 'PLAN.md'), plan);
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '--amend', '--no-edit');
    const result = await project.run({ env: { ...ENV, REVIEW_MODE: 'advisory' } });
    assert.equal(result.status, 'done', JSON.stringify(result));
    for (const role of ['builder', 'reviewer', 'fixer']) {
      const call = project.calls().find((item) => item.role === role);
      assert.ok(call, `a ${role} call exists`);
      assert.match(call.prompt, /## Intent Anchor[\s\S]*Figma file `KEY123456789012345678`[\s\S]*### ?Bucket 1|\*\*Bucket 1: Alpha\*\*/, `the ${role} prompt carries the anchor before its bucket`);
      assert.ok(call.prompt.indexOf('KEY123456789012345678') < call.prompt.indexOf('Done when: file 1.txt exists'), `${role}: anchor before bucket`);
    }
  });

  it('tells the reviewer that an item it cannot check with its tools is an unverified nit, not a blocking finding', async () => {
    const project = makeProject({ names: ['Alpha'], review: {} });
    const plan = readFileSync(join(project.root, 'PLAN.md'), 'utf8').replace('- TDD: no', '- Verify by: `node check.mjs`; the page matches the Figma frame `1:2`.\n- TDD: no');
    writeFileSync(join(project.root, 'PLAN.md'), plan);
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '--amend', '--no-edit');
    const result = await project.run({ env: { ...ENV, REVIEW_MODE: 'advisory' } });
    assert.equal(result.status, 'done', JSON.stringify(result));
    const reviewer = project.calls().find((call) => call.role === 'reviewer');
    assert.match(reviewer.prompt, /cannot check with the tools you have \(a visual comparison, a screenshot, a real device or browser\)[\s\S]*\[nit\] marked "unverified"/);
  });
});

describe('reporting', () => {
  it('reads handoff sections and the Changelog line of a bucket', () => {
    const handoff = 'Changed: a.js\nRan: npm test: 3 failed\n- npm test: 3 passed\nDone when:\n- x: done\nNotes: none\nStatus: done\n';
    assert.deepEqual(handoffSection(handoff, 'Ran'), ['npm test: 3 failed', 'npm test: 3 passed']);
    assert.deepEqual(handoffSection(handoff, 'Notes'), ['none']);
    assert.deepEqual(handoffSection('nothing', 'Ran'), []);
    assert.equal(changelogBump('- Goal: x\n- Changelog: minor\n'), 'minor');
    assert.equal(changelogBump('- Goal: x'), null);
  });

  it('shows the preflight notes once, and keeps files the baseline checks left untracked out of the commit and in the summary', async () => {
    const project = makeProject({ names: ['Alpha'] });
    writeFileSync(join(project.root, 'AGENTS.md'), '# Demo\n\n## Commands\n\n```\nnode check.mjs && node -e "require(\'fs\').writeFileSync(\'build.out\', \'x\')"   # test\n```\n');
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '--amend', '--no-edit');
    writeFileSync(join(project.root, 'PLAN.md'), `${readFileSync(join(project.root, 'PLAN.md'), 'utf8')}\nA note.\n`);
    const result = await project.run();
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(project.output.filter((line) => /^note: PLAN\.md has uncommitted changes/.test(line)).length, 1, 'the preflight note is shown once');
    assert.doesNotMatch(git(project.root, 'show', '--name-only', '--format=', 'HEAD'), /build\.out/, 'not committed');
    assert.match(readFileSync(join(project.root, '.claude', 'factory', 'summary.md'), 'utf8'), /Untracked before the run and not committed: build\.out/);
  });

  it('keeps a file that appeared between two starts, with no bucket in progress, out of the next bucket', async () => {
    const project = makeProject({ names: ['Alpha', 'Beta'] });
    const planPath = join(project.root, 'PLAN.md');
    const full = readFileSync(planPath, 'utf8');
    const row = '| 2 | Beta | Beta file | todo |\n';
    const second = full.indexOf('**Bucket 2:');
    writeFileSync(planPath, full.slice(0, second).replace(row, ''));
    git(project.root, 'commit', '-q', '-a', '--amend', '--no-edit');
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
    writeFileSync(join(project.root, 'old-plan.md'), 'kept by the owner\n');
    const added = readFileSync(planPath, 'utf8').replace('\n## Current bucket', `${row}\n## Current bucket`);
    writeFileSync(planPath, `${added}\n${full.slice(second)}`);
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.equal(git(project.root, 'log', '--format=%s', '-1'), 'Beta (factory bucket 2)');
    assert.doesNotMatch(git(project.root, 'show', '--name-only', '--format=', 'HEAD'), /old-plan\.md/, 'not committed');
    assert.match(readFileSync(join(project.root, '.claude', 'factory', 'summary.md'), 'utf8'), /Untracked before the run and not committed: old-plan\.md/);
  });
});

describe('Verify by and the end-to-end test', () => {
  // A fake e2e command: NO_BROWSER makes it fail like a missing Playwright browser, E2E_FAIL like a real failure; otherwise
  // it writes one screenshot into e2e-out/ (not git-ignored here, so the script must keep it out of the commit itself).
  const E2E = "import { existsSync, mkdirSync, writeFileSync } from 'node:fs';\nif (existsSync('NO_BROWSER')) { console.error(\"browserType.launch: Executable doesn't exist at C:\\\\pw\\\\chromium\\\\chrome.exe\"); process.exit(1); }\nif (existsSync('E2E_FAIL')) { console.error('e2e: the welcome card is missing'); process.exit(1); }\nmkdirSync('e2e-out', { recursive: true });\nwriteFileSync('e2e-out/home.png', 'png');\n";
  const VERIFY = "import { existsSync } from 'node:fs';\nif (existsSync('VFAIL')) { console.error('verify: VFAIL present'); process.exit(1); }\n";
  const E2E_ENV = { ...ENV, TEST_E2E: 'browser' };
  const extend = (project, { verifyLine = null, e2e = false } = {}) => {
    let plan = readFileSync(join(project.root, 'PLAN.md'), 'utf8');
    plan = plan.replace('- Done when: file 1.txt exists (Alpha).', `- Done when: file 1.txt exists (Alpha).${verifyLine ? `\n- Verify by: ${verifyLine}` : ''}${e2e ? '\n- E2E: yes' : ''}`);
    writeFileSync(join(project.root, 'PLAN.md'), plan);
    writeFileSync(join(project.root, 'AGENTS.md'), '# Demo\n\n## Commands\n\n```\nnode check.mjs   # test\nnode e2e.mjs   # e2e\n```\n');
    writeFileSync(join(project.root, 'e2e.mjs'), E2E);
    writeFileSync(join(project.root, 'verify.mjs'), VERIFY);
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '--amend', '--no-edit');
    return project;
  };
  const report = (project) => readFileSync(join(project.root, '.claude', 'factory', 'report.md'), 'utf8');

  it('reads only runnable commands from Verify by, also in the bold form, and nothing when there is no such line', () => {
    assert.deepEqual(verifyBy('- Verify by: `npm run e2e`, open `src/App.tsx`, `./check.sh` and look at the card'), { line: '`npm run e2e`, open `src/App.tsx`, `./check.sh` and look at the card', commands: ['npm run e2e', './check.sh'] });
    assert.deepEqual(verifyBy('- **Verify by:** `node verify.mjs`').commands, ['node verify.mjs']);
    assert.deepEqual(verifyBy('**Verify by**\n- `npm run test` passes\n- open Settings and see the switch\n\n**Notes**\n- `npm run nope`'), { line: '`npm run test` passes; open Settings and see the switch', commands: ['npm run test'] });
    assert.deepEqual(verifyBy('- Done when: x'), { line: '', commands: [] });
  });

  it('knows the usual "platform missing" messages and nothing else', () => {
    assert.match(missingPlatform("browserType.launch: Executable doesn't exist at /x/chrome"), /Playwright browser/);
    assert.match(missingPlatform('adb: error: no devices/emulators found'), /Android/);
    assert.equal(missingPlatform('Expected "Welcome" but got "Hello"'), null);
  });

  it('runs the commands of the Verify by line like a check (a failure goes to a fixer) and leaves a backticked file name alone', async () => {
    const project = extend(makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { writes: { VFAIL: 'x', '1.txt': 'built 1' } }, '1:fixer:1': { removes: ['VFAIL'] } } }), { verifyLine: '`node verify.mjs`, then open `1.txt` and read it' });
    const result = await project.run();
    assert.equal(result.status, 'done', JSON.stringify(result));
    const fixer = project.calls().find((call) => call.role === 'fixer');
    assert.ok(fixer, 'the failing Verify by command went to a fixer');
    assert.match(fixer.prompt, /node verify\.mjs \(from "Verify by"\)/);
    assert.match(fixer.prompt, /verify: VFAIL present/);
  });

  it('gives the reviewer the prose of Verify by as a checklist and says which commands already passed', async () => {
    const project = extend(makeProject({ names: ['Alpha'], review: {} }), { verifyLine: '`node verify.mjs` and the greeting reads well' });
    const result = await project.run({ env: { ...ENV, REVIEW_MODE: 'advisory' } });
    assert.equal(result.status, 'done', JSON.stringify(result));
    const reviewer = project.calls().find((call) => call.role === 'reviewer');
    assert.match(reviewer.prompt, /"Verify by" line: `node verify\.mjs` and the greeting reads well/);
    assert.match(reviewer.prompt, /they passed: `node verify\.mjs`/);
    assert.match(reviewer.prompt, /what the product does .* not met is a blocking finding/);
    assert.match(reviewer.prompt, /what the builder had to show or report .* \[nit\] marked "unverified", not as a blocking finding/);
  });

  it('keeps and publishes only the screenshots the plan names, and all of them when it names none', async () => {
    const two = "import { mkdirSync, writeFileSync } from 'node:fs';\nmkdirSync('e2e-out', { recursive: true });\nwriteFileSync('e2e-out/table-a.png', 'png');\nwriteFileSync('e2e-out/other-b.png', 'png');\n";
    const scoped = extend(makeProject({ names: ['Alpha'], review: {} }), { e2e: true });
    writeFileSync(join(scoped.root, 'e2e.mjs'), two);
    writeFileSync(join(scoped.root, 'PLAN.md'), readFileSync(join(scoped.root, 'PLAN.md'), 'utf8').replace('- E2E: yes', '- E2E: yes\n- Screenshots: table-*'));
    git(scoped.root, 'add', '-A');
    git(scoped.root, 'commit', '-q', '--amend', '--no-edit');
    const result = await scoped.run({ env: { ...E2E_ENV, REVIEW_MODE: 'advisory' } });
    assert.equal(result.status, 'done', JSON.stringify(result));
    const shots = join(scoped.root, '.claude', 'factory', 'shots', '1');
    assert.ok(existsSync(join(shots, 'table-a.png')), 'the named screenshot is kept');
    assert.ok(!existsSync(join(shots, 'other-b.png')), 'a screenshot the plan does not name is left out');

    const all = extend(makeProject({ names: ['Alpha'], review: {} }), { e2e: true });
    writeFileSync(join(all.root, 'e2e.mjs'), two);
    git(all.root, 'add', '-A');
    git(all.root, 'commit', '-q', '--amend', '--no-edit');
    assert.equal((await all.run({ env: { ...E2E_ENV, REVIEW_MODE: 'advisory' } })).status, 'done');
    assert.ok(existsSync(join(all.root, '.claude', 'factory', 'shots', '1', 'other-b.png')), 'with no Screenshots line every screenshot is kept');
  });

  it('runs the e2e test after the checks, keeps the screenshots per bucket, shows them to the reviewer and does not commit e2e-out', async () => {
    const project = extend(makeProject({ names: ['Alpha'], review: {} }), { e2e: true });
    const result = await project.run({ env: { ...E2E_ENV, REVIEW_MODE: 'advisory' } });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.ok(existsSync(join(project.root, '.claude', 'factory', 'shots', '1', 'home.png')), 'the screenshot is kept for bucket 1');
    const reviewer = project.calls().find((call) => call.role === 'reviewer');
    assert.match(reviewer.prompt, /Screenshots of the end-to-end test[\s\S]*shots[\\/]1[\\/]home\.png/);
    assert.doesNotMatch(git(project.root, 'ls-files'), /e2e-out/, 'the e2e output folder is not committed');
    assert.match(readFileSync(join(project.root, '.claude', 'factory', 'pr-1.md'), 'utf8'), /End-to-end: `node e2e\.mjs` passed; 1 screenshot/, 'the PR text names the command that really ran');
  });

  it('keeps each picture once across buckets, replaces the older one of a screen that changed, and tells the reviewer', async () => {
    const e2e = "import { existsSync, mkdirSync, writeFileSync } from 'node:fs';\nmkdirSync('e2e-out', { recursive: true });\nwriteFileSync('e2e-out/same.png', 'never changes');\nwriteFileSync('e2e-out/same-again.png', 'never changes');\nwriteFileSync('e2e-out/screen.png', existsSync('2.txt') ? 'after bucket 2' : 'after bucket 1');\n";
    const project = extend(makeProject({ names: ['Alpha', 'Beta'], review: {} }), { e2e: true });
    writeFileSync(join(project.root, 'e2e.mjs'), e2e);
    // `extend` marks only the first bucket for the end-to-end test.
    writeFileSync(join(project.root, 'PLAN.md'), readFileSync(join(project.root, 'PLAN.md'), 'utf8').replace('- Done when: file 2.txt exists (Beta).', '- Done when: file 2.txt exists (Beta).\n- E2E: yes'));
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '--amend', '--no-edit');
    const result = await project.run({ env: { ...E2E_ENV, REVIEW_MODE: 'advisory' } });
    assert.equal(result.status, 'done', project.output.join('\n'));
    const shots = (id, name) => existsSync(join(project.root, '.claude', 'factory', 'shots', id, name));
    assert.ok(shots('1', 'same-again.png') && !shots('1', 'same.png'), 'one picture under two names is kept once');
    assert.ok(shots('2', 'screen.png'), 'the screen bucket 2 changed is kept');
    assert.ok(!shots('2', 'same-again.png') && !shots('2', 'same.png'), 'an unchanged picture is not taken again');
    assert.ok(!shots('1', 'screen.png'), 'the older picture of the changed screen is deleted');
    assert.ok(project.output.some((line) => /Warning: screen\.png has the name of a picture an earlier bucket took .* but shows something else/.test(line)), 'the replacement is announced');
    const reviewer = project.calls().filter((call) => call.role === 'reviewer').at(-1);
    assert.match(reviewer.prompt, /Already photographed, so not listed above: 2 screenshot\(s\) look exactly as an earlier bucket left them/);
    assert.match(readFileSync(join(project.root, '.claude', 'factory', 'pr-2.md'), 'utf8'), /1 screenshot\(s\) \(2 unchanged since earlier buckets are not repeated\)/);
  });

  it('sends a failing e2e test to a fixer with its output', async () => {
    const project = extend(makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { writes: { E2E_FAIL: 'x', '1.txt': 'built 1' } }, '1:fixer:1': { removes: ['E2E_FAIL'] } } }), { e2e: true });
    const result = await project.run({ env: E2E_ENV });
    assert.equal(result.status, 'done', JSON.stringify(result));
    const fixer = project.calls().find((call) => call.role === 'fixer');
    assert.match(fixer.prompt, /the end-to-end test/);
    assert.match(fixer.prompt, /the welcome card is missing/);
  });

  it('stops at once and names a missing browser, without a fixer; the next run checks again and keeps the build', async () => {
    const project = extend(makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { writes: { NO_BROWSER: 'x', '1.txt': 'built 1' } } } }), { e2e: true });
    const first = await project.run({ env: E2E_ENV });
    assert.equal(first.status, 'stopped');
    assert.match(report(project), /a Playwright browser \(npx playwright install\) is missing/);
    assert.ok(!project.calls().some((call) => call.role === 'fixer'), 'no fixer is spent on a missing platform');
    rmSync(join(project.root, 'NO_BROWSER'));
    const second = await project.run({ env: E2E_ENV });
    assert.equal(second.status, 'done', JSON.stringify(second));
    assert.equal(project.calls().filter((call) => call.role === 'builder').length, 1, 'the build was kept');
  });

  it('with tests.e2e off an E2E: yes bucket runs no e2e test', async () => {
    const project = extend(makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { writes: { NO_BROWSER: 'x', '1.txt': 'built 1' } } } }), { e2e: true });
    const result = await project.run();
    assert.equal(result.status, 'done', JSON.stringify(result));
  });
});

describe('a run with fake workers', () => {
  it('builds two buckets on stacked branches, commits each once, updates the plan and never touches main', async () => {
    const project = makeProject();
    const result = await project.run();
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(git(project.root, 'rev-parse', 'main'), project.startCommit);
    assert.equal(git(project.root, 'branch', '--show-current'), 'factory/2-beta');
    assert.equal(git(project.root, 'log', '--format=%s', 'main..factory/2-beta').split('\n').length, 2);
    assert.match(git(project.root, 'log', '--format=%s', '-n', '1', 'factory/1-alpha'), /Alpha/);
    assert.doesNotThrow(() => execFileSync('git', ['merge-base', '--is-ancestor', 'factory/1-alpha', 'factory/2-beta'], { cwd: project.root }));
    assert.match(git(project.root, 'show', 'factory/1-alpha:PLAN.md'), /\| 1 \| Alpha \| Alpha file \| done/);
    assert.match(git(project.root, 'show', 'factory/1-alpha:PLAN.md'), /\| 2 \| Beta \| Beta file \| todo/);
    assert.equal(readFileSync(join(project.root, '2.txt'), 'utf8'), 'built 2');
    assert.equal(git(project.root, 'status', '--porcelain'), '');
    assert.ok(existsSync(join(project.root, '.claude', 'factory', 'handoff', '1.md')));
  });

  it('gives each worker only its own bucket, in a fresh process, with the rules it needs and a small prompt', async () => {
    const project = makeProject();
    await project.run();
    const [first, second] = project.calls();
    // On macOS the temp folder is a symlink (/var is /private/var) and the worker sees the real path: compare without that prefix.
    const plain = (path) => path.replace(/\\/g, '/').replace(/^\/private(?=\/var\/)/, '').toLowerCase();
    assert.equal(plain(first.cwd), plain(project.root));
    assert.match(first.prompt, /Done when: file 1\.txt exists/);
    assert.doesNotMatch(first.prompt, /file 2\.txt exists/);
    assert.match(second.prompt, /Done when: file 2\.txt exists/);
    assert.doesNotMatch(second.prompt, /file 1\.txt exists/);
    assert.match(first.prompt, /You are a builder/);
    assert.match(first.prompt, /node check\.mjs/);
    assert.match(first.prompt, /\.claude[\\/]factory[\\/]handoff[\\/]1\.md/);
    assert.match(first.prompt, /factory\.untrustedText[^\n]*stop/);
    assert.ok(first.promptChars / 4 < 25000, `prompt of about ${Math.round(first.promptChars / 4)} tokens`);
  });

  it('removes a handoff an earlier plan left under the same bucket number, before the builder runs', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { exit: 1 } } });
    const handoff = join(project.root, '.claude', 'factory', 'handoff', '1.md');
    mkdirSync(dirname(handoff), { recursive: true });
    writeFileSync(handoff, 'Status: done\n\nRan: the work of another plan\n');
    assert.equal((await project.run()).status, 'stopped');
    assert.doesNotMatch(existsSync(handoff) ? readFileSync(handoff, 'utf8') : '', /another plan/);
  });

  it('writes one usage record per worker call, tagged with the tool and the side (paid or local)', async () => {
    const project = makeProject();
    await project.run();
    const lines = readFileSync(join(project.root, '.claude', 'factory', 'usage.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(lines.length, 4, 'a builder and a PR text writer per bucket');
    assert.deepEqual(lines.map((line) => [line.role, line.bucket, line.tool, line.side, line.exit]), [['builder', '1', 'fake', 'local', 0], ['writer', '1', 'fake', 'local', 0], ['builder', '2', 'fake', 'local', 0], ['writer', '2', 'fake', 'local', 0]]);
    assert.ok(lines.every((line) => typeof line.seconds === 'number' && line.promptChars > 0 && 'usage' in line));
  });

  it('puts every bucket on one branch with the single layout', async () => {
    const project = makeProject();
    const result = await project.run({ env: { ...ENV, FACTORY_PR_LAYOUT: 'single' } });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(git(project.root, 'branch', '--show-current'), 'factory/demo-plan');
    assert.equal(git(project.root, 'log', '--format=%s', 'main..factory/demo-plan').split('\n').length, 2);
    // One PR text for the one branch, written after its last bucket, covering both.
    assert.equal(project.allCalls().filter((call) => call.role === 'writer').length, 1);
    const text = readFileSync(join(project.root, '.claude', 'factory', 'pr-demo-plan.md'), 'utf8');
    assert.match(text, /Bucket 1: [\s\S]*Bucket 2: /);
  });

  it('writes a PR text per bucket in a stack: the writer\'s prose, then the script\'s own Verification and Known gaps', async () => {
    const prose = '```markdown\n## Add Alpha\n\nAlpha is there now.\n\n### What\'s new\n- Alpha.\n\n### Verification\n- tested everything (invented)\n```';
    const project = makeProject({ scenario: { '1:writer': { say: prose } } });
    const result = await project.run();
    assert.equal(result.status, 'done', JSON.stringify(result));
    const writer = project.allCalls().find((call) => call.role === 'writer' && call.bucket === '1');
    assert.match(writer.prompt, /git diff [0-9a-f]{40}\.\.HEAD/, 'the writer is given the base of its branch');
    assert.match(writer.prompt, /Do not write a Verification, Known gaps/);
    const text = readFileSync(join(project.root, '.claude', 'factory', 'pr-1.md'), 'utf8');
    assert.match(text, /^## Add Alpha\n\nAlpha is there now\./);
    assert.doesNotMatch(text, /invented/, 'a Verification section the writer wrote anyway is dropped');
    assert.match(text, /### Verification\n[\s\S]*The script ran `node check\.mjs` itself after the last change: all passed\./);
    assert.match(text, /e2e not run: tests\.e2e is off\./);
    assert.match(text, /### Known gaps\n- None known\./);
    assert.match(text, /### Token usage/);
    const second = readFileSync(join(project.root, '.claude', 'factory', 'pr-2.md'), 'utf8');
    assert.match(second, /The summary was not written/, 'a writer that prints no title leaves the facts only');
    assert.match(readFileSync(join(project.root, '.claude', 'factory', 'summary.md'), 'utf8'), /PR text: \.claude\/factory\/pr-1\.md/);
  });

  it('a second run writes only the PR texts that are missing, and builds nothing', async () => {
    const project = makeProject();
    assert.equal((await project.run()).status, 'done');
    rmSync(join(project.root, '.claude', 'factory', 'pr-2.md'));
    const state = JSON.parse(readFileSync(join(project.root, '.claude', 'factory', 'driver-state.json'), 'utf8'));
    delete state.buckets['2'].prText;
    writeFileSync(join(project.root, '.claude', 'factory', 'driver-state.json'), JSON.stringify(state));
    const again = await project.run();
    assert.equal(again.status, 'done', JSON.stringify(again));
    assert.ok(existsSync(join(project.root, '.claude', 'factory', 'pr-2.md')));
    assert.deepEqual(project.allCalls().map((call) => `${call.bucket}:${call.role}`), ['1:builder', '1:writer', '2:builder', '2:writer', '2:writer']);
  });

  it('names checks that failed before the run, the nits left and what the reviewer did not check', () => {
    const root = mkdtempSync(join(tmpdir(), 'pr-facts-'));
    roots.push(root);
    const findings = join(root, 'review.md');
    writeFileSync(findings, 'Other findings\n1. [nit] `a.js:1` naming.\n\nNot checked:\n- the phone\n\nBlocking: 0\n');
    const state = { buckets: { 1: { name: 'A', step: 'done', review: { findings, self: false, tool: 'claude' }, preExisting: ['1. [bug] `old.js:2` no label.'] } } };
    const facts = prFacts({ root, state, ids: ['1'], baseline: { commands: { build: { command: 'npm run build', exit: 1, tail: 'line\nError: no dist' } } } });
    assert.ok(facts.gaps.includes('`a.js:1` naming.'.replace(/^/, '[nit] ')));
    assert.ok(facts.gaps.includes('Not checked by the reviewer: the phone'));
    assert.ok(facts.gaps.some((line) => /did not touch \(not fixed\): \[bug\] `old\.js:2`/.test(line)));
    assert.ok(facts.gaps.includes('`npm run build` already failed before this change (exit 1): Error: no dist.'));
    assert.ok(facts.verification.some((line) => /Reviewed by a separate claude worker/.test(line)));
    // A review in two parts: the second part is not one long "Not checked" list.
    writeFileSync(findings, '## Part 1 of 2\n\nNot checked:\n- the phone\n\n## Part 2 of 2\n\nBlocking findings\nNone.\n\nCompared:\n- a.png <-> b.png: same\n\nBlocking: 0\n');
    const split = prFacts({ root, state, ids: ['1'], baseline: { commands: {} } }).gaps.filter((line) => line.startsWith('Not checked'));
    assert.deepEqual(split, ['Not checked by the reviewer: the phone']);
  });
});

describe('what stops the run, with a report and nothing committed', () => {
  const reportOf = (project) => readFileSync(join(project.root, '.claude', 'factory', 'report.md'), 'utf8');

  // Recovery: a stop a script can repair is repaired and the run goes on (RECOVERIES in factory-run.mjs).
  const REINSTALL = 'npm test cannot run because node_modules is broken; may I reinstall dependencies (npm install)?';
  const withLockfile = (project) => {
    writeFileSync(join(project.root, 'package-lock.json'), '{}');
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '--amend', '--no-edit');
  };
  const fakeRestore = () => {
    const calls = [];
    return { calls, run: (program, args, options) => { calls.push({ program, args, cwd: options.cwd }); return { status: 0, stderr: '' }; } };
  };

  it('repairs a builder that asks to reinstall the dependencies and finishes without the owner', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { handoff: 'blocked', question: REINSTALL } } });
    withLockfile(project);
    const restore = fakeRestore();
    const result = await project.run({ recoveryRun: restore.run });
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.deepEqual(restore.calls.map((call) => [call.program, call.args]), [['npm', ['ci']]]);
    const prompts = project.calls().filter((call) => call.role === 'builder').map((call) => call.prompt);
    assert.equal(prompts.length, 2, 'the builder was run again once');
    assert.match(prompts[1], /The user's answers to your earlier questions[\s\S]*restored from package-lock\.json[\s\S]*Do not install or upgrade packages yourself/);
    assert.match(project.output.join('\n'), /Recovered \(dependencies\): the dependencies were restored from package-lock\.json/);
    assert.equal(existsSync(join(project.root, '.claude', 'factory', 'report.md')), false, 'the stop report was moved aside');
    assert.match(readFileSync(join(project.root, '.claude', 'factory', 'recoveries.jsonl'), 'utf8'), /"fix":"dependencies"/);
  });
  it('answers a builder that only asks whether it may run a command, and installs nothing', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { handoff: 'blocked', question: 'may I run npm test again after the change?' } } });
    const restore = fakeRestore();
    const result = await project.run({ recoveryRun: restore.run });
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.equal(restore.calls.length, 0);
    assert.match(project.output.join('\n'), /Recovered \(command-permission\)/);
  });
  it('runs a worker again that finished without its handoff, once', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { handoff: 'none' } } });
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.equal(project.calls().filter((call) => call.role === 'builder').length, 2);
    assert.match(project.output.join('\n'), /Recovered \(worker-retry\)/);
  });
  it('does not answer a product question, and stops when the same stop comes back after its repair', async () => {
    const product = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { handoff: 'blocked', question: 'should I use a modal or a page for the sort sheet?' } } });
    const stopped = await product.run({ recoveryRun: fakeRestore().run });
    assert.equal(stopped.status, 'stopped');
    assert.equal(product.calls().filter((call) => call.role === 'builder').length, 1);
    assert.equal(existsSync(join(product.root, '.claude', 'factory', 'recoveries.jsonl')), false);
    const again = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { handoff: 'blocked', question: REINSTALL }, '1:builder:2': { handoff: 'blocked', question: REINSTALL } } });
    withLockfile(again);
    const restore = fakeRestore();
    const result = await again.run({ recoveryRun: restore.run });
    assert.equal(result.status, 'stopped');
    assert.equal(restore.calls.length, 1, 'the repair is tried once');
    assert.equal(again.calls().filter((call) => call.role === 'builder').length, 2);
    assert.match(again.output.join('\n'), /No further recovery: "dependencies" was already tried 1 time/);
    assert.equal(existsSync(join(again.root, '.claude', 'factory', 'report.md')), true, 'the second stop is reported');
  });

  // The supervisor: a stop the table does not know and that is not the owner's goes to one short worker (supervisorPrompt).
  const withSupervisor = (project) => {
    const config = join(project.root, '.claude', 'orchestrator.json');
    writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, 'utf8')), supervisor: true }));
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '--amend', '--no-edit');
  };
  const supervisorCalls = (project) => project.allCalls().filter((call) => call.role === 'supervisor');
  const FIXED = { handoff: 'none', stdout: ['Status: fixed: removed the stale lock file the first worker left; npm run check passes again'] };

  it('hands a stop it does not know to the supervisor and goes on when it is fixed', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { exit: 3 }, 'supervisor:supervisor:1': FIXED } });
    withSupervisor(project);
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.deepEqual(project.allCalls().filter((call) => call.role !== 'writer').map((call) => call.role), ['builder', 'supervisor', 'builder']);
    assert.match(supervisorCalls(project)[0].prompt, /exit code 3/);
    assert.match(supervisorCalls(project)[0].prompt, /You are the supervisor of an unattended factory run/);
    const text = project.output.join('\n');
    assert.match(text, /Supervisor 1 of any number: looking into/);
    assert.match(text, /Recovered \(supervisor\): removed the stale lock file/);
    const factory = join(project.root, '.claude', 'factory');
    assert.match(readFileSync(join(factory, 'recoveries.jsonl'), 'utf8'), /"fix":"supervisor"/);
    assert.match(readFileSync(join(factory, 'usage.jsonl'), 'utf8'), /"role":"supervisor"/);
    assert.match(readFileSync(join(factory, 'supervisor', 'result-1.md'), 'utf8'), /Verdict: fixed/);
  });
  it('leaves the run stopped, with its diagnosis, when the supervisor cannot fix it', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder': { exit: 3 }, 'supervisor:supervisor:1': { handoff: 'none', stdout: ['Status: not fixed: the e2e port is held by a process outside this run'] } } });
    withSupervisor(project);
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.equal(supervisorCalls(project).length, 1);
    assert.match(project.output.join('\n'), /Supervisor 1: not fixed: the e2e port is held by a process outside this run\. The run stays stopped/);
    assert.match(readFileSync(join(project.root, '.claude', 'factory', 'supervisor', 'result-1.md'), 'utf8'), /Verdict: not fixed/);
    assert.equal(existsSync(join(project.root, '.claude', 'factory', 'report.md')), true, 'the stop report stays');
  });
  it('sends a remedy it may not make to the fixer: the run starts again and the fixer gets the instruction before the review', async () => {
    const instruction = 'take the light shot out of the e2e test (plan rule: no reference, no comparison)';
    const project = makeProject({
      names: ['Alpha'],
      review: {},
      scenario: {
        '1:reviewer:1': { say: 'Looks fine, but there is no number here.' },
        '1:reviewer:2': { say: 'Still no number here.' },
        '1:reviewer:3': { say: 'And still no number.' },
        'supervisor:supervisor:1': { handoff: 'none', stdout: [`Status: send to fixer: ${instruction}`] },
        '1:fixer:1': { writes: { 'note.txt': 'the light shot is out' } },
      },
    });
    withSupervisor(project);
    const result = await project.run({ env: { ...ENV, REVIEW_MODE: 'advisory' } });
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.deepEqual(project.allCalls().filter((call) => call.role !== 'writer').map((call) => call.role), ['builder', 'reviewer', 'reviewer', 'reviewer', 'supervisor', 'fixer', 'reviewer']);
    assert.match(supervisorCalls(project)[0].prompt, /Status: send to fixer:/);
    const fixer = project.allCalls().find((call) => call.role === 'fixer');
    assert.match(fixer.prompt, /take the light shot out of the e2e test/);
    assert.match(fixer.prompt, /Decision policy/);
    const text = project.output.join('\n');
    assert.match(text, /Supervisor 1: sent to the fixer: take the light shot out of the e2e test/);
    assert.match(text, /Bucket 1: the supervisor sent this to the fixer/);
    const factory = join(project.root, '.claude', 'factory');
    assert.match(readFileSync(join(factory, 'supervisor', 'result-1.md'), 'utf8'), /Verdict: send to fixer/);
    assert.match(readFileSync(join(factory, 'recoveries.jsonl'), 'utf8'), /"fix":"supervisor-fixer"/);
    assert.equal(existsSync(join(factory, 'supervisor', 'fixer-note.json')), false, 'the note is taken once');
  });
  it('takes the supervisor\'s note once, and leaves a note for another bucket where it is', () => {
    const project = makeProject({ names: ['Alpha'] });
    const dir = join(project.root, '.claude', 'factory', 'supervisor');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'fixer-note.json');
    writeFileSync(file, JSON.stringify({ bucket: '2', instruction: 'do the thing' }));
    assert.equal(takeSupervisorNote(project.root, '1'), null);
    assert.equal(existsSync(file), true, 'a note for bucket 2 stays when bucket 1 asks');
    assert.equal(takeSupervisorNote(project.root, '2').instruction, 'do the thing');
    assert.equal(existsSync(file), false);
    assert.equal(takeSupervisorNote(project.root, '2'), null);
    writeFileSync(file, JSON.stringify({ bucket: null, instruction: 'any bucket' }));
    assert.equal(takeSupervisorNote(project.root, '7').instruction, 'any bucket');
  });
  it('treats a supervisor that gives no verdict as not fixed', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder': { exit: 3 }, 'supervisor:supervisor:1': { handoff: 'none', stdout: ['I looked around.'] } } });
    withSupervisor(project);
    assert.equal((await project.run()).status, 'stopped');
    assert.match(readFileSync(join(project.root, '.claude', 'factory', 'supervisor', 'result-1.md'), 'utf8'), /Verdict: no verdict/);
  });
  it('never takes a question about what to build, or any stop that is the owner\'s', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { handoff: 'blocked', question: 'which colour should the CTA be?' } } });
    withSupervisor(project);
    assert.equal((await project.run()).status, 'stopped');
    assert.equal(supervisorCalls(project).length, 0);
  });
  it('counts its calls across restarts, and logs a call that did not fix the stop', async () => {
    const NOT_FIXED = { handoff: 'none', stdout: ['Status: not fixed: the port is held'] };
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder': { exit: 3 }, 'supervisor:supervisor:1': NOT_FIXED } });
    withSupervisor(project);
    const env = { ...ENV, FACTORY_SUPERVISOR_CALLS: '1' };
    assert.equal((await project.run({ env })).status, 'stopped');
    assert.match(readFileSync(join(project.root, '.claude', 'factory', 'recoveries.jsonl'), 'utf8'), /"fix":"supervisor-gave-up".*"verdict":"not fixed"/);
    assert.equal((await project.run({ env })).status, 'stopped');
    assert.equal(supervisorCalls(project).length, 1, 'a restart does not give a new call');
    assert.match(project.output.join('\n'), /The supervisor was already called 1 times in this run: the run stays stopped\. .*factory\.supervisorCalls/);
  });
  it('puts back a product file the supervisor wrote, and keeps a copy', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { exit: 3 }, 'supervisor:supervisor:1': { ...FIXED, writes: { 'product.js': 'by the supervisor' } } } });
    withSupervisor(project);
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.equal(existsSync(join(project.root, 'product.js')), false);
    assert.equal(readFileSync(join(project.root, '.claude', 'factory', 'supervisor', 'reverted-1', 'product.js'), 'utf8'), 'by the supervisor');
    assert.match(project.output.join('\n'), /Supervisor 1: put back 1 file\(s\) it may not change \(product\.js\)/);
  });
  const patching = (change, status) => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { exit: 3 } } });
    withSupervisor(project);
    const plan = readFileSync(join(project.root, 'PLAN.md'), 'utf8');
    project.setScenario({ '1:builder:1': { exit: 3 }, 'supervisor:supervisor:1': { handoff: 'none', writes: { 'PLAN.md': change(plan) }, stdout: ['Plan rule: "Done when: file 1.txt exists (Alpha)."', status] } });
    return project;
  };
  it('lets the supervisor correct a technical line of the plan, and shows the change in the report', async () => {
    const project = patching((plan) => plan.replace('- TDD: no\n', '- TDD: no\n- Screenshots: alpha-*\n'), 'Status: patched the plan: added the screenshots filter');
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.match(readFileSync(join(project.root, 'PLAN.md'), 'utf8'), /- Screenshots: alpha-\*/);
    assert.match(readFileSync(join(project.root, '.claude', 'factory', 'supervisor', 'plan-patches.md'), 'utf8'), /\+ - Screenshots: alpha-\*[\s\S]*Done when: file 1\.txt exists \(Alpha\)\.|Done when: file 1\.txt exists \(Alpha\)\.[\s\S]*\+ - Screenshots: alpha-\*/);
    assert.match(project.output.join('\n'), /The supervisor changed lines of PLAN\.md/);
  });
  it('takes back any other change of the plan, and leaves the run stopped', async () => {
    const project = patching((plan) => plan.replace('Goal: build Alpha.', 'Goal: build something easier.'), 'Status: patched the plan: made the goal easier');
    const result = await project.run();
    assert.equal(result.status, 'stopped', project.output.join('\n'));
    assert.match(readFileSync(join(project.root, 'PLAN.md'), 'utf8'), /Goal: build Alpha\./);
    assert.match(project.output.join('\n'), /Supervisor 1: PLAN\.md was put back: it changed lines other than/);
    assert.match(readFileSync(join(project.root, '.claude', 'factory', 'supervisor', 'reverted-1', 'PLAN.md'), 'utf8'), /something easier/);
  });
  it('gives a Claude supervisor its permissions by rule: the run\'s own folders yes, git writes no', () => {
    const settings = JSON.parse(supervisorSettings('{"disableClaudeAiConnectors":true}\n'));
    assert.equal(settings.disableClaudeAiConnectors, true);
    assert.ok(settings.permissions.allow.includes('Edit(.claude/factory/**)'));
    assert.ok(settings.permissions.allow.includes('Bash(node scripts/factory-guard.mjs:*)'));
    for (const verb of ['add', 'commit', 'checkout', 'switch', 'reset', 'stash', 'merge', 'rebase', 'push']) assert.ok(settings.permissions.deny.includes(`Bash(git ${verb}:*)`), verb);
  });
  it('knows a blocker that comes back with other numbers in it', () => {
    assert.equal(blockerKey('Bucket 2: the check failed after 41 s (port 5173)'), blockerKey('Bucket 2: the check failed after 7 s (port 5174)'));
    assert.notEqual(blockerKey('Bucket 2: the check failed'), blockerKey('Bucket 3: the check failed'));
  });
  it('takes its limits from the controls: the number of calls, no limit, the cost cap, and off', async () => {
    const scenario = { '1:builder': { exit: 3 }, 'supervisor:supervisor:1': FIXED, 'supervisor:supervisor:2': FIXED, 'supervisor:supervisor:3': FIXED };
    const one = makeProject({ names: ['Alpha'], scenario });
    withSupervisor(one);
    assert.equal((await one.run({ env: { ...ENV, FACTORY_SUPERVISOR_CALLS: '1' } })).status, 'stopped');
    assert.equal(supervisorCalls(one).length, 1, 'factory.supervisorCalls = 1');
    assert.match(one.output.join('\n'), /Supervisor 1 of 1: looking into/);

    // No limit (0): it is still never called a third time for the same blocker, so a run cannot loop on one problem.
    const free = makeProject({ names: ['Alpha'], scenario });
    withSupervisor(free);
    assert.equal((await free.run({ env: { ...ENV, FACTORY_SUPERVISOR_CALLS: '0', FACTORY_SUPERVISOR_BUDGET_USD: '0' } })).status, 'stopped');
    assert.equal(supervisorCalls(free).length, 2);
    assert.match(free.output.join('\n'), /Supervisor 1 of any number: looking into .* \(a local worker, no dollars\)/);
    assert.match(free.output.join('\n'), /The supervisor already tried this blocker 2 times and it came back: the run stays stopped\./);
    assert.doesNotMatch(free.output.join('\n'), /was already called/);

    const off = makeProject({ names: ['Alpha'], scenario });
    withSupervisor(off);
    assert.equal((await off.run({ env: { ...ENV, FACTORY_SUPERVISOR: 'off' } })).status, 'stopped');
    assert.equal(supervisorCalls(off).length, 0, 'factory.supervisor = off');

    // A paid worker is named with its dollar cap; a local one costs nothing and says so.
    const dollars = makeProject({ names: ['Alpha'], scenario, worker: { side: 'paid' } });
    withSupervisor(dollars);
    await dollars.run({ env: { ...ENV, FACTORY_SUPERVISOR_CALLS: '1' } });
    assert.match(dollars.output.join('\n'), /\(at most 1\.5 dollars\)/, 'the default cost cap');
    assert.match(one.output.join('\n'), /Supervisor 1 of 1: looking into .* \(a local worker, no dollars\)/);
  });
  it('moves the stop report of an earlier start aside when the run finishes', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { handoff: 'blocked', question: 'which colour should the CTA be?' } } });
    assert.equal((await project.run()).status, 'stopped');
    assert.equal(existsSync(join(project.root, '.claude', 'factory', 'report.md')), true);
    mkdirSync(join(project.root, '.claude', 'factory', 'answers'), { recursive: true });
    writeFileSync(join(project.root, '.claude', 'factory', 'answers', '1.md'), 'Use blue.\n');
    assert.equal((await project.run()).status, 'done');
    assert.equal(existsSync(join(project.root, '.claude', 'factory', 'report.md')), false, 'no old "Factory stopped" is left behind a finished run');
    assert.match(readFileSync(join(project.root, '.claude', 'factory', 'report.stale.md'), 'utf8'), /Factory stopped/);
  });

  it('a builder that is blocked: its question goes into the report and nothing is committed', async () => {
    const project = makeProject({ scenario: { '1:builder:1': { handoff: 'blocked' } } });
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.match(reportOf(project), /which format do you want\?/);
    assert.equal(git(project.root, 'log', '--format=%s', 'main..HEAD'), '');
    assert.equal(project.calls().length, 1, 'bucket 2 was not started');
  });

  it('a worker that exits with an error, or leaves no handoff, stops the run and says which', async () => {
    const crashed = makeProject({ scenario: { '1:builder:1': { exit: 3 } } });
    assert.equal((await crashed.run()).status, 'stopped');
    assert.match(reportOf(crashed), /exit(ed)? (code )?3/i);
    // A worker that leaves no handoff once is run again (recovery); one that changes nothing and writes none twice stops the run.
    const silent = makeProject({ scenario: { '1:builder': { handoff: 'none' } } });
    assert.equal((await silent.run()).status, 'stopped');
    assert.match(reportOf(silent), /handoff/i);
    assert.equal(silent.calls().filter((call) => call.role === 'builder').length, 2, 'the first call and one repair: a worker that does nothing twice in a row is not run a third time');
  });

  it('a worker that runs past its time limit is stopped and the run stops', async () => {
    const project = makeProject({ scenario: { '1:builder:1': { sleepMs: 6000 } }, worker: { timeoutSeconds: 1 } });
    const started = Date.now();
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.match(reportOf(project), /time limit|timed out/i);
    assert.ok(Date.now() - started < 5500, 'the worker was killed, not waited for');
  });

  it('a failing project check goes back to a fixer with the real output; a fix lets the run go on', async () => {
    const project = makeProject({ scenario: { '1:builder:1': { writes: { FAIL: 'x', '1.txt': 'built 1' } }, '1:fixer:1': { removes: ['FAIL'] } } });
    const result = await project.run();
    assert.equal(result.status, 'done', JSON.stringify(result));
    const fixer = project.calls().find((call) => call.role === 'fixer');
    assert.ok(fixer, 'a fixer was called');
    assert.match(fixer.prompt, /check failed: FAIL file present/);
    assert.match(fixer.prompt, /Done when: file 1\.txt exists/);
  });

  it('after three fix rounds that do not help it stops and names the failing command', async () => {
    // Each round fails differently (the check prints the FAIL file), so only the cap of three rounds stops it.
    const project = makeProject({ scenario: { '1:builder:1': { writes: { FAIL: 'x', '1.txt': 'built 1' } }, '1:fixer:1': { writes: { FAIL: 'a' } }, '1:fixer:2': { writes: { FAIL: 'b' } }, '1:fixer:3': { writes: { FAIL: 'c' } } } });
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.equal(project.calls().length, 4, 'one build and three fix rounds');
    assert.match(reportOf(project), /node check\.mjs/);
    assert.equal(git(project.root, 'log', '--format=%s', 'main..HEAD'), '');
  });

  it('a fix that leaves the failure exactly as it was stops at once instead of spending the other rounds', async () => {
    const project = makeProject({ scenario: { '1:builder:1': { writes: { FAIL: 'x', '1.txt': 'built 1' } }, '1:fixer': { writes: { FAIL: 'x' } } } });
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.equal(project.calls().length, 2, 'one build and one fix round');
    assert.match(reportOf(project), /failed the same way twice/);
    assert.equal(git(project.root, 'log', '--format=%s', 'main..HEAD'), '');
  });

  it('a file changed that the handoff never lists, and still not after a fixer, stops the run before anything is staged', async () => {
    const project = makeProject({ scenario: { '1:builder:1': { writes: { '1.txt': 'built 1', 'sneaky.txt': 'x' }, hideFromHandoff: ['sneaky.txt'] }, '1:fixer': { hideFromHandoff: ['sneaky.txt'] } } });
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.match(reportOf(project), /sneaky\.txt/);
    assert.equal(project.calls().length, 2, 'one build and one fixer: the same complaint twice stops the run');
    assert.equal(git(project.root, 'diff', '--cached', '--name-only'), '');
  });

  it('stops when a worker changes git state (here: it switched the branch)', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { writes: { '1.txt': 'built 1', '.git/HEAD': 'ref: refs/heads/main\n' } } } });
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.match(reportOf(project), /changed git state/);
    assert.equal(project.calls().length, 1, 'no second attempt after a git change');
  });

  it('a changed file the handoff does not list goes to a fixer that corrects the handoff; the bucket is not built again', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { writes: { '1.txt': 'built 1', 'sneaky.txt': 'x' }, hideFromHandoff: ['sneaky.txt'] } } });
    const result = await project.run();
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.deepEqual(project.calls().map((call) => call.role), ['builder', 'fixer']);
    assert.match(project.calls()[1].prompt, /does not list these changed files:\s*- sneaky\.txt/);
    assert.match(project.calls()[1].prompt, /full path from the project folder/);
  });

  it('every stop report tells what to do next', async () => {
    const project = makeProject({ scenario: { '1:builder:1': { exit: 3 } } });
    assert.equal((await project.run()).status, 'stopped');
    assert.match(reportOf(project), /What to do next: .*node scripts\/factory-run\.mjs/s);
  });

  it('tells the worker it never needs permission to run the project commands, and that blocked is for the user\'s questions only', async () => {
    const project = makeProject({ names: ['Alpha'] });
    assert.equal((await project.run()).status, 'done');
    assert.match(project.calls()[0].prompt, /never need permission/);
    assert.match(project.calls()[0].prompt, /only for a question that needs the user/);
  });

  it('a commit hook that refuses stops the run; the hook is never skipped', async () => {
    const project = makeProject();
    writeFileSync(join(project.root, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho "hook says no" >&2\nexit 1\n', { mode: 0o755 });
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.match(reportOf(project), /hook says no/);
    assert.equal(git(project.root, 'log', '--format=%s', 'main..HEAD'), '');
  });

  it('gives a commit hook the changelog variables it asks for when nobody is at a terminal', async () => {
    const project = makeProject({ names: ['Alpha'] });
    writeFileSync(join(project.root, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\n[ -n "$CHANGELOG_BUMP" ] && [ -n "$CHANGELOG_ENTRY" ] || { echo "no changelog variables" >&2; exit 1; }\n', { mode: 0o755 });
    assert.equal((await project.run()).status, 'done');
  });
});

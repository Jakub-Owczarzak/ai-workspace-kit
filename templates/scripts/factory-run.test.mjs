// Run: node --test factory-run.test.mjs
// The driver is tested with FAKE workers: small node scripts that run as real child processes (so spawning, time limits,
// handoff files and git are real) but never call a model. A scenario file says what each worker call does.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { restoreDependencies, autoAnswerText, contextStats, renderContext, intentAnchorText, prFacts, changelogBump, cleanStartFor, findProgram, firstTurnTokens, handoffSection, loadOrchestratorConfig, markBucketDone, missingPlatform, parseArgs, parseReview, parseWorkerOutput, renderUsage, runFactory, savedSourcesText, verifyBy } from './factory-run.mjs';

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

import { blockerKey, stackSection, supervisorSettings, takeSupervisorNote,timeLimitFor, withStackSection } from './factory-run.mjs';
import { canonicalRoot } from './factory-guard.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DRIVER = join(HERE, 'factory-run.mjs');
const BUILDER_TEMPLATE = readFileSync(join(HERE, '..', 'agents', 'factory-builder.md'), 'utf8');
const REVIEWER_TEMPLATE = readFileSync(join(HERE, '..', 'agents', 'reviewer.md'), 'utf8');
const GATE_SCRIPT = readFileSync(join(HERE, 'check-review-gate.mjs'), 'utf8');
const ENV = { FACTORY_MODE: 'local', REVIEW_MODE: 'off', FACTORY_PR_LAYOUT: 'stack', FACTORY_UNTRUSTED_TEXT: 'stop' };

/** The fake worker. Runs in the project folder; `scenario` (a JSON file outside the project) says what to do per call. */
const WORKER = `
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
const [promptFile, handoff, bucket, role, scenarioFile] = process.argv.slice(2);
const scenario = JSON.parse(fs.readFileSync(scenarioFile, 'utf8'));
const dir = path.dirname(scenarioFile);
const counter = path.join(dir, 'count-' + bucket + '-' + role + '.txt');
const n = (fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) : 0) + 1;
fs.writeFileSync(counter, String(n));
const prompt = fs.readFileSync(promptFile, 'utf8');
fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ bucket, role, n, promptChars: prompt.length, prompt, cwd: process.cwd(), argv: process.argv.slice(2), testVar: process.env.FACTORY_TEST_VAR ?? null, cleanEnv: process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS ?? null, openCodeConfig: process.env.OPENCODE_CONFIG_CONTENT ?? null }) + '\\n');
const step = scenario[bucket + ':' + role + ':' + n] ?? scenario[bucket + ':' + role] ?? scenario.default ?? {};
if (step.firstTurnTokens) console.log(JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 2, cache_creation_input_tokens: step.firstTurnTokens - 2, cache_read_input_tokens: 0, output_tokens: 5 } } }));
// A child the worker starts through a shell, keeping its output pipes (as a test runner does); it leaves its process id
// next to the scenario. Through a shell, because Windows already ends a direct node child together with its node parent.
if (step.spawnChild) {
  const { spawn } = await import('node:child_process');
  const script = path.join(dir, 'child.cjs');
  fs.writeFileSync(script, "require('node:fs').writeFileSync(require('node:path').join(__dirname, 'child.pid'), String(process.pid)); setTimeout(() => {}, 30000);");
  spawn('"' + process.execPath + '" "' + script + '"', { shell: true, stdio: 'inherit' });
}
// A server left behind: a middle process starts it and ends, so no process tree leads from the worker to it any more.
if (step.orphanServer) {
  const server = "require('node:net').createServer().listen(" + step.orphanServer + ", '127.0.0.1', () => require('node:fs').writeFileSync(" + JSON.stringify(path.join(dir, 'server.pid')) + ", String(process.pid))); setTimeout(() => process.exit(), 60000);";
  const middle = "require('node:child_process').spawn(process.execPath, ['-e', " + JSON.stringify(server) + "], { detached: true, stdio: 'ignore' }).unref();";
  execFileSync(process.execPath, ['-e', middle]);
}
for (const text of step.early ?? []) console.log(text);
if (step.sleepMs) await new Promise((resolve) => setTimeout(resolve, step.sleepMs));
const writes = step.writes ?? (role === 'builder' ? { [bucket + '.txt']: 'built ' + bucket } : {});
for (const [file, text] of Object.entries(writes)) fs.writeFileSync(file, text);
for (const file of step.removes ?? []) fs.rmSync(file, { force: true });
for (const file of step.gitRemoves ?? []) execFileSync('git', ['rm', '-q', '--', file]);
if (step.crashAfterWrite) process.exit(1);
if (step.exit) process.exit(step.exit);
for (const text of step.stdout ?? []) console.log(text);
const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' });
const changed = status.split(/\\r?\\n/).filter(Boolean).map((line) => line.slice(3).trim()).filter((file) => !file.startsWith('.claude/factory/') && file !== 'PLAN.md' && !(step.hideFromHandoff ?? []).includes(file));
const kind = step.handoff ?? (role === 'reviewer' || role === 'sources' ? 'none' : 'done');
if (kind !== 'none') {
  const lines = ['Changed: ' + (changed.join(', ') || 'nothing'), 'Ran: node check.mjs: exit 0'];
  if (kind !== 'incomplete') lines.push('Done when:', '- done: done (checked)');
  lines.push('Notes: none', '', kind === 'blocked' ? 'Status: blocked: ' + (step.question ?? 'which format do you want?') : 'Status: done');
  fs.mkdirSync(path.dirname(handoff), { recursive: true });
  fs.writeFileSync(handoff, lines.join('\\n') + '\\n');
}
if (step.say !== undefined || role === 'reviewer') console.log(step.say ?? 'Plan used: yes\\n\\nBlocking: 0');
`;

const CHECK = `import fs from 'node:fs';
if (fs.existsSync('FAIL')) { console.log('check failed: FAIL file present (' + fs.readFileSync('FAIL', 'utf8') + ')'); process.exit(1); }
console.log('check ok');
`;

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

const git = (root, ...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();

/** A git project with a two-bucket plan, a project check, the builder template and a worker config. */
function makeProject({ names = ['Alpha', 'Beta'], scenario = {}, worker = {}, withWorker = true, agents = true, review = null, gateScript = true, limits = { maxAttempts: 1 }, extraWorkers = {}, settings = {} } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'factory-run-'));
  roots.push(base);
  const root = join(base, 'project');
  const outside = join(base, 'outside');
  mkdirSync(root, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const scenarioFile = join(outside, 'scenario.json');
  writeFileSync(scenarioFile, JSON.stringify(scenario));
  const rows = names.map((name, index) => `| ${index + 1} | ${name} | ${name} file | todo |`).join('\n');
  const blocks = names.map((name, index) => `**Bucket ${index + 1}: ${name}**\n- Goal: build ${name}.\n- Done when: file ${index + 1}.txt exists (${name}).\n- TDD: no\n`).join('\n');
  writeFileSync(join(root, 'PLAN.md'), `# Plan: demo plan\n\n## Intent Anchor\n\n**Goal:** Build the demo.\n\n## Bucket map\n\n| # | Bucket | Output | Status |\n|---|---|---|---|\n${rows}\n\n## Current bucket\n\n${blocks}`);
  writeFileSync(join(root, 'AGENTS.md'), '# Demo\n\n## Commands\n\n```\nnode check.mjs   # test\n```\n');
  writeFileSync(join(root, 'check.mjs'), CHECK);
  writeFileSync(join(root, 'fake-worker.mjs'), WORKER);
  writeFileSync(join(root, '.gitignore'), '.claude/factory/\n');
  mkdirSync(join(root, '.claude'), { recursive: true });
  if (agents) {
    mkdirSync(join(root, '.claude', 'agents'), { recursive: true });
    writeFileSync(join(root, '.claude', 'agents', 'factory-builder.md'), BUILDER_TEMPLATE);
    if (review) writeFileSync(join(root, '.claude', 'agents', 'reviewer.md'), REVIEWER_TEMPLATE);
  }
  if (review && gateScript) {
    mkdirSync(join(root, 'scripts'), { recursive: true });
    writeFileSync(join(root, 'scripts', 'check-review-gate.mjs'), GATE_SCRIPT);
  }
  if (withWorker) {
    const command = ['node', 'fake-worker.mjs', '{prompt_file}', '{handoff}', '{bucket}', '{role}', scenarioFile];
    const workers = { builder: { command, tool: 'fake', side: 'local', timeoutSeconds: 20, ...worker } };
    // `review.same` runs the reviewer with exactly the builder's command; otherwise it differs by one extra argument.
    if (review) workers.reviewer = { ...workers.builder, command: review.same ? command : [...command, '--reviewer'], ...review.worker };
    // `limits` defaults to one builder attempt here, so a test sees one failure as one stop; the retry tests ask for more.
    for (const [role, extra] of Object.entries(extraWorkers)) workers[role] = { ...workers.builder, ...extra };
    writeFileSync(join(root, '.claude', 'orchestrator.json'), JSON.stringify({ workers, limits, supervisor: false, ...settings }, null, 2));
  }
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 'test@example.invalid');
  git(root, 'config', 'user.name', 'test');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'start');
  const allCalls = () => (existsSync(join(outside, 'calls.jsonl')) ? readFileSync(join(outside, 'calls.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
  // Every finished bucket ends with one call of the PR text writer; `calls()` leaves those out, so the build, fix and review
  // flow reads as it did before PR texts existed. `allCalls()` has them.
  const calls = () => allCalls().filter((call) => call.role !== 'writer');
  const setScenario = (next) => writeFileSync(scenarioFile, JSON.stringify(next));
  const quiet = [];
  const run = (options = {}) => runFactory({ root, env: ENV, out: (line) => quiet.push(line), ...options });
  return { root, calls, allCalls, setScenario, run, output: quiet, startCommit: git(root, 'rev-parse', 'main') };
}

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

describe('pr mode: push and pull requests (a stand-in gh, a local bare remote)', () => {
  // The stand-in gh keeps its pull requests in a JSON file outside the project and logs every call.
  const FAKE_GH = `import fs from 'node:fs';
const [store, ...args] = process.argv.slice(2);
const data = fs.existsSync(store) ? JSON.parse(fs.readFileSync(store, 'utf8')) : { prs: [], calls: [] };
data.calls.push(args);
const flag = (name) => args[args.indexOf(name) + 1];
let out = '';
if (args[0] === 'pr' && args[1] === 'list') out = JSON.stringify(data.prs.filter((pr) => pr.head === flag('--head')).map(({ number, url }) => ({ number, url })));
if (args[0] === 'pr' && args[1] === 'create') {
  const number = data.prs.length + 1;
  const url = 'https://github.com/owner/repo/pull/' + number;
  data.prs.push({ number, url, head: flag('--head'), base: flag('--base'), title: flag('--title'), body: fs.readFileSync(flag('--body-file'), 'utf8') });
  out = url;
}
if (args[0] === 'pr' && args[1] === 'edit') { const pr = data.prs.find((item) => String(item.number) === args[2]); if (args.includes('--base')) pr.base = flag('--base'); pr.body = fs.readFileSync(flag('--body-file'), 'utf8'); }
let code = 0;
let err = '';
if (args[0] === 'pr' && args[1] === 'view') { const pr = data.prs.find((item) => String(item.number) === args[2]); out = JSON.stringify({ body: pr.body }); }
// data.stackFail makes "gh stack link" fail the way gh does when the extension is not installed.
if (args[0] === 'stack' && args[1] === 'link' && data.stackFail) { code = 1; err = 'unknown command "stack" for "gh"'; }
// CI: data.checks maps a PR number to the results of its next watches ('pass', 'fail' or 'none'); a missing one passes.
if (args[0] === 'pr' && args[1] === 'checks') {
  if (args.includes('--json')) out = JSON.stringify([{ name: 'test', state: 'FAILURE', link: 'https://github.com/owner/repo/actions/runs/77/job/1' }]);
  else {
    const next = (data.checks?.[args[2]] ?? []).shift() ?? 'pass';
    if (next === 'none') { code = 1; err = "no checks reported on the 'x' branch"; }
    else if (next === 'fail') { code = 1; out = 'test\\tfail'; }
    else out = 'test\\tpass';
  }
}
if (args[0] === 'run' && args[1] === 'view') out = data.log ?? 'test\\tError: expected 2 to equal 3';
fs.writeFileSync(store, JSON.stringify(data));
if (out) console.log(out);
if (err) console.error(err);
process.exit(code);
`;
  const prProject = (options = {}) => {
    const project = makeProject(options);
    const outside = join(dirname(project.root), 'outside');
    writeFileSync(join(outside, 'fake-gh.mjs'), FAKE_GH);
    const remote = join(dirname(project.root), 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', remote]);
    git(project.root, 'remote', 'add', 'origin', remote);
    git(project.root, 'push', '-q', 'origin', 'main');
    const store = join(outside, 'gh.json');
    writeFileSync(store, JSON.stringify({ prs: [], calls: [], ...(options.ci ?? {}) }));
    const gh = () => (existsSync(store) ? JSON.parse(readFileSync(store, 'utf8')) : { prs: [], calls: [] });
    const runPr = (extra = {}, env = {}) => project.run({ env: { ...ENV, FACTORY_MODE: 'pr', FACTORY_HOST: 'github', FACTORY_PUSH_CONFIRM: 'auto', ...env }, ghCommand: ['node', join(outside, 'fake-gh.mjs'), store], ciWaitMs: 0, ...extra });
    return { ...project, remote, gh, runPr };
  };
  const remoteHas = (project, branch) => execFileSync('git', ['--git-dir', project.remote, 'rev-parse', branch], { encoding: 'utf8' }).trim();
  const reportText = (project) => readFileSync(join(project.root, '.claude', 'factory', 'report.md'), 'utf8');

  it('watches CI bottom up; a red layer gets a fixer, a commit, a push, and the layer above is restacked by merge', async () => {
    const project = prProject({ ci: { checks: { 1: ['fail', 'pass'], 2: ['pass'] } }, scenario: { '1:fixer:1': { writes: { 'ci.txt': 'fixed' } } } });
    const result = await project.runPr();
    assert.equal(result.status, 'done', JSON.stringify(result));
    const fixer = project.calls().find((call) => call.role === 'fixer');
    assert.match(fixer.prompt, /The CI of pull request .*pull\/1 .* is red/);
    assert.match(fixer.prompt, /expected 2 to equal 3/, 'the failed log reached the fixer');
    assert.match(git(project.root, 'log', '-1', '--format=%s', 'factory/1-alpha'), /fix CI \(factory bucket 1\)/);
    assert.equal(remoteHas(project, 'factory/1-alpha'), git(project.root, 'rev-parse', 'factory/1-alpha'), 'the fix was pushed');
    assert.equal(spawnSync('git', ['-C', project.root, 'merge-base', '--is-ancestor', 'factory/1-alpha', 'factory/2-beta']).status, 0, 'the upper layer contains the fix');
    assert.equal(remoteHas(project, 'factory/2-beta'), git(project.root, 'rev-parse', 'factory/2-beta'), 'the restacked layer was pushed');
    const watches = project.gh().calls.filter((call) => call[1] === 'checks' && call.includes('--watch')).map((call) => call[2]);
    assert.deepEqual(watches, ['1', '1', '2'], 'bottom layer first, then again after the fix, then the next layer');
    assert.equal(project.gh().prs.length, 2, 'no new pull request for a fix');
  });

  it('no checks reported: looks once more, then says there is no CI to watch and finishes', async () => {
    const project = prProject({ ci: { checks: { 1: ['none', 'none'], 2: ['none', 'none'] } } });
    const result = await project.runPr();
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.ok(project.output.some((line) => /no CI checks reported/.test(line)));
    // The wait for checks that have not started is paid once: the first pull request is looked at twice, the next once (the
    // repository has no CI, so waiting again for each of 12 pull requests would be 12 minutes of nothing).
    assert.equal(project.gh().calls.filter((call) => call[1] === 'checks').length, 3, 'two looks for the first pull request, one for the next');
    assert.equal(project.output.filter((line) => /no CI checks reported/.test(line)).length, 2, 'both pull requests are reported as having no CI');
  });

  it('stops with a report when CI is still red at the cap of fix attempts', async () => {
    const project = prProject({ ci: { checks: { 1: ['fail', 'fail'] } }, scenario: { '1:fixer': { writes: { 'ci.txt': String(Math.random()) } } } });
    const result = await project.runPr({}, { FACTORY_CI_FIX_ATTEMPTS: '1' });
    assert.equal(result.status, 'stopped');
    assert.match(reportText(project), /CI is still red on .*pull\/1 after 1 fix attempt/);
    assert.match(reportText(project), /## CI fix attempts used\n- factory\/1-alpha: 1/, 'the report counts the driver\'s own attempts');
  });

  it('with factory.ciFixAttempts 0 it only reports a red CI', async () => {
    const project = prProject({ ci: { checks: { 1: ['fail'] } } });
    const result = await project.runPr({}, { FACTORY_CI_FIX_ATTEMPTS: '0' });
    assert.equal(result.status, 'stopped');
    assert.match(reportText(project), /only reports it/);
    assert.ok(!project.calls().some((call) => call.role === 'fixer'));
  });

  it('stops when the CI log says it waits for an approval from outside the run', async () => {
    const project = prProject({ ci: { checks: { 1: ['fail'] }, log: 'deploy: Waiting for approval from a required reviewer' } });
    const result = await project.runPr();
    assert.equal(result.status, 'stopped');
    assert.match(reportText(project), /waits for an approval from outside the run/);
    assert.ok(!project.calls().some((call) => call.role === 'fixer'));
  });

  it('with pushConfirm ask a CI fix needs its own yes before it is pushed', async () => {
    const project = prProject({ ci: { checks: { 1: ['fail', 'pass'] } }, scenario: { '1:fixer:1': { writes: { 'ci.txt': 'fixed' } } } });
    const first = await project.runPr({ pushApproved: true }, { FACTORY_PUSH_CONFIRM: 'ask' });
    assert.equal(first.status, 'stopped');
    assert.match(reportText(project), /factory\/1-alpha: new commits on pull request #1 \(last: ".*fix CI/);
    assert.notEqual(remoteHas(project, 'factory/1-alpha'), git(project.root, 'rev-parse', 'factory/1-alpha'), 'the fix is not pushed yet');
    const second = await project.runPr({ pushApproved: true }, { FACTORY_PUSH_CONFIRM: 'ask' });
    assert.equal(second.status, 'done', JSON.stringify(second));
    assert.equal(remoteHas(project, 'factory/1-alpha'), git(project.root, 'rev-parse', 'factory/1-alpha'));
  });

  it('pushes every branch and opens chained pull requests bottom up, with the PR text as the body', async () => {
    const project = prProject();
    const result = await project.runPr();
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.deepEqual(result.pushed, ['factory/1-alpha', 'factory/2-beta']);
    const prs = project.gh().prs;
    assert.deepEqual(prs.map((pr) => [pr.head, pr.base]), [['factory/1-alpha', 'main'], ['factory/2-beta', 'factory/1-alpha']]);
    assert.match(prs[0].body, /### Verification/);
    assert.equal(execFileSync('git', ['--git-dir', project.remote, 'rev-parse', 'factory/2-beta'], { encoding: 'utf8' }).trim(), git(project.root, 'rev-parse', 'factory/2-beta'), 'the branch reached the remote');
    assert.match(readFileSync(join(project.root, '.claude', 'factory', 'summary.md'), 'utf8'), /Pull request: https:\/\/github\.com\/owner\/repo\/pull\/2/);
  });

  it('with pushConfirm ask it stops before any push and lists the branches; --push-approved then pushes', async () => {
    const project = prProject();
    const first = await project.runPr({}, { FACTORY_PUSH_CONFIRM: 'ask' });
    assert.equal(first.status, 'stopped');
    const report = readFileSync(join(project.root, '.claude', 'factory', 'report.md'), 'utf8');
    assert.match(report, /Waiting for your yes to push/);
    assert.match(report, /factory\/1-alpha -> main/);
    assert.equal(project.gh().prs.length, 0, 'nothing opened');
    assert.notEqual(spawnSync('git', ['--git-dir', project.remote, 'rev-parse', '--verify', 'factory/1-alpha']).status, 0, 'nothing pushed');
    const second = await project.runPr({ pushApproved: true }, { FACTORY_PUSH_CONFIRM: 'ask' });
    assert.equal(second.status, 'done', JSON.stringify(second));
    assert.equal(project.gh().prs.length, 2);
    assert.equal(project.calls().filter((call) => call.role === 'builder').length, 2, 'nothing was built again');
  });

  it('a second run updates the existing pull requests instead of opening new ones', async () => {
    const project = prProject();
    assert.equal((await project.runPr()).status, 'done');
    const state = JSON.parse(readFileSync(join(project.root, '.claude', 'factory', 'driver-state.json'), 'utf8'));
    delete state.prs;
    writeFileSync(join(project.root, '.claude', 'factory', 'driver-state.json'), JSON.stringify(state));
    assert.equal((await project.runPr()).status, 'done');
    assert.equal(project.gh().prs.length, 2, 'no duplicates');
    assert.ok(project.gh().calls.some((call) => call[0] === 'pr' && call[1] === 'edit'));
  });

  it('adds a Stack section to each pull request and links the branches into a GitHub stack', async () => {
    const project = prProject();
    assert.equal((await project.runPr()).status, 'done');
    const { prs, calls } = project.gh();
    assert.equal(prs.length, 2);
    assert.match(prs[0].body, /## Stack\n\nThis pull request is layer 1 of 2 of one stack/);
    assert.match(prs[1].body, /layer 2 of 2 of one stack/);
    assert.match(prs[1].body, /merge them from the bottom up: #1, then #2/);
    assert.match(prs[1].body, /\| 2 \| #2 .* \(this pull request\) \|/);
    assert.match(prs[0].body, /stacked-pull-requests/);
    assert.deepEqual(calls.find((call) => call[0] === 'stack' && call[1] === 'link'), ['stack', 'link', '--base', 'main', 'factory/1-alpha', 'factory/2-beta']);
  });

  it('a run that updates the pull requests again keeps one Stack section per body and links the stack once', async () => {
    const project = prProject();
    assert.equal((await project.runPr()).status, 'done');
    const file = join(project.root, '.claude', 'factory', 'driver-state.json');
    const state = JSON.parse(readFileSync(file, 'utf8'));
    delete state.prs;
    writeFileSync(file, JSON.stringify(state));
    assert.equal((await project.runPr()).status, 'done');
    const { prs, calls } = project.gh();
    for (const pr of prs) assert.equal(pr.body.split('<!-- factory-stack:start -->').length - 1, 1);
    assert.equal(calls.filter((call) => call[0] === 'stack').length, 1, 'linked once');
  });

  it('a failed gh stack link is not a stop: the pull requests stay chained and the output says how to link them', async () => {
    const project = prProject({ ci: { stackFail: true } });
    const result = await project.runPr();
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(project.gh().prs.length, 2);
    assert.match(project.gh().prs[1].body, /## Stack/);
    assert.match(project.output.join('\n'), /not linked as a GitHub stack: gh stack link failed \(unknown command "stack" for "gh"\)/);
    assert.match(project.output.join('\n'), /gh stack link --base main factory\/1-alpha factory\/2-beta/);
  });

  it('stackSection lists every layer, marks this one and names the merge order; withStackSection adds or replaces it', () => {
    const layers = [{ number: 4, title: 'Tokens' }, { number: 5, title: 'Shell' }, { number: 6, title: 'Footer' }];
    const section = stackSection(layers, 1);
    assert.match(section, /layer 2 of 3 of one stack/);
    assert.match(section, /bottom up: #4, then #5, then #6/);
    assert.match(section, /\| 2 \| #5 Shell \(this pull request\) \|/);
    assert.doesNotMatch(section, /\(this pull request\).*\n.*\(this pull request\)/);
    const added = withStackSection('Body\r\n', section);
    assert.equal(added, `Body\n\n${section}\n`);
    const replaced = withStackSection(added, stackSection([{ number: 9, title: 'X' }, { number: 10, title: 'Y' }], 0));
    assert.equal(replaced.split('<!-- factory-stack:start -->').length - 1, 1);
    assert.match(replaced, /bottom up: #9, then #10/);
    assert.doesNotMatch(replaced, /#4/);
    assert.match(replaced, /^Body\n/);
  });

  // Round 5: the first pull request was based on the branch the run started on, so a stack merged from the bottom up folded into that
  // branch and nothing reached main. The first pull request targets the default branch; the others stack on each other.
  it('the first pull request targets the default branch whatever branch the run started on, and the start branch is not pushed', async () => {
    const project = prProject();
    git(project.root, 'switch', '-q', '-c', 'feature/start');
    const result = await project.runPr();
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.deepEqual(project.gh().prs.map((pr) => [pr.head, pr.base]), [['factory/1-alpha', 'main'], ['factory/2-beta', 'factory/1-alpha']]);
    assert.notEqual(spawnSync('git', ['--git-dir', project.remote, 'rev-parse', '--verify', 'feature/start']).status, 0, 'the run no longer pushes the branch it started on: it is not a base');
    assert.deepEqual(project.gh().calls.find((call) => call[0] === 'stack' && call[1] === 'link')?.slice(0, 4), ['stack', 'link', '--base', 'main'], 'the stack is linked from the default branch');
  });

  it('says how many commits of the start branch the default branch lacks, because the first pull request carries them', async () => {
    const project = prProject();
    git(project.root, 'switch', '-q', '-c', 'feature/start');
    writeFileSync(join(project.root, 'kit-settings.txt'), 'x');
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '-m', 'the run settings');
    const result = await project.runPr();
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.match(project.output.join('\n'), /The first pull request targets main and also carries the 1 commit of feature\/start that main does not have/);
    assert.equal(project.gh().prs[0].base, 'main');
  });

  it('a project that git-ignores PLAN.md: the row is marked in the local file, and PLAN.md is never committed', async () => {
    const project = makeProject({ names: ['Alpha'] });
    writeFileSync(join(project.root, '.gitignore'), '.claude/factory/\nPLAN.md\n');
    git(project.root, 'rm', '-q', '--cached', 'PLAN.md');
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '-m', 'keep the plan local');
    const result = await project.run();
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.doesNotMatch(git(project.root, 'show', '--name-only', '--format=', 'HEAD'), /PLAN\.md/);
    assert.match(git(project.root, 'show', '--name-only', '--format=', 'HEAD'), /1\.txt/);
    assert.match(readFileSync(join(project.root, 'PLAN.md'), 'utf8'), /\| 1 \| Alpha \|.*built by the driver/);
  });

  it('a file the builder deleted with git rm (a staged deletion) is committed as deleted, without a git add failure', async () => {
    const project = makeProject({ names: ['Alpha'] });
    writeFileSync(join(project.root, 'OLD.txt'), 'old\n');
    git(project.root, 'add', 'OLD.txt');
    git(project.root, 'commit', '-q', '-m', 'add OLD.txt');
    project.setScenario({ '1:builder': { writes: { '1.txt': 'built 1' }, gitRemoves: ['OLD.txt'] } });
    const result = await project.run();
    assert.equal(result.status, 'done', JSON.stringify(result));
    const shown = git(project.root, 'show', '--name-status', '--format=', 'HEAD');
    assert.match(shown, /^D\s+OLD\.txt$/m);
    assert.match(shown, /^A\s+1\.txt$/m);
  });

  it('parses --push-approved', () => {
    assert.equal(parseArgs(['--push-approved']).pushApproved, true);
    assert.equal(parseArgs([]).pushApproved, false);
  });
});

describe('context size of a worker call', () => {
  it('reads the largest context, compaction events and context drops from an OpenCode event stream', () => {
    const step = (input, read) => JSON.stringify({ type: 'step_finish', part: { tokens: { input, output: 5, reasoning: 0, cache: { read, write: 0 } } } });
    const output = [step(1000, 9000), step(2000, 18000), JSON.stringify({ type: 'session_compacted' }), step(500, 4500), step(800, 6200)].join('\n');
    const stats = contextStats(output);
    assert.equal(stats.maxContext, 20000);
    assert.equal(stats.firstContext, 10000);
    assert.equal(stats.turns, 4);
    assert.equal(stats.compactions, 1);
    assert.equal(stats.drops, 1, 'the turn that fell from 20000 to 5000');
  });

  it('counts each Claude message once and only the main session, and a compact boundary as a compaction', () => {
    const message = (id, input, parent = null) => JSON.stringify({ type: 'assistant', parent_tool_use_id: parent, message: { id, usage: { input_tokens: input, cache_creation_input_tokens: 100, cache_read_input_tokens: 900 } } });
    const output = [message('m1', 10), message('m1', 10), message('m2', 20), message('sub', 5000, 'toolu_1'), JSON.stringify({ type: 'system', subtype: 'compact_boundary' }), message('m3', 30)].join('\n');
    const stats = contextStats(output);
    assert.equal(stats.turns, 3);
    assert.equal(stats.maxContext, 1030);
    assert.equal(stats.compactions, 1);
    assert.deepEqual(contextStats('not json'), { maxContext: null, firstContext: null, turns: 0, compactions: 0, drops: 0, eventTypes: {} });
  });

  it('shows the context table in the usage report of a run and writes the figures into the usage record', async () => {
    const project = makeProject({ names: ['Alpha'], worker: { side: 'local' } });
    const result = await project.run();
    assert.equal(result.status, 'done', JSON.stringify(result));
    const records = readFileSync(join(project.root, '.claude', 'factory', 'usage.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.ok(records.every((record) => record.context && 'maxContext' in record.context && 'compactions' in record.context));
    assert.match(renderContext([{ role: 'builder', context: { maxContext: 52310, turns: 80, compactions: 0, drops: 2 } }]), /\| builder \| 1 \| 80 \| 52,310 \| 0 \| 2 \|/);
  });
});

describe('the design guard in the review loop (scripts/design-guard.mjs)', () => {
  // A bucket with `Design: design/home` and `E2E: yes`: the fake e2e saves one screenshot per viewport and theme, the design
  // folder holds the matching references, and its README says "always dark" (the rule that was wrong in the experiment).
  const SHOT_NAMES = ['home-web-1440-dark', 'home-web-1440-light', 'home-phone-360-dark', 'home-phone-360-light'];
  const REF_NAMES = ['web-1440-dark', 'web-1440-light', 'phone-360-dark', 'phone-360-light'];
  const E2E_SHOTS = `import { mkdirSync, writeFileSync } from 'node:fs';\nmkdirSync('e2e-out', { recursive: true });\nfor (const name of ${JSON.stringify(SHOT_NAMES)}) writeFileSync('e2e-out/' + name + '.png', name);\n`;
  const PAIRS = SHOT_NAMES.map((shot, index) => `- ${shot}.png <-> ${REF_NAMES[index]}.png: same`);
  const COMPLETE = ['Compared:', ...PAIRS, '', 'Blocking: 0'].join('\n');
  const claudeRead = (path) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: path } }] } });
  const opencodeRead = (path) => JSON.stringify({ type: 'tool_use', part: { type: 'tool', tool: 'read', state: { status: 'completed', input: { path } } } });
  const readsOf = (read, names) => names.map((name) => read(name.startsWith('home-') ? `e2e-out/${name}.png` : `design/home/${name}.png`));
  const ENV_DESIGN = { ...ENV, REVIEW_MODE: 'advisory', TEST_E2E: 'browser' };

  const designProject = ({ scenario = {}, refs = true, e2e = true, saveShots = true, refNames = REF_NAMES } = {}) => {
    const project = makeProject({ names: ['Alpha'], review: {}, scenario });
    const plan = readFileSync(join(project.root, 'PLAN.md'), 'utf8').replace('- Done when: file 1.txt exists (Alpha).', `- Done when: file 1.txt exists (Alpha).\n- Design: design/home${e2e ? '\n- E2E: yes' : ''}`);
    writeFileSync(join(project.root, 'PLAN.md'), plan);
    writeFileSync(join(project.root, 'AGENTS.md'), '# Demo\n\n## Commands\n\n```\nnode check.mjs   # test\nnode e2e.mjs   # e2e\n```\n');
    writeFileSync(join(project.root, 'e2e.mjs'), saveShots ? E2E_SHOTS : "import { mkdirSync } from 'node:fs';\nmkdirSync('e2e-out', { recursive: true });\n");
    if (refs) {
      mkdirSync(join(project.root, 'design', 'home'), { recursive: true });
      for (const name of refNames) writeFileSync(join(project.root, 'design', 'home', `${name}.png`), 'png');
      writeFileSync(join(project.root, 'design', 'home', 'README.md'), 'The two phones always use the dark palette, in the light theme too.\n');
    }
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '--amend', '--no-edit');
    return project;
  };
  const reviewerCalls = (project) => project.calls().filter((call) => call.role === 'reviewer');
  const commits = (project) => git(project.root, 'log', '--oneline').split('\n').length;

  it('tells the reviewer to compare each screenshot with the reference of its own viewport and theme, and shows the README warning', async () => {
    const project = designProject({ scenario: { '1:reviewer:1': { say: COMPLETE } } });
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(reviewerCalls(project).length, 1);
    const { prompt } = reviewerCalls(project)[0];
    assert.match(prompt, /The design this bucket implements is in design\/home/);
    assert.match(prompt, /- web-1440 light: home-web-1440-light\.png <-> web-1440-light\.png/);
    assert.match(prompt, /- phone-360 dark: home-phone-360-dark\.png <-> phone-360-dark\.png/);
    assert.match(prompt, /design\/home\/README\.md:1: .*always use the dark palette.*light references exist/);
    assert.match(prompt, /\[spec-conflict\]/);
    assert.match(prompt, /Compare the WHOLE screenshot with the WHOLE reference/);
    assert.match(prompt, /scrolled or cropped to a component/);
    // A picture at one width hides what scrolls (round 6: a phone table without 15 of its 20 columns passed).
    assert.match(prompt, /column set[\s\S]*scroll width[\s\S]*design\/figma-spec\.json/);
    const builder = project.calls().find((call) => call.role === 'builder').prompt;
    assert.match(builder, /## Structure of the design[\s\S]*column set[\s\S]*scroll width[\s\S]*end-to-end test/);
    assert.ok(project.output.some((line) => /design warning: design\/home\/README\.md:1/.test(line)));
  });

  it('sends a review that left out a variant back to the reviewer, with the reason, and goes on when the second one is complete', async () => {
    const project = designProject({ scenario: { '1:reviewer:1': { say: 'Looks fine.\n\nBlocking: 0' }, '1:reviewer:2': { say: COMPLETE } } });
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(reviewerCalls(project).length, 2);
    assert.match(reviewerCalls(project)[1].prompt, /Your previous report was sent back by the script because:[\s\S]*did not compare web-1440 light/);
    assert.ok(project.output.some((line) => /asking the reviewer again \(1 of 2\)/.test(line)));
    assert.equal(commits(project), 2, 'the bucket was committed after the good review');
  });

  it('stops after two more tries when the review never covers the design, and commits nothing', async () => {
    const project = designProject({ scenario: { default: { say: 'Looks fine.\n\nBlocking: 0' } } });
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'stopped', JSON.stringify(result));
    assert.match(JSON.stringify(result), /did not compare the whole design after 2 more tries/);
    assert.equal(reviewerCalls(project).length, 3, 'the first review and two more tries');
    assert.equal(commits(project), 1, 'nothing was committed');
  });

  // Round 5: the cap of one reviewer call let it open only 2 of N pairs. The pairs are split over several calls instead (R6).
  const splitProject = (scenario, perCall = 2) => {
    const project = designProject({ scenario });
    const file = join(project.root, '.claude', 'orchestrator.json');
    const config = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...config, limits: { ...config.limits, reviewPairsPerCall: perCall } }));
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '--amend', '--no-edit');
    return project;
  };
  // PAIRS follows SHOT_NAMES; the script orders the pairs by variant, so the phone pairs are part 1 and the web pairs part 2.
  const PHONE = ['Compared:', PAIRS[2], PAIRS[3], '', 'Blocking: 0'].join('\n');
  const WEB = ['Compared:', PAIRS[0], PAIRS[1], '', 'Blocking: 0'].join('\n');
  const pairLines = (prompt) => prompt.split(/\r?\n/).filter((line) => /^- (?:web|phone)-\d+ (?:light|dark): /.test(line));

  it('splits the pairs over several reviewer calls, and commits when every part has compared its own', async () => {
    const project = splitProject({ '1:reviewer:1': { say: PHONE }, '1:reviewer:2': { say: WEB } });
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'done', JSON.stringify(result));
    const [first, second] = reviewerCalls(project).map((call) => call.prompt);
    assert.equal(reviewerCalls(project).length, 2);
    assert.deepEqual(pairLines(first).map((line) => line.split(':')[0]), ['- phone-360 dark', '- phone-360 light']);
    assert.deepEqual(pairLines(second).map((line) => line.split(':')[0]), ['- web-1440 dark', '- web-1440 light']);
    assert.match(first, /part 1 of 2/);
    assert.match(second, /part 2 of 2[\s\S]*do not review the code again/);
    assert.equal(commits(project), 2);
  });

  it('counts the findings of every part, and gives the fixer all of the reports', async () => {
    const found = ['Blocking findings', '1. The web header is missing.', '', 'Compared:', PAIRS[0], PAIRS[1], '', 'Blocking: 1'].join('\n');
    const project = splitProject({ '1:reviewer:1': { say: PHONE }, '1:reviewer:2': { say: found }, '1:fixer:1': { writes: { '1.txt': 'fixed' } }, '1:reviewer:3': { say: PHONE }, '1:reviewer:4': { say: WEB } });
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'done', JSON.stringify(result));
    const fixers = project.calls().filter((call) => call.role === 'fixer');
    assert.equal(fixers.length, 1);
    assert.match(fixers[0].prompt, /The web header is missing/);
    assert.match(fixers[0].prompt, /phone-360-dark\.png/);
    assert.equal(reviewerCalls(project).length, 4);
  });

  it('asks again only for the part that left a pair out', async () => {
    const project = splitProject({ '1:reviewer:1': { say: PHONE }, '1:reviewer:2': { say: 'Looks fine.\n\nBlocking: 0' }, '1:reviewer:3': { say: WEB } });
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(reviewerCalls(project).length, 3);
    const third = reviewerCalls(project)[2].prompt;
    assert.match(third, /part 2 of 2/);
    assert.match(third, /Your previous report was sent back by the script because:[\s\S]*did not compare web-1440 dark/);
    assert.doesNotMatch(third, /did not compare phone-360/);
  });

  it('commits nothing while one part never compares its pairs', async () => {
    const project = splitProject({ '1:reviewer:1': { say: PHONE }, default: { say: 'Looks fine.\n\nBlocking: 0' } });
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'stopped', JSON.stringify(result));
    assert.match(JSON.stringify(result), /did not compare the whole design after 2 more tries/);
    assert.equal(reviewerCalls(project).length, 4, 'two parts, then two more tries of the second');
    assert.equal(commits(project), 1, 'nothing was committed');
  });

  it('stops when a part has no Blocking line, so that another part cannot answer for it', async () => {
    // The first part of every try (calls 1, 3, 5: the run repeats a review without the line) has none; the second has one.
    const bare = { say: ['Compared:', PAIRS[2], PAIRS[3]].join('\n') };
    const project = splitProject({ '1:reviewer:1': bare, '1:reviewer:3': bare, '1:reviewer:5': bare, default: { say: WEB } });
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'stopped', JSON.stringify(result));
    assert.match(JSON.stringify(result), /has no \\"Blocking: <number>\\" line|has no "Blocking: <number>" line/);
    assert.equal(commits(project), 1);
  });

  it('sends a screenshot copied under the name of another viewport back to be fixed, before any review', async () => {
    const project = designProject();
    writeFileSync(join(project.root, 'e2e.mjs'), E2E_SHOTS.replace("'.png', name)", "'.png', 'one picture')"));
    git(project.root, 'commit', '-q', '-a', '--amend', '--no-edit');
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'stopped', JSON.stringify(result));
    assert.match(result.reason, /copied under the name of another viewport/);
    assert.equal(reviewerCalls(project).length, 0);
    assert.match(project.calls().find((call) => call.role === 'fixer').prompt, /are the same picture under different viewport names/);
  });

  // The build saves a phone light shot the design has no reference for (round 5, arm 2, bucket 5: light Polish shots, a dark-only Polish frame).
  const WITHOUT_PHONE_LIGHT_REF = REF_NAMES.filter((name) => name !== 'phone-360-light');
  const THREE_SHOTS = SHOT_NAMES.filter((name) => name !== 'home-phone-360-light');
  const E2E_THREE_SHOTS = `import { mkdirSync, writeFileSync } from 'node:fs';\nmkdirSync('e2e-out', { recursive: true });\nfor (const name of ${JSON.stringify(THREE_SHOTS)}) writeFileSync('e2e-out/' + name + '.png', name);\n`;
  const COMPLETE_THREE = ['Compared:', ...PAIRS.filter((line) => !line.includes('home-phone-360-light')), '', 'Blocking: 0'].join('\n');
  const fixerCalls = (project) => project.calls().filter((call) => call.role === 'fixer');

  it('sends a screenshot with no reference to the fixer, which takes it out of the e2e test, instead of asking the reviewer', async () => {
    const project = designProject({
      refNames: WITHOUT_PHONE_LIGHT_REF,
      scenario: {
        '1:reviewer:1': { say: COMPLETE },
        '1:fixer:1': { writes: { 'e2e.mjs': E2E_THREE_SHOTS }, removes: ['e2e-out/home-phone-360-light.png'] },
        '1:reviewer:2': { say: COMPLETE_THREE },
      },
    });
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(fixerCalls(project).length, 1);
    assert.match(fixerCalls(project)[0].prompt, /has no reference image for: phone-360 light \(home-phone-360-light\.png\)/);
    assert.match(fixerCalls(project)[0].prompt, /Decision policy/);
    assert.equal(reviewerCalls(project).length, 2, 'one review before the fix and one after it, no "asking the reviewer again"');
    assert.ok(project.output.some((line) => /the fixer takes them out of the e2e test/.test(line)));
    assert.ok(!project.output.some((line) => /asking the reviewer again/.test(line)));
    assert.equal(commits(project), 2, 'the bucket was committed');
  });

  it('goes to the fixer only once: when the screenshot is still there, the old stop stays', async () => {
    const project = designProject({
      refNames: WITHOUT_PHONE_LIGHT_REF,
      scenario: { default: { say: COMPLETE }, '1:fixer:1': { writes: { 'note.txt': 'the fixer left the screenshot' } } },
    });
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'stopped', JSON.stringify(result));
    assert.match(JSON.stringify(result), /did not compare the whole design after 2 more tries/);
    assert.equal(fixerCalls(project).length, 1, 'the fixer is asked once, not again');
    assert.equal(commits(project), 1, 'nothing was committed');
  });

  it('treats the light shot compared with a dark reference as no comparison (the bucket 7 instruction of the experiment)', async () => {
    const wrong = ['Compared:', '- home-web-1440-dark.png <-> web-1440-dark.png: same', '- home-web-1440-light.png <-> hero-mockup.png: same', '- home-phone-360-dark.png <-> phone-360-dark.png: same', '- home-phone-360-light.png <-> phone-360-light.png: same', '', 'Blocking: 0'].join('\n');
    const project = designProject({ scenario: { '1:reviewer:1': { say: wrong }, '1:reviewer:2': { say: COMPLETE } } });
    assert.equal((await project.run({ env: ENV_DESIGN })).status, 'done');
    assert.match(reviewerCalls(project)[1].prompt, /did not compare web-1440 light/);
  });

  it('catches the claim "there is no light reference" when light references exist', async () => {
    const claim = ['Compared:', ...PAIRS, '', 'The light phone is a flat grey; there is no light reference image, so I cannot tell.', '', 'Blocking: 0'].join('\n');
    const project = designProject({ scenario: { '1:reviewer:1': { say: claim }, '1:reviewer:2': { say: COMPLETE } } });
    assert.equal((await project.run({ env: ENV_DESIGN })).status, 'done');
    assert.match(reviewerCalls(project)[1].prompt, /says there is no light reference/);
  });

  it('stops for the user on a [spec-conflict] finding, and sends nothing to a fixer', async () => {
    const conflict = ['Compared:', ...PAIRS, '', 'Blocking findings', '1. [spec-conflict] `design/home/README.md:1` says the phones are always dark, but `web-1440-light.png` shows them light.', '', 'Blocking: 1'].join('\n');
    const project = designProject({ scenario: { '1:reviewer:1': { say: conflict } } });
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'stopped', JSON.stringify(result));
    assert.match(JSON.stringify(result), /conflict between the written spec and the design, which only you can decide/);
    assert.equal(project.calls().filter((call) => call.role === 'fixer').length, 0);
    assert.equal(reviewerCalls(project).length, 1);
    assert.equal(commits(project), 1);
  });

  // `- Design images: <node> = <name>, ...`: the driver exports the reference images from Figma itself (REST, no model) before the
    // bucket is built, so a plan that starts from a Figma link needs no hand-made design pack.
    const IMAGE_LINE = '- Design images: 1:1 = web-1440-dark, 2:2 = web-1440-light, 3:3 = phone-360-dark, 4:4 = phone-360-light';
    const withImageLine = (project, line = IMAGE_LINE) => {
      const plan = join(project.root, 'PLAN.md');
      writeFileSync(plan, readFileSync(plan, 'utf8').replace('- Design: design/home', `- Design: design/home\n${line}`));
      // The Sources step has run in these tests: the state already holds the Figma file.
      mkdirSync(join(project.root, '.claude', 'factory'), { recursive: true });
      writeFileSync(join(project.root, '.claude', 'factory', 'driver-state.json'), JSON.stringify({ buckets: {}, sources: { spec: 'design/figma-spec.json', fileKey: 'FILEKEY123456789012345', readAt: 'T' } }));
      git(project.root, 'add', '-A');
      git(project.root, 'commit', '-q', '--amend', '--no-edit');
    };
    const imageServer = async () => {
      const asked = [];
      const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('ref')]);
      const server = createServer((request, response) => {
        const url = new URL(request.url, 'http://127.0.0.1');
        if (url.pathname.startsWith('/img/')) return response.writeHead(200).end(png);
        asked.push({ path: url.pathname, ids: url.searchParams.get('ids'), token: request.headers['x-figma-token'] });
        const images = Object.fromEntries(url.searchParams.get('ids').split(',').map((id) => [id, `http://127.0.0.1:${server.address().port}/img/${id.replace(':', '-')}`]));
        return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ err: null, images }));
      });
      await new Promise((done) => server.listen(0, '127.0.0.1', done));
      return { asked, base: `http://127.0.0.1:${server.address().port}/v1`, close: () => server.close() };
    };

    it('exports the reference images the bucket asks for, before the build, and says so', async () => {
      const stand = await imageServer();
      try {
        const project = designProject({ refs: false });
        withImageLine(project);
        const result = await project.run({ env: { ...ENV_DESIGN, FIGMA_TOKEN: 'test-token', FIGMA_API_BASE: stand.base } });
        for (const name of REF_NAMES) assert.ok(existsSync(join(project.root, 'design', 'home', `${name}.png`)), `${name}.png was exported`);
        assert.equal(stand.asked.length, 1, 'one call for all four nodes');
        assert.deepEqual(stand.asked[0], { path: '/v1/images/FILEKEY123456789012345', ids: '1:1,2:2,3:3,4:4', token: 'test-token' });
        assert.match(project.output.join('\n'), /Bucket 1: exported 4 reference image\(s\) from Figma into design\/home: web-1440-dark\.png, web-1440-light\.png, phone-360-dark\.png, phone-360-light\.png\./);
        assert.doesNotMatch(JSON.stringify(result), /no reference images/, 'the folder is not empty when the stop looks');
      } finally {
        stand.close();
      }
    });
    it('stops before any worker, with the fix, when the images are asked for and there is no token', async () => {
      const project = designProject({ refs: false });
      withImageLine(project);
      const result = await project.run({ env: { ...ENV_DESIGN, FIGMA_TOKEN: '' } });
      assert.equal(result.status, 'stopped');
      assert.match(result.reason, /Bucket 1: Design images: the bucket needs 4 reference image\(s\) from Figma, but the FIGMA_TOKEN environment variable is not set/);
      assert.equal(project.calls().length, 0);
      assert.equal(existsSync(join(project.root, 'design', 'home', 'web-1440-dark.png')), false);
    });
    it('stops on a bad Design images line without calling Figma', async () => {
      const project = designProject({ refs: false });
      withImageLine(project, '- Design images: 1:1 = landscape-740-dark');
      const result = await project.run({ env: { ...ENV_DESIGN, FIGMA_TOKEN: 'test-token' } });
      assert.equal(result.status, 'stopped');
      assert.match(result.reason, /Design images: "landscape-740-dark" does not end in <device>-<width>-<theme>/);
      assert.equal(project.calls().length, 0);
    });
    it('does not ask Figma again when the images are in the folder, and keeps them', async () => {
      const stand = await imageServer();
      try {
        const project = designProject({ refs: true });
        withImageLine(project);
        await project.run({ env: { ...ENV_DESIGN, FIGMA_TOKEN: 'test-token', FIGMA_API_BASE: stand.base } });
        assert.equal(stand.asked.length, 0);
        assert.equal(readFileSync(join(project.root, 'design', 'home', 'web-1440-dark.png'), 'utf8'), 'png');
      } finally {
        stand.close();
      }
    });

    it('stops before any review when the Design folder has no reference images, or the bucket made no screenshots', async () => {
    const noRefs = designProject({ refs: false });
    const first = await noRefs.run({ env: ENV_DESIGN });
    assert.equal(first.status, 'stopped');
    assert.match(JSON.stringify(first), /that folder has no reference images/);
    assert.equal(reviewerCalls(noRefs).length, 0);
    const noShots = designProject({ saveShots: false });
    const second = await noShots.run({ env: ENV_DESIGN });
    assert.equal(second.status, 'stopped', JSON.stringify(second));
    assert.match(JSON.stringify(second), /produced no screenshots to compare/);
    assert.equal(reviewerCalls(noShots).length, 0);
  });

  it('refuses at preflight a plan whose Design bucket is not marked E2E: yes, and one that names design images without a Design line', async () => {
    const noE2e = designProject({ e2e: false });
    const first = await noE2e.run({ env: ENV_DESIGN });
    assert.equal(first.status, 'not-ready', JSON.stringify(first));
    assert.match(JSON.stringify(first), /has a \\"Design:\\" line but is not marked \\"E2E: yes\\"/);
    assert.equal(noE2e.calls().length, 0, 'no worker was started');
    const unnamed = makeProject({ names: ['Alpha'], review: {} });
    const plan = readFileSync(join(unnamed.root, 'PLAN.md'), 'utf8').replace('- Done when: file 1.txt exists (Alpha).', '- Done when: file 1.txt exists (Alpha).\n- Verify by: the page matches `design/home/web-1440-light.png`.\n- E2E: yes');
    writeFileSync(join(unnamed.root, 'PLAN.md'), plan);
    git(unnamed.root, 'add', '-A');
    git(unnamed.root, 'commit', '-q', '--amend', '--no-edit');
    const second = await unnamed.run({ env: ENV_DESIGN });
    assert.equal(second.status, 'not-ready', JSON.stringify(second));
    assert.match(JSON.stringify(second), /names design images but has no \\"Design: <folder>\\" line/);
  });

  it('rejects a review whose text lists every pair but whose Claude Code log shows a reference was never opened', async () => {
    const opened = readsOf(claudeRead, ['home-web-1440-dark', 'web-1440-dark', 'home-web-1440-light', 'home-phone-360-dark', 'phone-360-dark', 'home-phone-360-light', 'phone-360-light']);
    const project = designProject({ scenario: { '1:reviewer:1': { say: [...opened, COMPLETE].join('\n') }, '1:reviewer:2': { say: [...opened, claudeRead('design/home/web-1440-light.png'), COMPLETE].join('\n') } } });
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(reviewerCalls(project).length, 2);
    assert.match(reviewerCalls(project)[1].prompt, /never opened the light reference \(web-1440-light\.png\)/);
  });

  it('does the same for an OpenCode log (a local model), and passes when everything was opened', async () => {
    const all = readsOf(opencodeRead, [...SHOT_NAMES, ...REF_NAMES]);
    const project = designProject({ scenario: { '1:reviewer:1': { say: [...all.filter((line) => !line.includes('phone-360-light.png') || line.includes('home-phone')), COMPLETE].join('\n') }, '1:reviewer:2': { say: [...all, COMPLETE].join('\n') } } });
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(reviewerCalls(project).length, 2);
    assert.match(reviewerCalls(project)[1].prompt, /never opened the light reference \(phone-360-light\.png\)/);
  });

  it('does not touch a bucket that has no Design line', async () => {
    const project = makeProject({ names: ['Alpha'], review: {} });
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.doesNotMatch(reviewerCalls(project)[0].prompt, /The design this bucket implements/);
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
    assert.match(free.output.join('\n'), /Supervisor 1 of any number: looking into .* \(no cap of its own\)/);
    assert.match(free.output.join('\n'), /The supervisor already tried this blocker 2 times and it came back: the run stays stopped\./);
    assert.doesNotMatch(free.output.join('\n'), /was already called/);

    const off = makeProject({ names: ['Alpha'], scenario });
    withSupervisor(off);
    assert.equal((await off.run({ env: { ...ENV, FACTORY_SUPERVISOR: 'off' } })).status, 'stopped');
    assert.equal(supervisorCalls(off).length, 0, 'factory.supervisor = off');

    const dollars = makeProject({ names: ['Alpha'], scenario });
    withSupervisor(dollars);
    await dollars.run({ env: { ...ENV, FACTORY_SUPERVISOR_CALLS: '1' } });
    assert.match(dollars.output.join('\n'), /\(at most 1\.5 dollars\)/, 'the default cost cap');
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

describe('limits, retries and escalation', () => {
  const reportOf = (project) => readFileSync(join(project.root, '.claude', 'factory', 'report.md'), 'utf8');
  const roles = (project) => project.calls().map((call) => call.role);

  it('tries the builder again after a crash; the second attempt may only finish the report and is told the files may be partly changed', async () => {
    // The first attempt builds everything and dies before the handoff; the second writes the same file, so only the handoff is new.
    const project = makeProject({ names: ['Alpha'], limits: { maxAttempts: 2 }, scenario: { '1:builder:1': { writes: { '1.txt': 'built 1' }, crashAfterWrite: true } } });
    const result = await project.run();
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.deepEqual(roles(project), ['builder', 'builder']);
    assert.match(project.calls()[1].prompt, /partly changed/);
    assert.ok(project.output.some((line) => /builder attempt 1 of 2 failed/.test(line)));
  });

  it('stops with a report after the attempts are used up and says how many there were', async () => {
    const project = makeProject({ names: ['Alpha'], limits: { maxAttempts: 2 }, scenario: { '1:builder': { exit: 3 } } });
    assert.equal((await project.run()).status, 'stopped');
    assert.deepEqual(roles(project), ['builder', 'builder']);
    assert.match(reportOf(project), /exit code 3\)\. \(after 2 attempts\)/);
    assert.equal(git(project.root, 'log', '--format=%s', 'main..HEAD'), '');
  });

  it('hands the bucket to the escalation worker once the builder attempts are used up, and shows it as its own row in the table', async () => {
    const project = makeProject({
      names: ['Alpha'], limits: { maxAttempts: 2 }, extraWorkers: { escalation: { tool: 'strong', side: 'paid' } },
      scenario: { '1:builder': { exit: 3 }, '1:escalation': { writes: { '1.txt': 'built 1' } } }
    });
    const result = await project.run();
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.deepEqual(roles(project), ['builder', 'builder', 'escalation']);
    assert.match(project.calls()[2].prompt, /partly changed/);
    const usage = readFileSync(join(project.root, '.claude', 'factory', 'usage.md'), 'utf8');
    assert.match(usage, /\| escalation \| strong \|/);
  });

  it('stops when the escalation worker fails too, and the report says it was tried', async () => {
    const project = makeProject({
      names: ['Alpha'], limits: { maxAttempts: 2 }, extraWorkers: { escalation: { tool: 'strong', side: 'paid' } },
      scenario: { '1:builder': { exit: 3 }, '1:escalation': { exit: 4 } }
    });
    assert.equal((await project.run()).status, 'stopped');
    assert.match(reportOf(project), /escalation worker failed \(exit code 4\)\. \(the escalation worker was tried after 2 builder attempts\)/);
  });

  it('does not start any worker when the prompt is over the limit, and does not try the same worker again', async () => {
    const project = makeProject({ names: ['Alpha'], limits: { maxAttempts: 3, maxPromptTokens: 50 } });
    assert.equal((await project.run()).status, 'stopped');
    assert.equal(project.calls().length, 0, 'no worker was started');
    assert.match(reportOf(project), /over the limit of 50/);
    assert.equal(project.output.filter((line) => /builder attempt/.test(line)).length, 1, 'one attempt, not three');
    assert.ok(readdirSync(join(project.root, '.claude', 'factory', 'prompts')).length === 1, 'the prompt file is kept for a look');
  });

  it('sends a prompt that is too large for the builder straight to the escalation worker, which has no limit of its own here', async () => {
    const project = makeProject({
      names: ['Alpha'], limits: { maxAttempts: 2 },
      worker: { side: 'local' }, extraWorkers: { escalation: { tool: 'strong', side: 'paid' } },
      scenario: { '1:escalation': { writes: { '1.txt': 'built 1' } } }
    });
    // The local default limit is 25,000 tokens; make the builder's prompt exceed it with a long goal in the plan.
    const plan = readFileSync(join(project.root, 'PLAN.md'), 'utf8');
    writeFileSync(join(project.root, 'PLAN.md'), plan.replace('- Goal: build Alpha.', `- Goal: build Alpha. ${'filler '.repeat(16000)}`));
    git(project.root, 'commit', '-q', '-am', 'long plan');
    const result = await project.run();
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.deepEqual(roles(project), ['escalation']);
  });

  it('counts a builder call that changes no file and writes no handoff as a failed attempt', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder': { writes: {}, handoff: 'none' } } });
    assert.equal((await project.run()).status, 'stopped');
    assert.match(reportOf(project), /changed no files and wrote no handoff/);
  });

  it('stages a bucket that moved a file a second time, after a fix round (round 6, bucket 16)', async () => {
    const project = makeProject({
      names: ['Alpha'],
      review: {},
      scenario: {
        '1:builder:1': { writes: { 'moved.txt': 'the same content\n' }, gitRemoves: ['old.txt'] },
        '1:reviewer:1': { say: 'Plan used: yes\n\n1. [bug] something is wrong\n\nBlocking: 1' },
        '1:fixer:1': { writes: { 'moved.txt': 'the same content\nfixed\n' } },
      },
    });
    writeFileSync(join(project.root, 'old.txt'), 'the same content\n');
    git(project.root, 'add', 'old.txt');
    git(project.root, 'commit', '-q', '--amend', '--no-edit');
    const result = await project.run({ env: { ...ENV, REVIEW_MODE: 'advisory' } });
    assert.equal(result.status, 'done', `${JSON.stringify(result)}\n${project.output.join('\n')}`);
    assert.equal(project.calls().filter((call) => call.role === 'fixer').length, 1, 'the review sent the bucket back once');
    const changed = git(project.root, 'show', '--name-status', '--no-renames', '--format=', 'HEAD').split('\n');
    assert.ok(changed.includes('D\told.txt'), changed.join('\n'));
    assert.ok(changed.includes('A\tmoved.txt'), changed.join('\n'));
  });

  it('does not count a repeated builder call as failed when the bucket is already built and its handoff says done (round 5, buckets 9 and 10)', async () => {
    // The first run ends in the review loop: the reviewer keeps finding a blocking problem, the run stops after the fix rounds, and
    // the bucket goes back to the build step. The second run calls the builder again, and it has nothing left to change.
    const blocking = { say: 'Plan used: yes\n\n1. [bug] something is wrong\n\nBlocking: 1' };
    const project = makeProject({
      names: ['Alpha'],
      review: {},
      scenario: {
        '1:reviewer:1': blocking,
        '1:reviewer:2': blocking,
        '1:reviewer:3': blocking,
        '1:reviewer:4': blocking,
        '1:builder:2': { writes: {}, handoff: 'none', say: 'The bucket was already built; there is nothing to change.\n\nStatus: done' },
      },
    });
    const env = { ...ENV, REVIEW_MODE: 'advisory' };
    const first = await project.run({ env });
    assert.equal(first.status, 'stopped', JSON.stringify(first));
    assert.match(JSON.stringify(first), /still finds problems after 3 fix rounds/);
    const second = await project.run({ env });
    assert.equal(second.status, 'done', project.output.join('\n'));
    assert.equal(project.calls().filter((call) => call.role === 'builder').length, 2);
    const [fresh, restarted] = project.calls().filter((call) => call.role === 'builder').map((call) => call.prompt);
    assert.doesNotMatch(fresh, /something is wrong/);
    assert.match(restarted, /The last review of this bucket still had open findings[\s\S]*\[bug\] something is wrong/);
    assert.ok(project.output.some((line) => /found nothing left to build/.test(line)));
  });

  it('tells the worker to name each changed file by its full path in the handoff, and the stop message says so when it did not', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { writes: { '1.txt': 'built 1', 'sneaky.txt': 'x' }, hideFromHandoff: ['sneaky.txt'] }, '1:fixer': { hideFromHandoff: ['sneaky.txt'] } } });
    assert.equal((await project.run()).status, 'stopped');
    assert.match(project.calls()[0].prompt, /full path from the project folder/);
    assert.match(readFileSync(join(project.root, '.claude', 'factory', 'report.md'), 'utf8'), /full path from the project folder; a short form/);
  });

  it('tells a fixer that the handoff must list every file of the bucket, not only the files of the fix', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { writes: { FAIL: 'x', '1.txt': 'built 1' } }, '1:fixer:1': { removes: ['FAIL'] } } });
    assert.equal((await project.run()).status, 'done');
    const fixer = project.calls().find((call) => call.role === 'fixer');
    assert.match(fixer.prompt, /every file of this bucket that differs from the last commit/);
  });

  it('records the estimated prompt size in each usage record', async () => {
    const project = makeProject({ names: ['Alpha'] });
    assert.equal((await project.run()).status, 'done');
    const record = JSON.parse(readFileSync(join(project.root, '.claude', 'factory', 'usage.jsonl'), 'utf8').split('\n').filter(Boolean)[0]);
    assert.equal(record.promptTokens, Math.ceil(record.promptChars / 4));
  });

  it('reads the limits from the settings file, with the defaults of two attempts and no explicit prompt limit', () => {
    const base = mkdtempSync(join(tmpdir(), 'factory-limits-'));
    roots.push(base);
    mkdirSync(join(base, '.claude'), { recursive: true });
    const write = (data) => writeFileSync(join(base, '.claude', 'orchestrator.json'), JSON.stringify(data));
    const workers = { builder: { command: ['x'], side: 'local' } };
    write({ workers });
    const defaults = { maxPromptTokens: null, maxAttempts: 2, maxOutputChars: 200000, checkTimeoutSeconds: 600, e2eTimeoutSeconds: 1200, reviewPairsPerCall: 6, crawlTimeoutSeconds: 2700 };
    assert.deepEqual(loadOrchestratorConfig(base).limits, defaults);
    write({ workers, limits: { maxAttempts: 1, maxPromptTokens: 20000 } });
    assert.deepEqual(loadOrchestratorConfig(base).limits, { ...defaults, maxPromptTokens: 20000, maxAttempts: 1 });
    write({ workers, limits: { maxAttempts: 0, maxPromptTokens: 'many' } });
    const bad = loadOrchestratorConfig(base);
    assert.equal(bad.problems.filter((problem) => /limits\./.test(problem)).length, 2);
    assert.deepEqual(bad.limits, defaults);
  });
});

describe('recovery: a second run after each kind of stop', () => {
  const REVIEWED = { ...ENV, REVIEW_MODE: 'required' };
  const roles = (project) => project.calls().map((call) => call.role);
  const commits = (project) => git(project.root, 'log', '--format=%s', 'main..HEAD').split('\n').filter(Boolean);

  it('a handoff that leaves a changed file unlisted: a fixer corrects it in the same run, with no rebuild and one commit', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { writes: { '1.txt': 'built 1', 'sneaky.txt': 'x' }, hideFromHandoff: ['sneaky.txt'] } } });
    const result = await project.run();
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.deepEqual(roles(project), ['builder', 'fixer']);
    assert.equal(commits(project).length, 1);
  });

  it('the same after the unlisted file never gets listed: the stop leaves a state a second run can finish from', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { writes: { '1.txt': 'built 1', 'sneaky.txt': 'x' }, hideFromHandoff: ['sneaky.txt'] }, '1:fixer': { hideFromHandoff: ['sneaky.txt'] } } });
    assert.equal((await project.run()).status, 'stopped');
    project.setScenario({});
    const second = await project.run();
    assert.equal(second.status, 'done', JSON.stringify(second));
    assert.equal(commits(project).length, 1);
  });

  it('a review fix round that leaves the handoff incomplete (the bucket is already staged): a fixer corrects it and the same run finishes with one commit', async () => {
    const project = makeProject({
      names: ['Alpha'], review: {},
      scenario: {
        '1:reviewer:1': { say: 'Other findings\n1. [bug] 1.txt:1 unhandled input\n\nBlocking: 0' },
        '1:fixer:1': { writes: { '1.txt': 'fixed 1' }, hideFromHandoff: ['1.txt'] },
      },
    });
    const first = await project.run({ env: REVIEWED });
    assert.equal(first.status, 'done', JSON.stringify(first));
    assert.deepEqual(roles(project), ['builder', 'reviewer', 'fixer', 'fixer', 'reviewer'], 'the second fixer only corrects the handoff, then the review runs again');
    assert.match(project.calls()[3].prompt, /does not list these changed files:\s*- 1\.txt/);
    assert.equal(commits(project).length, 1);
    assert.equal(git(project.root, 'status', '--short', '--untracked-files=no'), '', 'no tracked file is left staged or modified');
  });

  it('a reviewer that crashed: the second run only reviews again, it does not rebuild', async () => {
    const project = makeProject({ names: ['Alpha'], review: {}, scenario: { '1:reviewer:1': { exit: 3 } } });
    assert.equal((await project.run({ env: REVIEWED })).status, 'stopped');
    const second = await project.run({ env: REVIEWED });
    assert.equal(second.status, 'done', JSON.stringify(second));
    assert.deepEqual(roles(project), ['builder', 'reviewer', 'reviewer']);
    assert.equal(commits(project).length, 1);
  });

  it('a commit hook that refused: once the hook lets it through, the second run only commits, it does not rebuild', async () => {
    const project = makeProject({ names: ['Alpha'] });
    const hook = join(project.root, '.git', 'hooks', 'pre-commit');
    writeFileSync(hook, '#!/bin/sh\necho "hook says no" >&2\nexit 1\n', { mode: 0o755 });
    assert.equal((await project.run()).status, 'stopped');
    writeFileSync(hook, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const second = await project.run();
    assert.equal(second.status, 'done', JSON.stringify(second));
    assert.deepEqual(roles(project), ['builder']);
    assert.equal(commits(project).length, 1);
  });

  it('a builder that is blocked: the report says where to write the answer, and a second run gives the answer to the worker', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { handoff: 'blocked' } } });
    assert.equal((await project.run()).status, 'stopped');
    const report = readFileSync(join(project.root, '.claude', 'factory', 'report.md'), 'utf8');
    assert.match(report, /which format do you want\?/);
    assert.match(report, /\.claude[\\/]factory[\\/]answers[\\/]1\.md/);
    mkdirSync(join(project.root, '.claude', 'factory', 'answers'), { recursive: true });
    writeFileSync(join(project.root, '.claude', 'factory', 'answers', '1.md'), 'Use the JSON format, one file per bucket.\n');
    const second = await project.run();
    assert.equal(second.status, 'done', JSON.stringify(second));
    const prompts = project.calls().filter((call) => call.role === 'builder').map((call) => call.prompt);
    assert.equal(prompts.length, 2);
    assert.doesNotMatch(prompts[0], /Use the JSON format/);
    assert.match(prompts[1], /The user's answers to your earlier questions[\s\S]*Use the JSON format, one file per bucket\./);
  });

  it('the answers file goes to the builder, and to the reviewer as decisions to judge against', async () => {
    const project = makeProject({ names: ['Alpha'], review: {} });
    mkdirSync(join(project.root, '.claude', 'factory', 'answers'), { recursive: true });
    writeFileSync(join(project.root, '.claude', 'factory', 'answers', '1.md'), 'Remember: the JSON format.\n');
    assert.equal((await project.run({ env: REVIEWED })).status, 'done');
    const byRole = Object.fromEntries(project.calls().map((call) => [call.role, call.prompt]));
    assert.match(byRole.builder, /The user's answers to your earlier questions[\s\S]*Remember: the JSON format\./);
    assert.match(byRole.reviewer, /Decisions given to the builder[\s\S]*does not excuse a bug[\s\S]*Remember: the JSON format\./);
  });

  it('the script\'s own answer of an unattended run is no decision, so the reviewer does not get it', async () => {
    const project = makeProject({ names: ['Alpha'], review: {} });
    mkdirSync(join(project.root, '.claude', 'factory', 'answers'), { recursive: true });
    writeFileSync(join(project.root, '.claude', 'factory', 'answers', '1.md'), `${autoAnswerText('which format do you want?')}\n`);
    assert.equal((await project.run({ env: REVIEWED })).status, 'done');
    const byRole = Object.fromEntries(project.calls().map((call) => [call.role, call.prompt]));
    assert.match(byRole.builder, /Nobody answers during an unattended run/);
    assert.doesNotMatch(byRole.reviewer, /Nobody answers during an unattended run/);
  });
});

describe('after a time-out', () => {
  const usedTool = JSON.stringify({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npx playwright test' } }] } });
  const planLine = (project, line) => {
    const plan = readFileSync(join(project.root, 'PLAN.md'), 'utf8').replace('- Done when: file 1.txt exists (Alpha).', `- Done when: file 1.txt exists (Alpha).\n${line}`);
    writeFileSync(join(project.root, 'PLAN.md'), plan);
    git(project.root, 'commit', '-q', '-a', '-m', 'plan');
  };

  it('tells the next builder that the last attempt ran out of time, what it did last and where its log is', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { early: [usedTool], sleepMs: 60000 } }, worker: { timeoutSeconds: 4 }, limits: { maxAttempts: 2 } });
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
    const [first, second] = project.calls().map((call) => call.prompt);
    assert.doesNotMatch(first, /ran out of time/);
    assert.match(second, /The last attempt ran out of time[\s\S]*1-builder-1\.log[\s\S]*Bash: npx playwright test/);
  });

  it('gives a bucket with a "Time limit:" line that much time', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { sleepMs: 5000 } }, worker: { timeoutSeconds: 3 } });
    planLine(project, '- Time limit: 40 s');
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
  });

  it('ends a check that runs past its limit, and gives the fixer the log of its whole output', async () => {
    const project = makeProject({ names: ['Alpha'], limits: { maxAttempts: 1, checkTimeoutSeconds: 3 }, scenario: { '1:builder:1': { writes: { SLOW: 'x', '1.txt': 'built 1' } }, '1:fixer:1': { removes: ['SLOW'] } } });
    writeFileSync(join(project.root, 'check.mjs'), 'import { existsSync } from \'node:fs\';\nif (existsSync(\'SLOW\')) { console.log(\'waiting for the browser\'); await new Promise((resolve) => setTimeout(resolve, 8000)); }\n');
    git(project.root, 'commit', '-q', '-a', '-m', 'check');
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
    const fixer = project.calls().find((call) => call.role === 'fixer');
    assert.match(fixer.prompt, /stopped after 3 s[\s\S]*Full output: .*1-check-test\.log/);
  });

  it('asks the supervisor for the cause and a split after two time-outs of a bucket', async () => {
    const project = makeProject({ names: ['Alpha'], settings: { supervisor: true }, worker: { timeoutSeconds: 3 }, limits: { maxAttempts: 2 }, scenario: { '1:builder': { sleepMs: 60000 }, 'supervisor:supervisor:1': { handoff: 'none', stdout: ['Status: not fixed: the bucket is too large'] } } });
    assert.equal((await project.run()).status, 'stopped');
    const { prompt } = project.allCalls().find((call) => call.role === 'supervisor');
    assert.match(prompt, /## Time-outs[\s\S]*Bucket 1: 2 worker calls ran out of time[\s\S]*1-builder-2\.log[\s\S]*split/);
  });

  it('works out a time limit: the plan line first, else raised from the finished buckets, never above twice the setting', () => {
    const done = (bucket, seconds, extra = {}) => ({ bucket, role: 'builder', exit: 0, timedOut: false, seconds, ...extra });
    assert.equal(timeLimitFor({ planText: '- Time limit: 45 min', configured: 900 }).seconds, 2700);
    assert.equal(timeLimitFor({ planText: '- Time limit: 1 h', configured: 900 }).seconds, 3600);
    assert.equal(timeLimitFor({ planText: '', configured: 900 }).seconds, 900);
    assert.equal(timeLimitFor({ planText: '', configured: 900, records: [done('1', 800), done('2', 700)] }).seconds, 1800);
    assert.equal(timeLimitFor({ planText: '', configured: 900, records: [done('1', 100), done('2', 120)] }).seconds, 900);
    assert.equal(timeLimitFor({ planText: '', configured: 900, records: [done('1', 800, { timedOut: true }), done('2', 100)] }).seconds, 900);
  });
});

describe('project conventions reach the workers', () => {
  const put = (project, files) => {
    for (const [file, text] of Object.entries(files)) writeFileSync(join(project.root, file), text);
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '-m', 'conventions');
  };
  const withLayoutLine = (project) => {
    const plan = readFileSync(join(project.root, 'PLAN.md'), 'utf8').replace('**Goal:** Build the demo.', '**Goal:** Build the demo.\n\n**Layout check:** `node layout.mjs`');
    put(project, { 'PLAN.md': plan, 'layout.mjs': 'import { existsSync } from \'node:fs\';\nif (existsSync(\'LOOSE\')) { console.log(\'layout: LOOSE is a loose file\'); process.exit(1); }\n' });
  };

  it('puts the convention sections of the project files into the builder and the reviewer prompt', async () => {
    const project = makeProject({ names: ['Alpha'], review: {} });
    put(project, {
      'AGENTS.md': '# Demo\n\n**Conventions**\n- Every component folder has an index file.\n\n**Known quirks**\n- QUIRK-LINE\n\n## Commands\n\n```\nnode check.mjs   # test\n```\n',
      'README.md': '# Demo\n\n## Project structure\n\n```\n# src/ holds the code\n```\n### Features\n- one folder per feature\n\n## License\nLICENSE-LINE\n',
      'CLAUDE.md': '@AGENTS.md\n',
    });
    assert.equal((await project.run({ env: { ...ENV, REVIEW_MODE: 'advisory' } })).status, 'done', project.output.join('\n'));
    for (const role of ['builder', 'reviewer']) {
      const { prompt } = project.calls().find((call) => call.role === role);
      assert.match(prompt, /## Project conventions[\s\S]*Every component folder has an index file[\s\S]*src\/ holds the code[\s\S]*one folder per feature/, role);
      assert.match(prompt, /CLAUDE\.md/, role);
      assert.doesNotMatch(prompt, /QUIRK-LINE|LICENSE-LINE/, role);
    }
  });

  it('says so when no project file has such a section', async () => {
    const project = makeProject({ names: ['Alpha'] });
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
    assert.match(project.calls()[0].prompt, /## Project conventions[\s\S]*No project file[\s\S]*neighbouring files/);
    assert.ok(project.output.some((line) => /no conventions or structure section/i.test(line)), project.output.join('\n'));
  });

  it('runs the Layout check of the Intent Anchor for a bucket, and a failure goes to a fixer', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { writes: { LOOSE: 'x', '1.txt': 'built 1' } }, '1:fixer:1': { removes: ['LOOSE'] } } });
    withLayoutLine(project);
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
    const fixer = project.calls().find((call) => call.role === 'fixer');
    assert.match(fixer.prompt, /node layout\.mjs \(from "Layout check"\)[\s\S]*LOOSE is a loose file/);
  });

  it('does not send a bucket back for a Layout check that failed before the run, and says so', async () => {
    const project = makeProject({ names: ['Alpha'] });
    put(project, { LOOSE: 'old' });
    withLayoutLine(project);
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
    assert.deepEqual(project.calls().map((call) => call.role), ['builder']);
    assert.ok(project.output.some((line) => /already fails before the run/.test(line)), project.output.join('\n'));
  });
});

describe('the changelog entry', () => {
  it('makes an entry the user set unique per bucket, because the changelog step refuses a repeated entry', async () => {
    const project = makeProject();
    writeFileSync(join(project.root, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho "$CHANGELOG_ENTRY" >> "$(git rev-parse --show-toplevel)/../outside/entries.txt"\n', { mode: 0o755 });
    const result = await project.run({ env: { ...ENV, CHANGELOG_ENTRY: 'Helpers' } });
    assert.equal(result.status, 'done', JSON.stringify(result));
    const entries = readFileSync(join(project.root, '..', 'outside', 'entries.txt'), 'utf8').split('\n').filter(Boolean);
    assert.deepEqual(entries, ['Helpers (bucket 1)', 'Helpers (bucket 2)']);
  });
});

describe('a worker that edits the changelog', () => {
  const edits = { '1.txt': 'built 1', 'CHANGELOG.md': '# Changelog\n\n## Unreleased\n- by hand\n' };

  it('is put back to its committed text when the commit hook writes the changelog itself, and the run says so', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { writes: edits } } });
    writeFileSync(join(project.root, 'CHANGELOG.md'), '# Changelog\n\n## Unreleased\n');
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '-m', 'changelog');
    writeFileSync(join(project.root, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\n# the changelog step\nexit 0\n', { mode: 0o755 });
    const result = await project.run();
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(git(project.root, 'show', 'HEAD:CHANGELOG.md'), '# Changelog\n\n## Unreleased');
    assert.ok(project.output.some((line) => /CHANGELOG\.md/.test(line) && /commit hook/.test(line)));
  });

  it('is left alone when no commit hook handles the changelog', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { writes: edits } } });
    const result = await project.run();
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.match(git(project.root, 'show', 'HEAD:CHANGELOG.md'), /by hand/);
  });

  it('is told in the prompt that the commit step writes the entry', async () => {
    const project = makeProject({ names: ['Alpha'] });
    await project.run();
    assert.match(project.calls()[0].prompt, /Do not edit CHANGELOG\.md/);
  });
});

describe('resuming', () => {
  it('after a worker died half way, a second run goes on in the same bucket and tells the worker the files may be partly changed', async () => {
    const project = makeProject({ scenario: { '1:builder:1': { crashAfterWrite: true } } });
    const first = await project.run();
    assert.equal(first.status, 'stopped');
    assert.ok(existsSync(join(project.root, '1.txt')), 'the dead worker left its file behind');
    project.setScenario({});
    const second = await project.run();
    assert.equal(second.status, 'done', JSON.stringify(second));
    assert.doesNotMatch(project.calls().at(0).prompt, /partly changed/i);
    assert.match(project.calls().at(1).prompt, /partly changed/i);
    assert.equal(git(project.root, 'log', '--format=%s', 'main..HEAD').split('\n').length, 2);
  });

  it('a finished bucket is not built again by a second run', async () => {
    const project = makeProject({ names: ['Alpha', 'Beta'], scenario: { '2:builder:1': { handoff: 'blocked' } } });
    assert.equal((await project.run()).status, 'stopped');
    project.setScenario({});
    const second = await project.run();
    assert.equal(second.status, 'done', project.output.join('\n'));
    assert.equal(project.calls().filter((call) => call.bucket === '1').length, 1, 'bucket 1 was built once');
  });

  it('with nothing left to build it says so and calls no worker', async () => {
    const project = makeProject({ names: ['Alpha'] });
    await project.run();
    const calls = project.calls().length;
    const again = await project.run();
    assert.equal(again.status, 'not-ready');
    assert.equal(project.calls().length, calls);
  });
});

describe('what a worker config can set: its environment and how much output is kept', () => {
  it('passes the "env" of a worker to that worker and to no other', async () => {
    const project = makeProject({ review: {}, worker: { env: { FACTORY_TEST_VAR: 'lean' } } });
    assert.deepEqual(loadOrchestratorConfig(project.root).workers.builder.env, { FACTORY_TEST_VAR: 'lean' });
    assert.deepEqual(loadOrchestratorConfig(project.root).workers.reviewer.env, { FACTORY_TEST_VAR: 'lean' });
    const result = await project.run();
    assert.equal(result.status, 'done', JSON.stringify(result));
    const builders = project.calls().filter((call) => call.role === 'builder');
    assert.ok(builders.length > 0);
    assert.ok(builders.every((call) => call.testVar === 'lean'));
  });

  it('gives a worker without "env" the environment of the driver, unchanged', async () => {
    const project = makeProject();
    assert.deepEqual(loadOrchestratorConfig(project.root).workers.builder.env, {});
    await project.run();
    assert.ok(project.calls().every((call) => call.testVar === null));
  });

  it('lets the "env" of a worker override a variable the driver already has', async () => {
    process.env.FACTORY_TEST_VAR = 'outer';
    try {
      const project = makeProject({ worker: { env: { FACTORY_TEST_VAR: 'inner' } } });
      await project.run();
      assert.ok(project.calls().every((call) => call.testVar === 'inner'));
    } finally {
      delete process.env.FACTORY_TEST_VAR;
    }
  });

  it('rejects an "env" that is not a plain object of text values, naming the worker', async () => {
    for (const env of [['A=1'], 'A=1', { A: 1 }, { A: null }, { '': 'x' }, { 'A=B': 'x' }]) {
      const project = makeProject({ worker: { env } });
      const result = await project.run();
      assert.equal(result.status, 'not-ready', JSON.stringify(env));
      assert.match(result.problems.join('\n'), /workers\.builder.*"env"/, JSON.stringify(env));
      assert.equal(project.calls().length, 0);
    }
  });

  it('keeps the last 200,000 characters of a worker output by default and the last "limits.maxOutputChars" when set', async () => {
    const say = 'x'.repeat(5000);
    const byDefault = makeProject({ scenario: { default: { say } } });
    assert.equal(loadOrchestratorConfig(byDefault.root).limits.maxOutputChars, 200000);
    await byDefault.run();
    assert.ok(readFileSync(join(byDefault.root, '.claude', 'factory', 'logs', '1-builder-1.log'), 'utf8').length >= 5000);
    const capped = makeProject({ scenario: { default: { say } }, limits: { maxAttempts: 1, maxOutputChars: 1000 } });
    assert.equal(loadOrchestratorConfig(capped.root).limits.maxOutputChars, 1000);
    await capped.run();
    assert.equal(readFileSync(join(capped.root, '.claude', 'factory', 'logs', '1-builder-1.log'), 'utf8').length, 1000);
  });

  it('rejects a "limits.maxOutputChars" that is not a whole number of 1 or more', async () => {
    const project = makeProject({ limits: { maxAttempts: 1, maxOutputChars: 0 } });
    const result = await project.run();
    assert.equal(result.status, 'not-ready');
    assert.match(result.problems.join('\n'), /maxOutputChars/);
  });
});

describe('clean start: a worker starts without the user\'s personal setup', () => {
  const claude = (extra = {}) => ({ tool: 'claude', side: 'paid', timeoutSeconds: 60, env: {}, command: ['claude', '-p', 'task', '--output-format', 'json'], ...extra });
  const paths = { mcp: '/p/clean/mcp.json', settings: '/p/clean/settings.json' };
  const valueOf = (command, flag) => command[command.indexOf(flag) + 1];

  it('adds the settings that skip the personal setup to a Claude worker and keeps the original command in front', () => {
    const result = cleanStartFor(claude(), 'builder', paths);
    assert.deepEqual(result.command.slice(0, 5), ['claude', '-p', 'task', '--output-format', 'json']);
    assert.equal(valueOf(result.command, '--model'), 'sonnet');
    assert.equal(valueOf(result.command, '--setting-sources'), 'project,local');
    assert.ok(result.command.includes('--disable-slash-commands'));
    assert.ok(result.command.includes('--strict-mcp-config'));
    assert.equal(valueOf(result.command, '--mcp-config'), paths.mcp);
    assert.equal(valueOf(result.command, '--settings'), paths.settings);
    assert.deepEqual(result.env, { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' });
    assert.deepEqual(result.files, { mcp: '{"mcpServers":{}}\n', settings: '{"disableClaudeAiConnectors":true}\n' });
    assert.equal(result.applied, true);
    assert.ok(result.notes.length > 0);
  });

  it('gives the reviewer fewer tools than the builder and the fixer', () => {
    assert.equal(valueOf(cleanStartFor(claude(), 'reviewer', paths).command, '--tools'), 'Bash,Read,Glob,Grep');
    for (const role of ['builder', 'fixer', 'escalation']) {
      assert.equal(valueOf(cleanStartFor(claude(), role, paths).command, '--tools'), 'Bash,Read,Write,Edit,MultiEdit,Glob,Grep');
    }
  });

  it('lets the user\'s own flags and variables win, and says nothing about what it left alone', () => {
    const own = claude({ env: { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '0' }, command: ['claude', '-p', 'task', '--model', 'opus', '--setting-sources=user', '--tools', 'Bash', '--settings', 'mine.json', '--mcp-config', 'mine-mcp.json'] });
    const result = cleanStartFor(own, 'builder', paths);
    assert.equal(result.command.filter((part) => part === '--model').length, 1);
    assert.equal(valueOf(result.command, '--model'), 'opus');
    assert.ok(!result.command.includes('--setting-sources'));
    assert.equal(result.command.filter((part) => part === '--tools').length, 1);
    assert.equal(valueOf(result.command, '--settings'), 'mine.json');
    assert.equal(valueOf(result.command, '--mcp-config'), 'mine-mcp.json');
    assert.ok(!result.command.includes('--strict-mcp-config'));
    assert.deepEqual(result.env, { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' });
    assert.deepEqual(result.files, {});
    assert.ok(!result.notes.join(' ').match(/model|tools/i));
  });

  it('takes another model from the setting', () => {
    const result = cleanStartFor(claude({ cleanStart: { model: 'opus' } }), 'builder', paths);
    assert.equal(valueOf(result.command, '--model'), 'opus');
  });

  it('does nothing when cleanStart is false, and nothing for a tool without an adapter', () => {
    const off = cleanStartFor(claude({ cleanStart: false }), 'builder', paths);
    assert.deepEqual(off.command, claude().command);
    assert.equal(off.applied, false);
    assert.deepEqual(off.env, {});
    const other = { tool: 'opencode', side: 'local', timeoutSeconds: 60, env: {}, command: ['opencode', 'run', 'task'] };
    const same = cleanStartFor(other, 'builder', paths);
    assert.deepEqual(same.command, other.command);
    assert.equal(same.applied, false);
    assert.deepEqual(same.notes, []);
    const asked = cleanStartFor({ ...other, cleanStart: true }, 'builder', paths);
    assert.deepEqual(asked.command, other.command);
    assert.equal(asked.applied, false);
    assert.match(asked.notes.join(' '), /no clean start adapter.*opencode/);
  });

  it('knows a Claude worker by its program even when the tool name is something else', () => {
    for (const program of ['claude', 'claude.exe', 'C:\\tools\\claude.exe', '/usr/local/bin/claude']) {
      const result = cleanStartFor({ tool: 'mine', side: 'paid', timeoutSeconds: 60, env: {}, command: [program, '-p', 'task'] }, 'builder', paths);
      assert.equal(result.applied, true, program);
    }
  });

  it('checks the cleanStart setting of a worker in the config', async () => {
    for (const bad of ['yes', 1, ['sonnet'], { model: 5 }, { model: '' }]) {
      const project = makeProject({ worker: { cleanStart: bad } });
      const result = await project.run();
      assert.equal(result.status, 'not-ready', JSON.stringify(bad));
      assert.match(result.problems.join('\n'), /workers\.builder.*"cleanStart"/, JSON.stringify(bad));
    }
    for (const fine of [true, false, { model: 'haiku' }, {}]) {
      const project = makeProject({ worker: { cleanStart: fine } });
      assert.deepEqual(loadOrchestratorConfig(project.root).problems, [], JSON.stringify(fine));
    }
  });

  describe('in a run', () => {
    const before = process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS;
    it('starts a Claude worker clean: flags, two small files, the variables, one notice per role, and says so in the usage record', async () => {
      delete process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS;
      try {
        const project = makeProject({ worker: { tool: 'claude', side: 'paid' } });
        const result = await project.run();
        assert.equal(result.status, 'done', JSON.stringify(result));
        const calls = project.calls();
        assert.ok(calls.length >= 2);
        for (const call of calls) {
          const extra = call.argv.slice(5);
          assert.equal(valueOf(extra, '--setting-sources'), 'project,local');
          assert.equal(valueOf(extra, '--model'), 'sonnet');
          assert.equal(valueOf(extra, '--tools'), 'Bash,Read,Write,Edit,MultiEdit,Glob,Grep');
          assert.equal(valueOf(extra, '--mcp-config'), join(project.root, '.claude', 'factory', 'clean', `mcp-${call.role}.json`), 'one MCP file per role');
          assert.equal(valueOf(extra, '--settings'), join(project.root, '.claude', 'factory', 'clean', 'settings.json'));
          assert.equal(call.cleanEnv, '1');
        }
        assert.deepEqual(JSON.parse(readFileSync(join(project.root, '.claude', 'factory', 'clean', 'mcp-builder.json'), 'utf8')), { mcpServers: {} });
        assert.deepEqual(JSON.parse(readFileSync(join(project.root, '.claude', 'factory', 'clean', 'settings.json'), 'utf8')), { disableClaudeAiConnectors: true });
        assert.equal(project.output.filter((line) => /^Clean start \(builder\)/.test(line)).length, 1);
        const records = readFileSync(join(project.root, '.claude', 'factory', 'usage.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
        assert.ok(records.length >= 2 && records.every((record) => record.cleanStart === true));
      } finally {
        if (before === undefined) delete process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS;
        else process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS = before;
      }
    });

    it('leaves the command and the environment alone when cleanStart is false', async () => {
      delete process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS;
      try {
        const project = makeProject({ worker: { tool: 'claude', side: 'paid', cleanStart: false } });
        const result = await project.run();
        assert.equal(result.status, 'done', JSON.stringify(result));
        for (const call of project.calls()) {
          assert.equal(call.argv.length, 5);
          assert.equal(call.cleanEnv, null);
        }
        assert.ok(!existsSync(join(project.root, '.claude', 'factory', 'clean')));
        assert.ok(!project.output.some((line) => /clean start/i.test(line)));
      } finally {
        if (before === undefined) delete process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS;
        else process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS = before;
      }
    });
  });
});

describe('the starting context of a worker', () => {
  const usageRecords = (project) => readFileSync(join(project.root, '.claude', 'factory', 'usage.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));

  it('reads the first turn of a Claude stream: the three input counts added, the main session only', () => {
    const line = (extra) => JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 2, cache_creation_input_tokens: 7000, cache_read_input_tokens: 300, output_tokens: 9 } }, ...extra });
    assert.equal(firstTurnTokens(line({})), 7302);
    assert.equal(firstTurnTokens(line({ parent_tool_use_id: 'toolu_1' })), null);
    assert.equal(firstTurnTokens(JSON.stringify({ type: 'user', message: {} })), null);
    assert.equal(firstTurnTokens(JSON.stringify({ type: 'assistant', message: { content: [] } })), null);
    assert.equal(firstTurnTokens('not json {'), null);
    assert.equal(firstTurnTokens(''), null);
  });

  it('records it in the usage record and stays quiet when it is small', async () => {
    const project = makeProject({ scenario: { default: { firstTurnTokens: 12000 } } });
    const result = await project.run();
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.ok(usageRecords(project).length >= 2);
    assert.ok(usageRecords(project).every((record) => record.startTokens === 12000));
    assert.ok(!project.output.some((line) => /^Warning/.test(line)));
  });

  it('warns once per role when a worker starts with a large context, and points at the clean start page', async () => {
    const project = makeProject({ scenario: { default: { firstTurnTokens: 45000 } } });
    await project.run();
    const warnings = project.output.filter((line) => /^Warning: the builder worker started with 45,000 tokens/.test(line));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /docs\/clean-start\.md/);
  });

  it('records nothing and says nothing when the worker prints no usage', async () => {
    const project = makeProject();
    await project.run();
    assert.ok(usageRecords(project).every((record) => record.startTokens === null));
    assert.ok(!project.output.some((line) => /^Warning/.test(line)));
  });
});

describe('a worker program that cannot be started', () => {
  it('finds a program by name on the path, or by a path, and says null for a missing one', () => {
    assert.ok(findProgram('node'));
    assert.ok(findProgram(process.execPath));
    assert.equal(findProgram('definitely-not-a-program-xyz'), null);
    assert.equal(findProgram(join(tmpdir(), 'no-such-folder', 'claude')), null);
  });

  it('stops before any worker starts, and names the worker and the program', async () => {
    const project = makeProject({ worker: { command: ['definitely-not-a-program-xyz', '{prompt_file}'] } });
    const result = await project.run();
    assert.equal(result.status, 'not-ready');
    assert.match(result.problems.join('\n'), /workers\.builder.*"definitely-not-a-program-xyz".*not found/);
    assert.equal(project.calls().length, 0);
  });

  it('gives a Windows hint when only a .cmd file of that name exists', { skip: process.platform !== 'win32' }, async () => {
    const folder = mkdtempSync(join(tmpdir(), 'factory-cmd-'));
    roots.push(folder);
    writeFileSync(join(folder, 'onlycmd.cmd'), '@echo off\n');
    const before = process.env.PATH;
    process.env.PATH = `${folder};${before}`;
    try {
      const project = makeProject({ worker: { command: ['onlycmd', '{prompt_file}'] } });
      const result = await project.run();
      assert.equal(result.status, 'not-ready');
      assert.match(result.problems.join('\n'), /\.cmd/);
      assert.match(result.problems.join('\n'), /claude\.exe/);
    } finally {
      process.env.PATH = before;
    }
  });
});

describe('what keeps a run from starting', () => {
  it('stops before any worker when a tracked file has changes outside PLAN.md', async () => {
    const project = makeProject();
    writeFileSync(join(project.root, 'check.mjs'), '// changed by somebody, not committed\n');
    const result = await project.run();
    assert.equal(result.status, 'not-ready');
    assert.match(result.problems.join('\n'), /uncommitted changes outside PLAN\.md: check\.mjs/);
    assert.equal(project.calls().length, 0);
  });

  it('goes on past an untracked stray file, and never commits it', async () => {
    const project = makeProject({ names: ['Alpha'] });
    writeFileSync(join(project.root, 'stray.txt'), 'left by an earlier run');
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.ok(project.calls().length > 0, 'the run started');
    assert.equal(git(project.root, 'log', '--all', '--name-only', '--format=').includes('stray.txt'), false, 'the stray is in no commit');
    assert.equal(readFileSync(join(project.root, 'stray.txt'), 'utf8'), 'left by an earlier run', 'and it was left where it was');
  });

  it('pr mode without an origin remote is not ready, and nothing is built', async () => {
    const project = makeProject();
    const result = await project.run({ env: { ...ENV, FACTORY_MODE: 'pr' } });
    assert.equal(result.status, 'not-ready');
    assert.match(result.problems.join('\n'), /no "origin" remote/);
    assert.equal(project.calls().length, 0);
  });

  it('asks for the worker file and a builder, and says what is wrong with them', async () => {
    const missing = makeProject({ withWorker: false });
    const noFile = await missing.run();
    assert.equal(noFile.status, 'not-ready');
    assert.match(noFile.problems.join('\n'), /orchestrator\.json/);
    const bad = makeProject({ worker: { command: 'node worker.mjs' } });
    const notList = await bad.run();
    assert.equal(notList.status, 'not-ready');
    assert.match(notList.problems.join('\n'), /command/i);
    const noSide = makeProject({ worker: { side: 'cloud' } });
    assert.match((await noSide.run()).problems.join('\n'), /side/i);
  });

  it('needs a reviewer worker when review.mode asks for a review', async () => {
    const project = makeProject();
    const result = await project.run({ env: { ...ENV, REVIEW_MODE: 'advisory' } });
    assert.equal(result.status, 'not-ready');
    assert.match(result.problems.join('\n'), /reviewer/i);
    assert.equal(project.calls().length, 0);
  });

  it('needs the review gate script and the reviewer instructions when a review is asked for', async () => {
    const project = makeProject({ review: {}, gateScript: false });
    const result = await project.run({ env: { ...ENV, REVIEW_MODE: 'advisory' } });
    assert.equal(result.status, 'not-ready');
    assert.match(result.problems.join('\n'), /check-review-gate/);
    assert.equal(project.calls().length, 0);
  });

  it('needs the builder instructions the kit installs', async () => {
    const project = makeProject({ agents: false });
    const result = await project.run();
    assert.equal(result.status, 'not-ready');
    assert.match(result.problems.join('\n'), /factory-builder/);
  });
});

describe('the review', () => {
  const REVIEW_ENV = { ...ENV, REVIEW_MODE: 'advisory' };
  const reportOf = (project) => readFileSync(join(project.root, '.claude', 'factory', 'report.md'), 'utf8');
  const recordOf = (project) => {
    const dir = join(project.root, '.claude', 'reviews');
    return existsSync(dir) ? readdirSync(dir).map((file) => readFileSync(join(dir, file), 'utf8')) : [];
  };

  it('starts a fresh reviewer on the staged change of each bucket, records a clean review and commits', async () => {
    const project = makeProject({ review: {} });
    const result = await project.run({ env: REVIEW_ENV });
    assert.equal(result.status, 'done', JSON.stringify(result));
    const reviews = project.calls().filter((call) => call.role === 'reviewer');
    assert.equal(reviews.length, 2);
    assert.match(reviews[0].prompt, /You are an independent reviewer/);
    assert.match(reviews[0].prompt, /Done when: file 1\.txt exists/);
    assert.doesNotMatch(reviews[0].prompt, /file 2\.txt exists/);
    assert.match(reviews[0].prompt, /git diff --cached/);
    assert.match(reviews[0].prompt, /\.claude[\\/]factory[\\/]handoff[\\/]1\.md/);
    assert.ok(reviews[0].promptChars / 4 < 25000);
    assert.equal(git(project.root, 'log', '--format=%s', 'main..HEAD').split('\n').length, 2);
    const records = recordOf(project);
    assert.ok(records.length >= 1, 'a review record was written');
    assert.ok(records.every((text) => /^Blocking: 0$/m.test(text) && !/^Self-review: yes$/m.test(text)));
  });

  it('records a self-review when the reviewer runs the same command as the builder', async () => {
    const project = makeProject({ review: { same: true } });
    const result = await project.run({ env: REVIEW_ENV });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.ok(recordOf(project).every((text) => /^Self-review: yes$/m.test(text)));
    assert.ok(project.output.some((line) => /self-review/i.test(line)));
  });

  it('a strong paid reviewer for a local builder: the review is independent, and the two tables split the workers by side', async () => {
    const project = makeProject({ names: ['Alpha'], review: { worker: { tool: 'strong', side: 'paid' } } });
    const result = await project.run({ env: REVIEW_ENV });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.ok(recordOf(project).length >= 1 && recordOf(project).every((text) => !/^Self-review: yes$/m.test(text)), 'recorded as an independent review');
    assert.ok(!project.output.some((line) => /self-review/i.test(line)));
    const usage = readFileSync(join(project.root, '.claude', 'factory', 'usage.md'), 'utf8');
    assert.match(usage, /### Paid models[^#]*\| reviewer \| strong \|/);
    assert.match(usage, /### Local models[^#]*\| builder \| fake \|/);
    assert.doesNotMatch(usage.split('### Local models')[0], /\| builder \|/, 'the builder is not in the paid table');
  });

  it('sends blocking and [bug] findings to a fixer, then reviews again; a [nit] alone does not stop anything', async () => {
    const project = makeProject({
      names: ['Alpha'],
      review: {},
      scenario: {
        '1:reviewer:1': { say: 'Blocking findings\n1. 1.txt:1 wrong. Why: x.\n\nBlocking: 1' },
        '1:fixer:1': { writes: { '1.txt': 'fixed 1' } },
        '1:reviewer:2': { say: 'Other findings\n1. [bug] 1.txt:1 unhandled input\n\nBlocking: 0' },
        '1:fixer:2': { writes: { '1.txt': 'fixed again' } },
        '1:reviewer:3': { say: 'Other findings\n1. [nit] 1.txt:1 naming\n\nBlocking: 0' },
      },
    });
    const result = await project.run({ env: REVIEW_ENV });
    assert.equal(result.status, 'done', JSON.stringify(result));
    const calls = project.calls();
    assert.deepEqual(calls.map((call) => call.role), ['builder', 'reviewer', 'fixer', 'reviewer', 'fixer', 'reviewer']);
    assert.match(calls[2].prompt, /1\.txt:1 wrong/);
    assert.match(calls[4].prompt, /\[bug\] 1\.txt:1 unhandled input/);
    assert.equal(readFileSync(join(project.root, '1.txt'), 'utf8'), 'fixed again');
    assert.equal(git(project.root, 'show', 'HEAD:1.txt'), 'fixed again', 'the committed content is the reviewed content');
  });

  it('commits after three fix rounds when only non-blocking [bug] findings remain, and lists them under Known gaps', async () => {
    const report = 'Other findings\n1. [bug] The chip row sits 1 px higher than the reference.\n\nBlocking: 0';
    const project = makeProject({ names: ['Alpha'], review: {}, scenario: { '1:reviewer': { say: report } } });
    const result = await project.run({ env: REVIEW_ENV });
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.equal(project.calls().filter((call) => call.role === 'reviewer').length, 4, 'the review ran after each of three fix rounds');
    assert.equal(project.calls().filter((call) => call.role === 'fixer').length, 3);
    assert.match(project.output.join('\n'), /1 \[bug\] finding\(s\) are not blocking and stay after 3 fix rounds/);
    assert.notEqual(git(project.root, 'log', '--format=%s', 'main..HEAD'), '', 'the bucket is committed');
    const prText = readFileSync(join(project.root, '.claude', 'factory', 'pr-1.md'), 'utf8');
    assert.match(prText, /Known gaps[\s\S]*Left after 3 fix rounds \(not blocking, not fixed\): \[bug\] The chip row sits 1 px higher than the reference\./);
  });
  it('stops after three fix rounds when the review never comes clean, and commits nothing', async () => {
    const project = makeProject({ names: ['Alpha'], review: {}, scenario: { '1:reviewer': { say: 'Blocking: 2' } } });
    const result = await project.run({ env: REVIEW_ENV });
    assert.equal(result.status, 'stopped');
    assert.equal(project.calls().filter((call) => call.role === 'reviewer').length, 4);
    assert.equal(project.calls().filter((call) => call.role === 'fixer').length, 3);
    assert.match(reportOf(project), /after 3 fix rounds/);
    assert.equal(git(project.root, 'log', '--format=%s', 'main..HEAD'), '');
  });

  it('stops when the reviewer changed a file: a reviewer only reads', async () => {
    const project = makeProject({ names: ['Alpha'], review: {}, scenario: { '1:reviewer:1': { writes: { 'sneaky.txt': 'x' } } } });
    const result = await project.run({ env: REVIEW_ENV });
    assert.equal(result.status, 'stopped');
    assert.match(reportOf(project), /reviewer changed/i);
    assert.equal(git(project.root, 'log', '--format=%s', 'main..HEAD'), '');
  });

  it('repairs a report without a "Blocking: <number>" line by reviewing again, without rebuilding', async () => {
    const project = makeProject({ names: ['Alpha'], review: {}, scenario: { '1:reviewer:1': { say: 'looks fine to me' } } });
    assert.equal((await project.run({ env: REVIEW_ENV })).status, 'done');
    assert.match(project.output.join('\n'), /Recovered \(worker-retry\)/);
    assert.deepEqual(project.calls().map((call) => call.role), ['builder', 'reviewer', 'reviewer']);
  });
  it('stops when the reviewer never gives a "Blocking: <number>" line, after two repairs', async () => {
    const project = makeProject({ names: ['Alpha'], review: {}, scenario: { '1:reviewer': { say: 'looks fine to me' } } });
    assert.equal((await project.run({ env: REVIEW_ENV })).status, 'stopped');
    assert.match(reportOf(project), /Blocking: <number>/);
    assert.deepEqual(project.calls().map((call) => call.role), ['builder', 'reviewer', 'reviewer', 'reviewer']);
  });

  it('a failing reviewer process stops the run', async () => {
    const project = makeProject({ names: ['Alpha'], review: {}, scenario: { '1:reviewer:1': { exit: 2 } } });
    assert.equal((await project.run({ env: REVIEW_ENV })).status, 'stopped');
    assert.match(reportOf(project), /reviewer worker failed/);
  });

  const hookThatEdits = (file) => `#!/bin/sh\necho "line" >> ${file}\ngit add ${file}\n`;

  it('when the commit hook adds only a changelog line, the review is recorded for the committed tree too', async () => {
    const project = makeProject({ names: ['Alpha'], review: {} });
    writeFileSync(join(project.root, '.git', 'hooks', 'pre-commit'), hookThatEdits('CHANGELOG.md'), { mode: 0o755 });
    const result = await project.run({ env: REVIEW_ENV });
    assert.equal(result.status, 'done', JSON.stringify(result));
    const committedTree = git(project.root, 'rev-parse', 'HEAD^{tree}');
    const records = recordOf(project);
    assert.equal(records.length, 2, 'one record for the reviewed tree and one for the committed tree');
    assert.ok(records.some((text) => text.startsWith(`Reviewed-tree: ${committedTree}`)));
    assert.ok(records.every((text) => /^Blocking: 0$/m.test(text)));
  });

  it('records nothing extra when the hook changed anything besides the changelog', async () => {
    const project = makeProject({ names: ['Alpha'], review: {} });
    writeFileSync(join(project.root, '.git', 'hooks', 'pre-commit'), hookThatEdits('1.txt'), { mode: 0o755 });
    const result = await project.run({ env: REVIEW_ENV });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(recordOf(project).length, 1, 'only the record of the reviewed tree');
  });

  it('reads the Blocking line and the [bug] findings of a report', () => {
    assert.deepEqual(parseReview('x\n1. [bug] a\n2. [nit] b\n- [bug] c\n\nBlocking: 3\n'), { blocking: 3, bugs: 2, bugLines: ['1. [bug] a', '- [bug] c'], preExisting: [] });
    assert.equal(parseReview('no count here').blocking, null);
    assert.equal(parseReview('Blocking: 1\nthen\nBlocking: 0').blocking, 0, 'the last line counts');
  });

  it('does not count a [bug] repeated in an "Earlier findings" check or under "Not checked" (seen live: a fixed bug kept the loop going)', () => {
    const report = '**Earlier findings**\n1. [bug] Accents dropped: still fixed.\n\nBlocking findings\nNone.\n\nOther findings\n1. [nit] naming.\n\nNot checked:\n- [bug] could not run the tests\n\nBlocking: 0';
    assert.deepEqual(parseReview(report), { blocking: 0, bugs: 0, bugLines: [], preExisting: [] });
    assert.equal(parseReview('Earlier findings\n- not fixed: x\n\nOther findings\n1. [bug] `a.js:1` still wrong.\n\nBlocking: 0').bugs, 1, 'a finding repeated under Other findings counts');
  });

  it('counts findings in tracked files the bucket did not change, or tagged [pre-existing], as old code, not as this bucket\'s', () => {
    const scope = { tracked: ['src/app.ts', 'src/controls/Segmented.tsx', 'README.md'], changed: ['src/app.ts', 'src/new.ts'] };
    const report = [
      'Blocking findings',
      '1. `src/controls/Segmented.tsx:12` has no label. Why: ...',
      '2. `.claude\\factory\\handoff\\2.md:30` gives no failing run. Why: ...',
      '',
      'Other findings',
      '1. [bug] `src/controls/Segmented` (existing code): no aria-checked on web.',
      '2. [bug] `src/app.ts:40` the save queue has no test.',
      '3. [pre-existing] `README.md:3` says the wrong port.',
      '4. [nit] `src/new.ts:2` naming.',
      '',
      'Blocking: 2',
    ].join('\n');
    const review = parseReview(report, scope);
    assert.equal(review.blocking, 1, 'the finding in an unchanged file is not blocking; the one about the handoff (not tracked) still is');
    assert.equal(review.bugs, 1, 'only the [bug] in a changed file counts');
    assert.equal(review.preExisting.length, 3);
    assert.ok(review.preExisting.some((line) => /Segmented\.tsx:12/.test(line)));
    assert.ok(review.preExisting.some((line) => /README\.md:3/.test(line)));
  });

  it('a review with findings in old code only is clean: no fix round, the findings are reported', async () => {
    const project = makeProject({ names: ['Alpha'], review: {}, scenario: { '1:reviewer:1': { say: 'Blocking findings\n1. `check.mjs:2` exits with 1. Why: x.\n\nOther findings\n1. [bug] `AGENTS.md:1` is short.\n\nBlocking: 1' } } });
    const result = await project.run({ env: REVIEW_ENV });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.ok(!project.calls().some((call) => call.role === 'fixer'), 'no fixer for old code');
    assert.ok(project.output.some((line) => /2 finding\(s\) in code this bucket did not change/.test(line)));
  });

  it('the second review round gets the files of the bucket and the earlier review, and the fixer is told to add a test for new logic', async () => {
    const project = makeProject({ names: ['Alpha'], review: {}, scenario: { '1:reviewer:1': { say: 'Other findings\n1. [bug] `1.txt:1` wrong text.\n\nBlocking: 0' } } });
    const result = await project.run({ env: REVIEW_ENV });
    assert.equal(result.status, 'done', JSON.stringify(result));
    const [first, second] = project.calls().filter((call) => call.role === 'reviewer');
    assert.match(first.prompt, /The files of this bucket \(staged\): .*1\.txt/);
    assert.doesNotMatch(first.prompt, /The earlier review is in/);
    assert.match(second.prompt, /This is review round 2\. The earlier review is in .*1-1\.md/);
    assert.match(second.prompt, /do not raise an earlier \[nit\]/);
    assert.match(project.calls().find((call) => call.role === 'fixer').prompt, /add or update a test that covers it/);
  });

  it('the finish summary names the commit, what ran, the notes and the findings in old code', async () => {
    const project = makeProject({ names: ['Alpha'], review: {}, scenario: { '1:reviewer:1': { say: 'Other findings\n1. [bug] `AGENTS.md:1` is short.\n\nBlocking: 0' } } });
    const result = await project.run({ env: REVIEW_ENV });
    assert.equal(result.status, 'done', JSON.stringify(result));
    const summary = readFileSync(join(project.root, '.claude', 'factory', 'summary.md'), 'utf8');
    const commit = git(project.root, 'rev-parse', '--short', 'HEAD');
    assert.match(summary, new RegExp(`Bucket 1 Alpha: committed on factory/1-alpha \\(${commit}\\)`));
    assert.match(summary, /Found in code the plan did not change, not fixed[\s\S]*AGENTS\.md:1/);
    assert.ok(project.output.some((line) => line.includes('## Summary')));
  });

  it('asks the reviewer to check every existing test file the bucket changed', async () => {
    const project = makeProject({ names: ['Alpha'], review: {}, scenario: { '1:builder:1': { writes: { '1.txt': 'built 1', 'old.test.js': 'changed' } } } });
    writeFileSync(join(project.root, 'old.test.js'), 'original');
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '--amend', '--no-edit');
    const result = await project.run({ env: REVIEW_ENV });
    assert.equal(result.status, 'done', JSON.stringify(result));
    const reviewer = project.calls().find((call) => call.role === 'reviewer');
    assert.match(reviewer.prompt, /Existing test files this bucket changed: old\.test\.js\. Check that each was not weakened/);
  });
});

describe('usage', () => {
  const claudeResult = { type: 'result', subtype: 'success', result: 'Plan used: yes\n\nBlocking: 0', num_turns: 4, total_cost_usd: 0.31, usage: { input_tokens: 100, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 10 } };

  it('reads turns and tokens from the JSON result Claude Code prints, and the text from its result field', () => {
    const parsed = parseWorkerOutput(JSON.stringify(claudeResult));
    assert.equal(parsed.text, claudeResult.result);
    assert.deepEqual(parsed.usage, { turns: 4, input: 100, cacheWrite: 100, cacheRead: 1000, output: 10, cost: 0.31 });
    const lines = parseWorkerOutput(`{"type":"system"}\n${JSON.stringify(claudeResult)}\n`);
    assert.equal(lines.usage.turns, 4);
  });

  it('takes the tokens from modelUsage (the whole run, all models added) when Claude Code prints it, because usage covers less', () => {
    // The shape of a real `claude -p --output-format json` result: `usage` is smaller than `modelUsage` for the same run.
    const real = {
      type: 'result', subtype: 'success', result: 'done', num_turns: 15, total_cost_usd: 0.377,
      usage: { input_tokens: 26, cache_creation_input_tokens: 36471, cache_read_input_tokens: 723883, output_tokens: 3543 },
      modelUsage: {
        'claude-sonnet-5-5': { inputTokens: 52, outputTokens: 7376, cacheReadInputTokens: 913305, cacheCreationInputTokens: 62867, costUSD: 0.377 },
        'claude-haiku-5-5': { inputTokens: 4, outputTokens: 1602, cacheReadInputTokens: 13863, cacheCreationInputTokens: 11762, costUSD: 0.002 }
      }
    };
    assert.deepEqual(parseWorkerOutput(JSON.stringify(real)).usage, { turns: 15, input: 56, cacheWrite: 74629, cacheRead: 927168, output: 8978, cost: 0.377 });
    const withoutModels = { ...real, modelUsage: undefined };
    assert.deepEqual(parseWorkerOutput(JSON.stringify(withoutModels)).usage, { turns: 15, input: 26, cacheWrite: 36471, cacheRead: 723883, output: 3543, cost: 0.377 });
    const emptyModels = { ...real, modelUsage: {} };
    assert.equal(parseWorkerOutput(JSON.stringify(emptyModels)).usage.output, 3543);
  });

  it('reads turns and tokens from the JSON events OpenCode prints (one step_finish per model turn), and the reply of its last message', () => {
    const finish = (messageID, tokens) => JSON.stringify({ type: 'step_finish', part: { messageID, type: 'step-finish', cost: 0, tokens } });
    const text = (messageID, value) => JSON.stringify({ type: 'text', part: { messageID, type: 'text', text: value } });
    const output = [
      JSON.stringify({ type: 'step_start', part: { messageID: 'm1' } }),
      text('m1', 'Working on it.'),
      finish('m1', { input: 8958, output: 136, reasoning: 20, cache: { read: 0, write: 0 } }),
      JSON.stringify({ type: 'tool_use', part: { messageID: 'm2' } }),
      text('m2', 'Plan used: yes\n'),
      text('m2', 'Blocking: 0'),
      finish('m2', { input: 204, output: 167, reasoning: 0, cache: { read: 18501, write: 5 } }),
    ].join('\n');
    const parsed = parseWorkerOutput(output);
    assert.deepEqual(parsed.usage, { turns: 2, input: 9162, cacheWrite: 5, cacheRead: 18501, output: 323, cost: 0 });
    assert.equal(parsed.text, 'Plan used: yes\nBlocking: 0');
    assert.equal(parseReview(parsed.text).blocking, 0);
  });

  it('leaves usage unknown (null), never guessed, for any other output', () => {
    assert.deepEqual(parseWorkerOutput('just text\nBlocking: 0'), { text: 'just text\nBlocking: 0', usage: null });
    assert.equal(parseWorkerOutput('{"type":"result"}').usage, null);
    assert.equal(parseWorkerOutput('{ broken').usage, null);
  });

  it('shows paid and local workers in two tables; paid tokens get equivalents, local ones stay raw counts', () => {
    const table = renderUsage([
      { role: 'builder', tool: 'claude-code', side: 'paid', seconds: 10, usage: { turns: 4, input: 100, cacheWrite: 100, cacheRead: 1000, output: 10 } },
      { role: 'builder', tool: 'opencode', side: 'local', seconds: 20, usage: { turns: 7, input: 5000, cacheWrite: 0, cacheRead: 0, output: 900 } },
      { role: 'reviewer', tool: 'opencode', side: 'local', seconds: 5, usage: null },
    ]);
    assert.match(table, /### Paid models/);
    assert.match(table, /### Local models/);
    assert.match(table, /\| builder \| claude-code \| 1 \| 10 \| 4 \| 100 \| 100 \| 1,000 \| 10 \| 375 \| — \| 0 \|/, 'no cost printed: a dash, not a guess');
    assert.doesNotMatch(table, /Paid total/);
    assert.match(table, /\| builder \| opencode \| 1 \| 20 \| 7 \| 5,000 \| 0 \| 900 \| 0 \|/);
    assert.match(table, /\| reviewer \| opencode \| 1 \| 5 \| 0 \| 0 \| 0 \| 0 \| 1 \|/);
    assert.equal(renderUsage([]), '');
  });

  it('shows the dollars the tool reported per step and a paid total, and says which calls had none', () => {
    const table = renderUsage([
      { role: 'builder', tool: 'claude', side: 'paid', seconds: 10, usage: { turns: 4, input: 1, cacheWrite: 0, cacheRead: 0, output: 1, cost: 0.05 } },
      { role: 'builder', tool: 'claude', side: 'paid', seconds: 10, usage: { turns: 4, input: 1, cacheWrite: 0, cacheRead: 0, output: 1, cost: 0.0251 } },
      { role: 'reviewer', tool: 'claude', side: 'paid', seconds: 5, usage: null },
    ]);
    assert.match(table, /\| builder \| claude \| 2 \|.*\| \$0\.075 \| 0 \|/);
    assert.match(table, /\| reviewer \| claude \| 1 \|.*\| — \| 1 \|/);
    assert.match(table, /Paid total: \$0\.075 \(1 call\(s\) printed no cost and are not in it\)\./);
  });

  it('writes usage.jsonl with the parsed usage and ends the run with usage.md, paid and local apart', async () => {
    const project = makeProject({ names: ['Alpha'], review: { worker: { side: 'paid', tool: 'claude-code' } }, scenario: { '1:reviewer:1': { say: JSON.stringify(claudeResult) } } });
    const result = await project.run({ env: { ...ENV, REVIEW_MODE: 'advisory' } });
    assert.equal(result.status, 'done', JSON.stringify(result));
    const records = readFileSync(join(project.root, '.claude', 'factory', 'usage.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(records.find((record) => record.role === 'reviewer').usage.turns, 4);
    assert.equal(records.find((record) => record.role === 'builder').usage, null);
    const table = readFileSync(join(project.root, '.claude', 'factory', 'usage.md'), 'utf8');
    assert.match(table, /### Paid models[\s\S]*claude-code/);
    assert.match(table, /### Local models[\s\S]*fake/);
    assert.ok(project.output.join('\n').includes('### Paid models'));
  });

  it('also writes usage.md when the run stops', async () => {
    const project = makeProject({ scenario: { '1:builder:1': { exit: 3 } } });
    await project.run();
    assert.match(readFileSync(join(project.root, '.claude', 'factory', 'usage.md'), 'utf8'), /### Local models/);
  });
});

describe('the plan row', () => {
  it('marks only the named bucket as done and leaves every other byte alone', () => {
    const plan = '# Plan\r\n\r\n## Bucket map\r\n\r\n| # | Bucket | Output | Status |\r\n|---|---|---|---|\r\n| 1 | A | out | todo |\r\n| 2 | B | out | todo |\r\n\r\ntext\r\n';
    const next = markBucketDone(plan, '2', 'built by the driver');
    assert.equal(next, plan.replace('| 2 | B | out | todo |', '| 2 | B | out | done: built by the driver |'));
    assert.equal(markBucketDone(plan, '9', 'x'), null);
  });
});

describe('the command line and the source', () => {
  it('runs from the command line with --root and exits 0 after a good run', () => {
    const project = makeProject({ names: ['Alpha'] });
    const result = spawnSync(process.execPath, [DRIVER, '--root', project.root], { encoding: 'utf8', env: { ...process.env, ...ENV } });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Alpha/);
  });

  it('exits 1 and prints the problems when the run cannot start', () => {
    const project = makeProject({ withWorker: false });
    const result = spawnSync(process.execPath, [DRIVER, '--root', project.root], { encoding: 'utf8', env: { ...process.env, ...ENV } });
    assert.equal(result.status, 1);
    assert.match(result.stdout + result.stderr, /orchestrator\.json/);
  });

  it('pushes only in the pull request step, and never skips a hook, forces, merges or deploys', () => {
    const source = readFileSync(DRIVER, 'utf8');
    const pushes = source.split('\n').filter((line) => /\[['"]push['"]/.test(line));
    // One push, inside pushAndOpen (the pull request step): the bucket branch. The branch the run started on is not pushed any more (it is
    // no longer a base: the first pull request targets the default branch). Never forced, never a protected branch.
    assert.equal(pushes.length, 1, 'one git push call');
    const sourceLines = source.split('\n');
    const first = sourceLines.findIndex((line) => line.startsWith('export function pushAndOpen('));
    const last = sourceLines.findIndex((line, index) => index > first && /^(export )?(async )?function /.test(line));
    for (const line of pushes) {
      const at = sourceLines.indexOf(line);
      assert.ok(at > first && at < last, `a git push outside pushAndOpen: ${line.trim()}`);
    }
    assert.equal(pushes.filter((line) => /git\(root, \['push', '-u', 'origin', item\.branch\]\)/.test(line)).length, 1, 'the only push is the bucket branch');
    assert.match(source, /isProtectedBranch\(item\.branch, pre\.defaultBranch\)/, 'a protected branch is never pushed');
    assert.match(source, /base: index === 0 \? target : branches\[index - 1\]/, 'the first pull request targets the default branch');
    assert.doesNotMatch(source, /\['push'[^\]]*--force/);
    assert.doesNotMatch(source, /--no-verify|--force|-f['"]/);
    assert.doesNotMatch(source, /['"]pr['"],\s*['"]merge['"]/, 'never merges a pull request');
    // The only git merges: the restack of a feature branch on the one below it, and the abort of a conflicting one.
    const merges = source.split('\n').filter((line) => /\[['"]merge['"]/.test(line));
    assert.deepEqual(merges.map((line) => line.trim()), ["const merged = git(root, ['merge', '--no-edit', '--quiet', item.base]);", "git(root, ['merge', '--abort']);"]);
  });

  it('is started correctly through a directory link', () => {
    assert.doesNotMatch(readFileSync(DRIVER, 'utf8'), /import\.meta\.url\s*===\s*pathToFileURL/);
  });
});

// The design values the plan names are read from Figma once, before any bucket (scripts/figma-spec.mjs).
describe('the carry-forward ledger in the factory run', () => {
  const read = (project, ...path) => readFileSync(join(project.root, ...path), 'utf8');
  const OPEN = { say: 'Not checked: the app on a real phone\n\nBlocking: 0' };
  const env = { ...ENV, REVIEW_MODE: 'advisory' };

  it('gives an open item to the next reviewer, and holds the third bucket until the owner answers it', async () => {
    const project = makeProject({ names: ['Alpha', 'Beta', 'Gamma'], review: {}, scenario: { '1:reviewer': OPEN }, settings: { autonomy: 'full' } });
    const held = await project.run({ env });
    assert.equal(held.status, 'stopped', project.output.join('\n'));
    assert.match(held.reason, /^Bucket 3: .*older than one bucket.*only you/);
    const prompt = project.calls().find((call) => call.role === 'reviewer' && String(call.bucket) === '2').prompt;
    assert.match(prompt, /L1 \(bucket 1, not checked\): the app on a real phone/);
    assert.match(read(project, '.claude', 'factory', 'pr-2.md'), /Carried forward L1 \(bucket 1, not checked\)/);
    assert.match(read(project, '.claude', 'factory', 'ledger.md'), /\| L1 \| 1 \| not checked \| open \|/);
    const report = read(project, '.claude', 'factory', 'report.md');
    assert.match(report, /L1: accepted/);
    assert.match(report, /answers\/3\.md/);
    assert.match(report, /Open ledger items/);
    assert.equal(git(project.root, 'log', '--format=%s', '-1'), 'Beta (factory bucket 2)', 'the third bucket was not committed');

    mkdirSync(join(project.root, '.claude', 'factory', 'answers'), { recursive: true });
    writeFileSync(join(project.root, '.claude', 'factory', 'answers', '3.md'), 'L1: accepted\n');
    const done = await project.run({ env });
    assert.equal(done.status, 'done', project.output.join('\n'));
    assert.equal(git(project.root, 'log', '--format=%s', '-1'), 'Gamma (factory bucket 3)');
    assert.match(read(project, '.claude', 'factory', 'ledger.md'), /\| L1 \| 1 \| not checked \| accepted \|/);
  });

  it('lets the run go on when the next reviewer closes the item', async () => {
    const project = makeProject({ names: ['Alpha', 'Beta', 'Gamma'], review: {}, scenario: { '1:reviewer': OPEN, '2:reviewer': { say: 'Ledger\n- L1: closed: checked on the phone\n\nBlocking: 0' } } });
    const result = await project.run({ env });
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.match(read(project, '.claude', 'factory', 'ledger.md'), /\| L1 \| 1 \| not checked \| closed in bucket 2 \|/);
  });
});

describe('projects on other stacks', () => {
  const restored = (files) => {
    const root = mkdtempSync(join(tmpdir(), 'factory-stack-'));
    for (const file of files) writeFileSync(join(root, file), '');
    const calls = [];
    const result = restoreDependencies(root, { run: (program, args) => { calls.push([program, ...args].join(' ')); return { status: 0, stderr: '' }; } });
    rmSync(root, { recursive: true, force: true });
    return { ...result, calls };
  };

  it('restores what the lockfile or project file of each stack says', () => {
    const cases = [
      [['uv.lock'], ['uv sync --frozen']],
      [['poetry.lock'], ['poetry install --no-interaction']],
      [['Pipfile.lock'], ['pipenv sync']],
      [['packages.lock.json'], ['dotnet restore --locked-mode']],
      [['App.sln'], ['dotnet restore']],
      [['Api.csproj'], ['dotnet restore']],
      [['go.mod', 'go.sum'], ['go mod download']],
    ];
    for (const [files, expected] of cases) assert.deepEqual(restored(files).calls, expected, files.join(', '));
  });

  it('restores both halves of a project with two stacks, and only one JavaScript manager', () => {
    const both = restored(['package-lock.json', 'yarn.lock', 'App.sln']);
    assert.deepEqual(both.calls, ['npm ci', 'dotnet restore']);
    assert.match(both.note, /package-lock\.json[\s\S]*App\.sln/);
  });

  it('installs nothing from a requirements.txt, and says why', () => {
    const result = restored(['requirements.txt']);
    assert.equal(result.ok, false);
    assert.deepEqual(result.calls, []);
    assert.match(result.note, /requirements\.txt[\s\S]*environment/);
  });

  it('answers a builder that asks to run a Python or .NET command', async () => {
    for (const question of ['may I run pytest again after the change?', 'Can I run dotnet test?']) {
      const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { handoff: 'blocked', question } } });
      assert.equal((await project.run()).status, 'done', project.output.join('\n'));
      assert.match(project.output.join('\n'), /Recovered \(command-permission\)/);
    }
  });

  it('has the reviewer check changed test files of Python, C# and Go projects, and no look-alikes', async () => {
    const tests = ['app/test_total.py', 'app/total_test.py', 'pkg/total_test.go', 'Api.Tests/OrderFlow.cs', 'Api/OrderServiceTests.cs'];
    const others = ['app/latest.py', 'pkg/contest.go', 'Api/Contests.cs', 'app/protest_note.py'];
    const changed = Object.fromEntries([...tests, ...others].map((file) => [file, 'changed']));
    const project = makeProject({ names: ['Alpha'], review: {}, scenario: { '1:builder:1': { writes: { '1.txt': 'built 1', ...changed } } } });
    for (const file of Object.keys(changed)) {
      mkdirSync(join(project.root, file, '..'), { recursive: true });
      writeFileSync(join(project.root, file), 'original');
    }
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '--amend', '--no-edit');
    const result = await project.run({ env: { ...ENV, REVIEW_MODE: 'advisory' } });
    assert.equal(result.status, 'done', project.output.join('\n'));
    const [, listed] = project.calls().find((call) => call.role === 'reviewer').prompt.match(/Existing test files this bucket changed: (.*?)\. Check that/);
    assert.deepEqual(listed.split(', ').sort(), [...tests].sort());
  });

  it('runs a dotnet command from a "Verify by" or "Layout check" line', () => {
    assert.deepEqual(verifyBy('- Verify by: `dotnet test Api.Tests`, `uv run pytest` and a look at `Api/Orders.cs`').commands, ['dotnet test Api.Tests', 'uv run pytest']);
  });
});

describe('the diagnoser before the owner', () => {
  const env = { ...ENV, REVIEW_MODE: 'advisory' };
  // The finding must point at a file this bucket changes, or it counts as found in old code and holds nothing.
  const FINDING = 'Blocking findings\n1. `1.txt:1` the total is wrong\n\nBlocking: 1';
  const DIAGNOSIS = 'In `check.mjs` add the lines up before printing.';
  const stuck = (extra = {}) => makeProject({ names: ['Alpha'], review: {}, scenario: { '1:reviewer': { say: FINDING }, '1:diagnoser': { handoff: 'none', say: DIAGNOSIS }, ...extra } });
  const roles = (project) => project.calls().map((call) => call.role);

  it('is called once, after two fix rounds, and its instruction goes to the third; the stop shows it', async () => {
    const project = stuck();
    const result = await project.run({ env });
    assert.equal(result.status, 'stopped', project.output.join('\n'));
    assert.deepEqual(roles(project), ['builder', 'reviewer', 'fixer', 'reviewer', 'fixer', 'reviewer', 'diagnoser', 'fixer', 'reviewer']);
    const fixers = project.calls().filter((call) => call.role === 'fixer');
    assert.doesNotMatch(fixers[1].prompt, /add the lines up/);
    assert.match(fixers[2].prompt, /## The diagnosis[\s\S]*add the lines up/);
    const asked = project.calls().find((call) => call.role === 'diagnoser').prompt;
    assert.match(asked, /the total is wrong/);
    assert.doesNotMatch(asked, /screenshot|design image|browser/i, 'a project without screens hears nothing about them');
    assert.match(readFileSync(join(project.root, '.claude', 'factory', 'report.md'), 'utf8'), /after 3 fix rounds[\s\S]*add the lines up/);
  });

  it('is not called again after a restart; the saved diagnosis is used', async () => {
    const project = stuck();
    await project.run({ env });
    await project.run({ env });
    assert.equal(project.calls().filter((call) => call.role === 'diagnoser').length, 1);
    assert.match(project.calls().filter((call) => call.role === 'fixer').at(-1).prompt, /add the lines up/);
  });

  it('is not needed when the second fix round settles the findings', async () => {
    const project = stuck({ '1:reviewer:3': { say: 'Blocking: 0' } });
    assert.equal((await project.run({ env })).status, 'done', project.output.join('\n'));
    assert.equal(roles(project).includes('diagnoser'), false);
  });

  it('may only read: a diagnoser that writes a file stops the run', async () => {
    const project = stuck({ '1:diagnoser': { handoff: 'none', say: DIAGNOSIS, writes: { 'helpful.txt': 'x' } } });
    const result = await project.run({ env });
    assert.equal(result.status, 'stopped');
    assert.match(result.reason, /diagnoser changed files/);
    assert.equal(roles(project).filter((role) => role === 'fixer').length, 2);
  });

  it('that fails does not stop the third round', async () => {
    const project = stuck({ '1:diagnoser': { handoff: 'none', exit: 1 } });
    await project.run({ env });
    assert.equal(roles(project).filter((role) => role === 'fixer').length, 3);
    assert.match(project.output.join('\n'), /no diagnosis/);
  });
});

describe('design sources: the exact values from Figma before the first bucket', () => {
  const FILE_KEY = 'n5iABADfx4c0Ju4OW6KcmE';
  const box = (x, y, width, height) => ({ x, y, width, height });
  const ANSWER = {
    name: 'Valuation APP',
    nodes: {
      '72:19984': {
        document: {
          id: '72:19984', name: 'Mobile 360', type: 'FRAME', absoluteBoundingBox: box(540, 5608, 360, 5253.28),
          children: [{ id: '72:20003', name: 'Device', type: 'FRAME', absoluteBoundingBox: box(582.4, 6131, 275.2, 623.68) }],
        },
      },
    },
  };
  const servers = [];
  afterEach(() => {
    while (servers.length) servers.pop().close();
  });
  // A stand-in for api.figma.com on a free local port. `requests` collects the token header of each call.
  const figma = async (status = 200) => {
    const requests = [];
    const server = createServer((request, response) => {
      requests.push({ url: request.url, token: request.headers['x-figma-token'] });
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(status === 200 ? JSON.stringify(ANSWER) : 'no');
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    servers.push(server);
    return { requests, base: `http://127.0.0.1:${server.address().port}/v1` };
  };
  const withSources = (project) => {
    const plan = join(project.root, 'PLAN.md');
    const [first, ...rest] = readFileSync(plan, 'utf8').split('\n');
    writeFileSync(plan, [first, `- Sources: figma ${FILE_KEY} nodes 72:19984`, ...rest].join('\n'));
  };
  const withoutToken = (fn) => async () => {
    const saved = process.env.FIGMA_TOKEN;
    delete process.env.FIGMA_TOKEN;
    try {
      await fn();
    } finally {
      if (saved !== undefined) process.env.FIGMA_TOKEN = saved;
    }
  };

  it('stops once, before any worker, with the fix, when the token is missing', withoutToken(async () => {
    const project = makeProject({ names: ['Alpha'] });
    withSources(project);
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.match(result.reason, /FIGMA_TOKEN environment variable is not set/);
    assert.equal(project.calls().length, 0);
    const report = readFileSync(join(project.root, '.claude', 'factory', 'report.md'), 'utf8');
    assert.match(report, /file_content:read/);
    assert.match(report, /start the script again/);
    assert.equal(existsSync(join(project.root, 'design', 'figma-spec.json')), false);
  }));

  it('reads the values, saves them, and keeps the spec out of the first bucket commit', withoutToken(async () => {
    const stand = await figma();
    const project = makeProject({ names: ['Alpha'] });
    withSources(project);
    const result = await project.run({ env: { ...ENV, FIGMA_TOKEN: 'test-token', FIGMA_API_BASE: stand.base } });
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.equal(stand.requests.length, 1);
    assert.equal(stand.requests[0].token, 'test-token');
    const spec = JSON.parse(readFileSync(join(project.root, 'design', 'figma-spec.json'), 'utf8'));
    assert.equal(spec.source.fileKey, FILE_KEY);
    assert.equal(spec.frames[0].children[0].width, 275.2);
    assert.equal(spec.frames[0].children[0].x, 42.4);
    const state = JSON.parse(readFileSync(join(project.root, '.claude', 'factory', 'driver-state.json'), 'utf8'));
    assert.equal(state.sources.spec, join('design', 'figma-spec.json'));
    const committed = execFileSync('git', ['show', '--name-only', '--format=', 'factory/1-alpha'], { cwd: project.root, encoding: 'utf8' });
    assert.doesNotMatch(committed, /design\/figma-spec\.json/);
    assert.match(readFileSync(join(project.root, '.git', 'info', 'exclude'), 'utf8'), /^design\/figma-spec\.json$/m);
    assert.ok(!project.output.join('\n').includes('test-token'), 'the token is never printed');
  }));

  it('audits the plan against the values it read, warns once, and goes on', withoutToken(async () => {
    const stand = await figma();
    const env = { ...ENV, FIGMA_TOKEN: 'test-token', FIGMA_API_BASE: stand.base };
    const project = makeProject({ names: ['Alpha', 'Beta'] });
    withSources(project);
    const read = await project.run({ env, sourcesOnly: true });
    assert.equal(read.status, 'done', project.output.join('\n'));
    const warnings = () => project.output.filter((line) => /^plan audit: .*Frame 72:19984 .*in no bucket/.test(line));
    assert.equal(warnings().length, 1, project.output.join('\n'));
    assert.match(readFileSync(join(project.root, '.claude', 'factory', 'plan-audit.md'), 'utf8'), /\| 72:19984 \| Mobile 360 \| 360 \| \*\*none\*\* \|/);

    project.output.length = 0;
    const built = await project.run({ env });
    assert.equal(built.status, 'done', project.output.join('\n'));
    assert.equal(warnings().length, 1, 'once per run, not once per bucket');
  }));

  it('turns a rejected token into a stop before any worker', withoutToken(async () => {
    const stand = await figma(403);
    const project = makeProject({ names: ['Alpha'] });
    withSources(project);
    const result = await project.run({ env: { ...ENV, FIGMA_TOKEN: 'wrong', FIGMA_API_BASE: stand.base } });
    assert.equal(result.status, 'stopped');
    assert.match(result.reason, /rejected the token/);
    assert.equal(project.calls().length, 0);
  }));

  it('does not read Figma again on a resume once the values are saved', withoutToken(async () => {
    const stand = await figma();
    const project = makeProject({ names: ['Alpha', 'Beta'], scenario: { '1:builder': { handoff: 'blocked' } } });
    withSources(project);
    const env = { ...ENV, FIGMA_TOKEN: 'test-token', FIGMA_API_BASE: stand.base };
    const first = await project.run({ env });
    assert.equal(first.status, 'stopped', project.output.join('\n'));
    assert.equal(stand.requests.length, 1);
    project.setScenario({});
    const second = await project.run({ env });
    assert.equal(second.status, 'done', project.output.join('\n'));
    assert.equal(stand.requests.length, 1, 'the second run reuses the saved values');
  }));

  it('leaves a plan without a Sources line alone', withoutToken(async () => {
    const project = makeProject({ names: ['Alpha'] });
    const result = await project.run();
    assert.equal(result.status, 'done');
    assert.equal(existsSync(join(project.root, 'design', 'figma-spec.json')), false);
  }));
});

// The MCP sources of .claude/sources.json: a short worker makes each call, the script saves the raw result (scripts/mcp-capture.mjs).
describe('MCP sources: raw results captured by the script before the first bucket', () => {
  const TREE = '<frame id="72:19984" name="Mobile" x="540" y="5608" width="360" height="5253.28">\n  <frame id="72:20003" name="Device" x="26.4" y="0" width="275.20001220703125" height="623.68" />\n</frame>';
  const CUT = '<frame id="72:19984" name="Mobile" x="540" y="5608" width="360" height="5253.28">\n  <frame id="72:20004" name="Inner" x="8" y="8" width="259.2" height="607.68">';
  // What an OpenCode worker prints: the execute call's output starts with the return value as JSON.
  const event = (result) => JSON.stringify({ type: 'tool_use', part: { type: 'tool', tool: 'execute', state: { status: 'completed', output: `${JSON.stringify({ result })}\n\nLogs:\n` } } });
  const SOURCE = { name: 'figma', url: 'https://mcp.figma.com/mcp', instructions: 'Call create_session first.', calls: [{ tool: 'get_metadata', args: { fileKey: 'n5iABADfx4c0Ju4OW6KcmE', nodeId: '72:19984' }, file: 'mobile-light.txt' }] };
  const withSources = (project, sources = [SOURCE]) => {
    writeFileSync(join(project.root, '.claude', 'sources.json'), JSON.stringify({ sources }));
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '-m', 'sources');
  };
  const sourceCalls = (project) => project.allCalls().filter((call) => call.role === 'sources');

  // A design node the server calls too large comes back as an outline (no fills, no text styles) with a closing sentence. The
  // script must not save it as if it were the values: it asks for each part of it on its own.
  const OUTLINE = [
    '<frame id="72:18550" name="Visual" x="760" y="96" width="560" height="760">',
    '  <frame id="72:18551" name="Phone A" x="210" y="0" width="380" height="864" />',
    '  <frame id="72:18606" name="Phone B" x="0" y="60" width="380" height="864" />',
    '</frame>',
  ].join('\n') + 'IMPORTANT: The design was too large to fit into context with get_design_context. Instead you have received a sparse metadata response, you MUST call get_design_context on the IDs of the sublayers to get the full code. Split up the calls to ensure the sublayers do not also exceed the context limit.';
  const CONTEXT = { ...SOURCE, calls: [{ tool: 'get_design_context', args: { fileKey: 'n5iABADfx4c0Ju4OW6KcmE', nodeId: '72:18550' }, file: 'hero-visual.txt' }] };
  const PHONE_A = 'export default function PhoneA() { return <div className="bg-[var(--color\\/surface-2,white)] p-[8px]" /> }';
  const PHONE_B = 'export default function PhoneB() { return <div className="p-[8px]" /> }';

  it('asks for the parts of an outline one by one, keeps the outline as returned and marks it in the index', async () => {
    const scenario = { 'sources:sources:1': { stdout: [event(OUTLINE)] }, 'sources:sources:2': { stdout: [event(PHONE_A)] }, 'sources:sources:3': { stdout: [event(PHONE_B)] } };
    const project = makeProject({ names: ['Alpha'], scenario });
    withSources(project, [CONTEXT]);
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    const dir = join(project.root, 'design', 'sources', 'figma');
    assert.equal(readFileSync(join(dir, 'hero-visual.txt'), 'utf8'), OUTLINE, 'the outline is kept exactly as returned');
    assert.equal(readFileSync(join(dir, 'hero-visual--72-18551.txt'), 'utf8'), PHONE_A);
    assert.equal(readFileSync(join(dir, 'hero-visual--72-18606.txt'), 'utf8'), PHONE_B);
    const index = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'));
    assert.deepEqual(index.calls.map((call) => call.file), ['hero-visual.txt', 'hero-visual--72-18551.txt', 'hero-visual--72-18606.txt']);
    assert.equal(index.calls[0].sparse, true);
    assert.deepEqual(index.calls[0].children, ['hero-visual--72-18551.txt', 'hero-visual--72-18606.txt']);
    assert.equal(index.calls[0].ownValuesSaved, false);
    assert.equal(index.calls[1].parent, 'hero-visual.txt');
    assert.equal(sourceCalls(project).length, 3);
    assert.match(sourceCalls(project)[1].prompt, /72:18551/);
    assert.match(sourceCalls(project)[2].prompt, /72:18606/);
    const text = project.output.join('\n');
    assert.match(text, /hero-visual\.txt is only an outline \(the design is too large\); asking for its 2 parts/);
    assert.match(text, /1 node\(s\) were too large and came back as outlines \(hero-visual\.txt\)/);
    assert.match(text, /own fill, padding and radius of the node itself are not/);
    const given = savedSourcesText(project.root);
    assert.match(given, /hero-visual\.txt \(\d+ characters\): get_design_context .*ONLY AN OUTLINE/);
    assert.match(given, /values of its parts are in hero-visual--72-18551\.txt, hero-visual--72-18606\.txt/);
    assert.doesNotMatch(given, /hero-visual--72-18551\.txt \(\d+ characters\)[^\n]*ONLY AN OUTLINE/, 'a part that came back whole is not marked');
  });

  // sourcesVia "rest": the Figma REST spec (design/figma-spec.json) holds the own values of every node, so an outline of a node it
  // holds needs no part-by-part calls. The spec is put in place here; the REST fetch itself is tested above.
  describe('sourcesVia "rest"', () => {
    const REST_SPEC = (id, fileKey) => ({ source: { fileKey, fetchedAt: 'T' }, textStyles: [], frames: [{ id, name: 'Visual', type: 'FRAME', children: [{ id: '72:18551', name: 'Phone A', type: 'FRAME', stroke: { color: '#000000', weight: 1 } }] }] });
    const restProject = ({ via, specId = '72:18550', specFile = 'n5iABADfx4c0Ju4OW6KcmE' }) => {
      const scenario = { 'sources:sources:1': { stdout: [event(OUTLINE)] }, 'sources:sources:2': { stdout: [event(PHONE_A)] }, 'sources:sources:3': { stdout: [event(PHONE_B)] } };
      const project = makeProject({ names: ['Alpha'], scenario });
      const config = join(project.root, '.claude', 'orchestrator.json');
      writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, 'utf8')), ...(via ? { sourcesVia: via } : {}) }));
      if (specId) {
        mkdirSync(join(project.root, 'design'), { recursive: true });
        writeFileSync(join(project.root, 'design', 'figma-spec.json'), JSON.stringify(REST_SPEC(specId, specFile)));
      }
      withSources(project, [CONTEXT]);
      return project;
    };
    const indexOf = (project) => JSON.parse(readFileSync(join(project.root, 'design', 'sources', 'figma', 'index.json'), 'utf8'));

    it('makes no worker call for the parts of an outline the REST spec holds, and marks the index', async () => {
      const project = restProject({ via: 'rest' });
      const result = await project.run();
      assert.equal(result.status, 'done', project.output.join('\n'));
      assert.equal(sourceCalls(project).length, 1, 'only the outline call is made');
      const index = indexOf(project);
      assert.deepEqual(index.calls.map((call) => call.file), ['hero-visual.txt']);
      assert.equal(index.calls[0].sparse, true);
      assert.deepEqual(index.calls[0].children, []);
      assert.equal(index.calls[0].ownValuesSaved, true);
      assert.equal(index.calls[0].ownValuesFrom, 'design/figma-spec.json');
      assert.equal(readFileSync(join(project.root, 'design', 'sources', 'figma', 'hero-visual.txt'), 'utf8'), OUTLINE, 'the outline is kept as returned');
      assert.match(project.output.join('\n'), /holds the node with its own values: its parts are not asked for/);
      assert.doesNotMatch(project.output.join('\n'), /were too large and came back as outlines/, 'the own values are saved, so no warning that they are not');
      const given = savedSourcesText(project.root);
      assert.match(given, /ONLY AN OUTLINE .*are in design\/figma-spec\.json, read that node there/);
      assert.doesNotMatch(given, /NOT saved, so never guess/);
    });
    it('still asks for the parts when the REST spec does not hold the node', async () => {
      const project = restProject({ via: 'rest', specId: '99:1' });
      assert.equal((await project.run()).status, 'done');
      assert.equal(sourceCalls(project).length, 3);
      assert.equal(indexOf(project).calls[0].ownValuesSaved, false);
      assert.match(project.output.join('\n'), /"sourcesVia" is "rest", but node 72:18550 is not in the saved spec .*the parts of hero-visual\.txt are asked for one by one through MCP/);
    });
    it('still asks for the parts, and says why, when there is no REST spec at all (no token)', async () => {
      const project = restProject({ via: 'rest', specId: null });
      assert.equal((await project.run()).status, 'done');
      assert.equal(sourceCalls(project).length, 3);
      assert.match(project.output.join('\n'), /"sourcesVia" is "rest", but there is no readable design\/figma-spec\.json/);
    });
    it('does not take the same node id from the spec of another Figma file, and says so', async () => {
      const project = restProject({ via: 'rest', specFile: 'OTHERFILEKEY' });
      assert.equal((await project.run()).status, 'done');
      assert.equal(sourceCalls(project).length, 3);
      assert.equal(indexOf(project).calls[0].ownValuesSaved, false);
      assert.match(project.output.join('\n'), /the saved spec is of another Figma file \(OTHERFILEKEY, the call asks for n5iABADfx4c0Ju4OW6KcmE\)/);
    });
    it('changes nothing by default, even when the REST spec holds the node', async () => {
      const project = restProject({ via: null });
      assert.equal((await project.run()).status, 'done');
      assert.equal(sourceCalls(project).length, 3);
      assert.equal(indexOf(project).calls[0].ownValuesSaved, false);
    });
    it('refuses a value other than "rest" or "mcp"', () => {
      const project = restProject({ via: 'both', specId: null });
      assert.match(loadOrchestratorConfig(project.root).problems.join('\n'), /"sourcesVia" must be "rest" or "mcp"/);
    });
  });

  // "reuseSources": a fresh worktree copies the saved sources of another worktree when the Figma file is at the version they were
  // captured at. The REST step has already run in these tests: its version is in the driver state.
  describe('reuseSources', () => {
    const KEY = 'n5iABADfx4c0Ju4OW6KcmE';
    const setup = async ({ reuse, version = 'v7', savedVersion = 'v7' }) => {
      const { createHash } = await import('node:crypto');
      const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources:1': { stdout: [event(TREE)] } } });
      const config = join(project.root, '.claude', 'orchestrator.json');
      writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, 'utf8')), ...(reuse === undefined ? {} : { reuseSources: reuse }) }));
      withSources(project);
      const other = join(project.root, '..', 'other');
      git(project.root, 'worktree', 'add', '-q', '-b', 'other', other);
      const dir = join(other, 'design', 'sources', 'figma');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'mobile-light.txt'), TREE);
      writeFileSync(join(dir, 'index.json'), JSON.stringify({ source: 'figma', figma: { fileKey: KEY, version: savedVersion }, calls: [{ tool: 'get_metadata', args: SOURCE.calls[0].args, file: 'mobile-light.txt', chars: TREE.length, sha256: createHash('sha256').update(TREE).digest('hex') }] }));
      mkdirSync(join(project.root, '.claude', 'factory'), { recursive: true });
      writeFileSync(join(project.root, '.claude', 'factory', 'driver-state.json'), JSON.stringify({ buckets: {}, sources: { spec: 'design/figma-spec.json', fileKey: KEY, readAt: 'T', version } }));
      return project;
    };
    const savedIndex = (project) => JSON.parse(readFileSync(join(project.root, 'design', 'sources', 'figma', 'index.json'), 'utf8'));

    it('makes no design server call when another worktree holds the saved sources of the same Figma version', async () => {
      const project = await setup({ reuse: true });
      const result = await project.run();
      assert.equal(result.status, 'done', project.output.join('\n'));
      assert.equal(sourceCalls(project).length, 0);
      assert.equal(readFileSync(join(project.root, 'design', 'sources', 'figma', 'mobile-light.txt'), 'utf8'), TREE);
      assert.match(project.output.join('\n'), /reused the saved sources of .*other.* \(Figma version v7\): no design server call was made/);
    });
    it('captures as usual, and says why, when the Figma file has changed', async () => {
      const project = await setup({ reuse: true, version: 'v8' });
      assert.equal((await project.run()).status, 'done');
      assert.equal(sourceCalls(project).length, 1);
      assert.match(project.output.join('\n'), /another worktree could have been reused, but nothing was: .*of Figma version v7, the file is at v8/);
      assert.equal(savedIndex(project).figma.version, 'v8', 'the new captures are stamped with the version they were made at');
    });
    it('is on when the setting is not there at all', async () => {
      const project = await setup({});
      assert.equal((await project.run()).status, 'done');
      assert.equal(sourceCalls(project).length, 0);
      assert.match(project.output.join('\n'), /reused the saved sources of/);
    });
    it('does nothing when it is switched off with "reuseSources": false', async () => {
      const project = await setup({ reuse: false });
      assert.equal((await project.run()).status, 'done');
      assert.equal(sourceCalls(project).length, 1);
      assert.doesNotMatch(project.output.join('\n'), /reused|could have been reused/);
    });
    it('says nothing on a first run where reuse was never possible (no version, no other worktree)', async () => {
      const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources:1': { stdout: [event(TREE)] } } });
      withSources(project);
      assert.equal((await project.run()).status, 'done');
      assert.equal(sourceCalls(project).length, 1);
      assert.doesNotMatch(project.output.join('\n'), /reused|could have been reused/);
    });
  });

  // A worker that cannot use the MCP server (no login) is told apart from one that "did not make the call".
  it('says that the MCP server needs a login, not only that the worker made no call', async () => {
    const init = JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [{ name: 'figma-main-view', status: 'needs-auth' }] });
    const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources:1': { stdout: [init] }, 'sources:sources:2': { stdout: [init] } } });
    withSources(project);
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    const text = project.output.join('\n');
    assert.match(text, /the MCP server "figma-main-view" is not logged in \(needs-auth\) for this worker, and a headless worker cannot log in/);
    assert.match(text, /"server" in \.claude\/sources\.json/);
    assert.doesNotMatch(text, /the worker did not make the call/);
  });

  // `- Design nodes:` of a bucket block: its prompts carry only the saved design under those nodes; nothing is deleted.
  describe('"Design nodes" in a bucket block', () => {
    const entry = (id, size) => ({ id, name: `t${id}`, type: 'TEXT', text: { characters: 'x', fontFamily: `Font${id.replace(':', '_')}`, fontWeight: 700, fontSize: size, lineHeightPx: size, letterSpacingPx: 0 } });
    const SPEC = { source: { fileKey: 'FILE', fetchedAt: 'T' }, textStyles: [{ fontFamily: 'Font1_2', fontWeight: 700, fontSize: 64, lineHeightPx: 64, letterSpacingPx: 0, uses: 1, nodes: ['1:2'] }, { fontFamily: 'Font2_2', fontWeight: 700, fontSize: 28, lineHeightPx: 28, letterSpacingPx: 0, uses: 1, nodes: ['2:2'] }], frames: [{ id: '1:1', name: 'Hero', type: 'FRAME', children: [entry('1:2', 64)] }, { id: '2:1', name: 'Pricing', type: 'FRAME', children: [entry('2:2', 28)] }] };
    const call = (file, nodeId) => ({ tool: 'get_design_context', args: { fileKey: 'FILE', nodeId }, file, chars: 10 });
    const projectWith = (designLine) => {
      const project = makeProject({ names: ['Alpha'] });
      mkdirSync(join(project.root, 'design', 'sources', 'figma'), { recursive: true });
      writeFileSync(join(project.root, 'design', 'figma-spec.json'), JSON.stringify(SPEC));
      writeFileSync(join(project.root, 'design', 'sources', 'figma', 'index.json'), JSON.stringify({ source: 'figma', calls: [call('hero.txt', '1:1'), call('pricing.txt', '2:1')] }));
      if (designLine) {
        const plan = join(project.root, 'PLAN.md');
        writeFileSync(plan, readFileSync(plan, 'utf8').replace('- TDD: no', `- TDD: no\n${designLine}`));
      }
      git(project.root, 'add', '-A');
      git(project.root, 'commit', '-q', '-m', 'design');
      return project;
    };

    it('gives the builder only the design under its nodes, says so once, and leaves every file in place', async () => {
      const project = projectWith('- Design nodes: 2:1');
      const result = await project.run();
      assert.equal(result.status, 'done', project.output.join('\n'));
      const prompt = project.calls().find((item) => item.role === 'builder').prompt;
      assert.match(prompt, /pricing\.txt \(/);
      assert.match(prompt, /Font2_2/);
      assert.doesNotMatch(prompt, /hero\.txt \(/);
      assert.doesNotMatch(prompt, /Font1_2/);
      assert.match(prompt, /1 saved file\(s\) are not listed because they belong to other nodes of the design than this bucket's \(hero\.txt\)/);
      assert.equal(project.output.filter((line) => /Bucket 1: The prompts of this bucket carry only the saved design under 2:1/.test(line)).length, 1);
      assert.ok(existsSync(join(project.root, 'design', 'sources', 'figma', 'index.json')), 'nothing is deleted');
      assert.ok(existsSync(join(project.root, 'design', 'figma-spec.json')));
    });
    it('gives the builder the whole design when the bucket lists no nodes', async () => {
      const project = projectWith(null);
      assert.equal((await project.run()).status, 'done');
      const prompt = project.calls().find((item) => item.role === 'builder').prompt;
      assert.match(prompt, /hero\.txt \(/);
      assert.match(prompt, /pricing\.txt \(/);
      assert.doesNotMatch(prompt, /not listed because/);
    });
  });

  it('stops once, before any bucket, when a chain of outlines goes deeper than the limit', async () => {
    const chain = `<frame id="72:18550" name="Visual" x="0" y="0" width="560" height="760">\n  <frame id="72:18551" name="Phone A" x="0" y="0" width="380" height="864" />\n</frame>${OUTLINE.slice(OUTLINE.indexOf('IMPORTANT'))}`;
    const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources': { stdout: [event(chain)] } } });
    withSources(project, [CONTEXT]);
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.match(result.reason, /came back as an outline only \(the server says the design is too large\), and its parts cannot be asked for: it is already 6 levels below the node of the plan/);
    assert.equal(sourceCalls(project).length, 7, 'the node and one part on each of the six levels');
    assert.equal(project.calls().filter((call) => call.role !== 'sources').length, 0, 'no builder was started');
    assert.equal(existsSync(join(project.root, 'design', 'sources')), false, 'nothing is published from a half-done retrieval');
    const report = readFileSync(join(project.root, '.claude', 'factory', 'report.md'), 'utf8');
    assert.match(report, /list smaller nodes/);
  });

  it('stops once, before any bucket, when asking for all the parts would take more calls than the limit', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources': { stdout: [event(OUTLINE)] } } });
    withSources(project, [CONTEXT]);
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.match(result.reason, /its parts would need more than 100 extra calls/);
    assert.equal(sourceCalls(project).length, 51, 'fifty outlines asked for two parts each fill the limit; the fifty-first would pass it');
    assert.equal(project.calls().filter((call) => call.role !== 'sources').length, 0, 'no builder was started');
    assert.equal(existsSync(join(project.root, 'design', 'sources')), false);
  });

  it('stops when an outline has no part to ask for', async () => {
    const leaf = `<frame id="72:18550" name="Visual" x="0" y="0" width="1" height="1" />${OUTLINE.slice(OUTLINE.indexOf('IMPORTANT'))}`;
    const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources': { stdout: [event(leaf)] } } });
    withSources(project, [CONTEXT]);
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.match(result.reason, /its outline lists no part to ask for/);
    assert.equal(sourceCalls(project).length, 1);
  });

  it('remembers the asked-for parts: a second start makes only the missing call and never asks for the outline again', async () => {
    const scenario = { 'sources:sources:1': { stdout: [event(OUTLINE)] }, 'sources:sources:2': { stdout: [event(PHONE_A)] }, 'sources:sources:3': { stdout: [] }, 'sources:sources:4': { stdout: [] } };
    const project = makeProject({ names: ['Alpha'], scenario });
    withSources(project, [CONTEXT]);
    const first = await project.run();
    assert.equal(first.status, 'stopped');
    assert.match(first.reason, /hero-visual--72-18606\.txt\) failed 2 times: the worker did not make the call/);
    assert.equal(sourceCalls(project).length, 4);
    project.setScenario({ default: { stdout: [event(PHONE_B)] } });
    const again = await project.run();
    assert.equal(again.status, 'done', project.output.join('\n'));
    assert.equal(sourceCalls(project).length, 5, 'only the missing part was asked for again');
    const dir = join(project.root, 'design', 'sources', 'figma');
    assert.equal(readFileSync(join(dir, 'hero-visual--72-18606.txt'), 'utf8'), PHONE_B);
    assert.equal(JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')).calls.length, 3);
  });

  it('commits the saved sources only when "commitDesignSources": true is set', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources': { stdout: [event(TREE)] } } });
    withSources(project);
    const file = join(project.root, '.claude', 'orchestrator.json');
    const config = JSON.parse(readFileSync(file, 'utf8'));
    config.commitDesignSources = true;
    writeFileSync(file, JSON.stringify(config));
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '-m', 'commit the design sources');
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    const committed = git(project.root, 'show', '--name-only', '--format=', 'factory/1-alpha');
    assert.match(committed, /design\/sources\/figma\/mobile-light\.txt/);
    assert.match(committed, /design\/sources\/figma\/index\.json/);
    assert.doesNotMatch(project.output.join('\n'), /kept out of git/);
    const exclude = join(project.root, '.git', 'info', 'exclude');
    assert.doesNotMatch(existsSync(exclude) ? readFileSync(exclude, 'utf8') : '', /design\/sources/);
  });

  it('saves the raw result and publishes it with an index, kept out of git, and the first bucket commit does not carry it', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources': { stdout: [event(TREE)] } } });
    withSources(project);
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.equal(readFileSync(join(project.root, 'design', 'sources', 'figma', 'mobile-light.txt'), 'utf8'), TREE);
    const index = JSON.parse(readFileSync(join(project.root, 'design', 'sources', 'figma', 'index.json'), 'utf8'));
    assert.equal(index.calls[0].tool, 'get_metadata');
    assert.equal(index.calls[0].chars, TREE.length);
    assert.equal(index.capturedBy, 'fake');
    const committed = git(project.root, 'show', '--name-only', '--format=', 'factory/1-alpha');
    assert.doesNotMatch(committed, /design\/sources/, 'the saved sources are build inputs: kept out of git, not in the first commit');
    assert.match(readFileSync(join(project.root, '.git', 'info', 'exclude'), 'utf8'), /^design\/sources\/$/m);
    assert.match(project.output.join('\n'), /Design inputs are kept out of git \(design\/sources\/ added to \.git\/info\/exclude\)/);
    assert.equal(sourceCalls(project).length, 1);
    assert.match(sourceCalls(project)[0].prompt, /get_metadata/);
    const usage = readFileSync(join(project.root, '.claude', 'factory', 'usage.jsonl'), 'utf8').split('\n').filter(Boolean).map((text) => JSON.parse(text));
    assert.ok(usage.some((record) => record.role === 'sources' && record.bucket === 'sources'));
  });

  it('tries a call again when the worker did not make it', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources:1': { stdout: [] }, 'sources:sources:2': { stdout: [event(TREE)] } } });
    withSources(project);
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.equal(sourceCalls(project).length, 2);
    assert.match(project.output.join('\n'), /try 1 of 2 failed: the worker did not make the call/);
  });

  it('stops once, before any bucket, with the fix, when a result stays cut off', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources': { stdout: [event(CUT)] } } });
    withSources(project);
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.match(result.reason, /figma get_metadata \(mobile-light\.txt\) failed 2 times: the metadata looks cut off/);
    assert.equal(sourceCalls(project).length, 2, 'the call was tried twice');
    assert.equal(project.calls().filter((call) => call.role !== 'sources').length, 0, 'no builder was started');
    assert.equal(existsSync(join(project.root, 'design', 'sources')), false, 'nothing is published from a half-done retrieval');
    const report = readFileSync(join(project.root, '.claude', 'factory', 'report.md'), 'utf8');
    assert.match(report, /opencode mcp auth figma/);
    assert.match(report, /start the script again/);
  });

  it('keeps the calls already captured and does not repeat them on the next run', async () => {
    const second = { tool: 'get_metadata', args: { fileKey: 'n5iABADfx4c0Ju4OW6KcmE', nodeId: '72:20003' }, file: 'device.txt' };
    const scenario = { 'sources:sources:1': { stdout: [event(TREE)] }, 'sources:sources:2': { stdout: [event(CUT)] }, 'sources:sources:3': { stdout: [event(CUT)] } };
    const project = makeProject({ names: ['Alpha'], scenario });
    withSources(project, [{ ...SOURCE, calls: [SOURCE.calls[0], second] }]);
    const first = await project.run();
    assert.equal(first.status, 'stopped');
    assert.equal(sourceCalls(project).length, 3);
    assert.equal(existsSync(join(project.root, 'design', 'sources')), false);
    project.setScenario({ default: { stdout: [event(TREE)] } });
    const again = await project.run();
    assert.equal(again.status, 'done', project.output.join('\n'));
    assert.equal(sourceCalls(project).length, 4, 'only the missing call was made again');
    assert.equal(readFileSync(join(project.root, 'design', 'sources', 'figma', 'device.txt'), 'utf8'), TREE);
    assert.equal(readFileSync(join(project.root, 'design', 'sources', 'figma', 'mobile-light.txt'), 'utf8'), TREE);
  });

  it('does not call a worker again on a resume once the sources are saved', async () => {
    const project = makeProject({ names: ['Alpha', 'Beta'], scenario: { 'sources:sources': { stdout: [event(TREE)] }, '1:builder': { handoff: 'blocked' } } });
    withSources(project);
    assert.equal((await project.run()).status, 'stopped');
    assert.equal(sourceCalls(project).length, 1);
    project.setScenario({ default: {} });
    assert.equal((await project.run()).status, 'done');
    assert.equal(sourceCalls(project).length, 1);
  });

  it('stops before any worker when the sources file is wrong', async () => {
    const project = makeProject({ names: ['Alpha'] });
    withSources(project, [{ name: 'Bad Name', url: 'x', calls: [] }]);
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.match(result.reason, /Sources: .*needs a "name"/);
    assert.equal(project.allCalls().length, 0);
  });

  it('gives an OpenCode worker the server through OPENCODE_CONFIG_CONTENT and keeps its other settings', async () => {
    const worker = { tool: 'opencode', env: { OPENCODE_CONFIG_CONTENT: '{"model":"local/qwen","permission":{"question":"deny"}}' } };
    const project = makeProject({ names: ['Alpha'], worker, scenario: { 'sources:sources': { stdout: [event(TREE)] } } });
    withSources(project);
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
    const content = JSON.parse(sourceCalls(project)[0].openCodeConfig);
    assert.deepEqual(content.mcp.servers.figma, { type: 'remote', url: 'https://mcp.figma.com/mcp' });
    assert.equal(content.model, 'local/qwen');
    assert.deepEqual(content.permission, { question: 'deny' });
    assert.match(sourceCalls(project)[0].prompt, /ONE execute call/);
    assert.match(sourceCalls(project)[0].prompt, /tools\.figma\.get_metadata\(/);
  });

  it('gives a Claude worker the server through its clean-start MCP file and allows its tools', async () => {
    const project = makeProject({ names: ['Alpha'], worker: { tool: 'claude' }, scenario: { 'sources:sources': { stdout: [event(TREE)] } } });
    withSources(project);
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
    const argv = sourceCalls(project)[0].argv;
    assert.ok(argv.includes('--mcp-config'));
    assert.equal(argv[argv.indexOf('--allowedTools') + 1], 'mcp__figma');
    const file = JSON.parse(readFileSync(join(project.root, '.claude', 'factory', 'clean', 'mcp-sources.json'), 'utf8'));
    assert.deepEqual(file, { mcpServers: { figma: { type: 'http', url: 'https://mcp.figma.com/mcp' } } });
    assert.match(sourceCalls(project)[0].prompt, /tool get_metadata exactly once/);
  });

  it('says which icons of the saved design the plan does not name, and keeps the list in the run state', async () => {
    const ICONS = '<frame id="72:19984" name="Mobile" x="0" y="0" width="360" height="100">\n  <instance id="72:1" name="icon/check-thin" x="0" y="0" width="14" height="14" />\n  <instance id="72:2" name="icon/zoom-in" x="20" y="0" width="14" height="14" />\n</frame>';
    const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources': { stdout: [event(ICONS)] } } });
    writeFileSync(join(project.root, 'PLAN.md'), `${readFileSync(join(project.root, 'PLAN.md'), 'utf8')}\nIcons: the zoom-in icon.\n`);
    withSources(project);
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    const text = project.output.join('\n');
    assert.match(text, /the design uses 1 icon\(s\) the plan does not name: check-thin\./);
    assert.doesNotMatch(text, /does not name: .*zoom-in/);
    const state = JSON.parse(readFileSync(join(project.root, '.claude', 'factory', 'driver-state.json'), 'utf8'));
    assert.deepEqual(state.mcpSources.iconsNotInPlan, ['check-thin']);
  });
  it('stops at the sources step, before any call, when the budget of the run is spent', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources': { stdout: [event(TREE)] } } });
    withSources(project);
    const file = join(project.root, '.claude', 'orchestrator.json');
    const config = JSON.parse(readFileSync(file, 'utf8'));
    config.budgetUsd = 1;
    writeFileSync(file, JSON.stringify(config));
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '-m', 'budget');
    mkdirSync(join(project.root, '.claude', 'factory'), { recursive: true });
    writeFileSync(join(project.root, '.claude', 'factory', 'usage.jsonl'), `${JSON.stringify({ role: 'sources', usage: { cost: 2 } })}\n`);
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.match(result.reason, /^Sources: Budget: this run has cost \$2\.00, which reaches its budget of \$1\.00 \(budgetUsd\)/);
    assert.equal(sourceCalls(project).length, 0, 'no call was made');
    assert.match(readFileSync(join(project.root, '.claude', 'factory', 'report.md'), 'utf8'), /raise `budgetUsd` in \.claude\/orchestrator\.json/);
  });

  it('reports a usage limit as one, does not try the call a second time, and does not blame the design server or its login', async () => {
    const limitLine = JSON.stringify({ type: 'result', subtype: 'success', is_error: true, api_error_status: 429, terminal_reason: 'api_error', result: "You've hit your 5-hour limit · resets 8:10pm (Europe/Warsaw)" });
    const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources': { stdout: [limitLine] } } });
    withSources(project);
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.match(result.reason, /^Sources: Usage limit: the 5-hour limit of the account was reached \(resets 8:10pm \(Europe\/Warsaw\)\)\. It is not a failure of the work and nothing is lost\./);
    assert.equal(sourceCalls(project).length, 1, 'the same call into the same limit is not tried again');
    const report = readFileSync(join(project.root, '.claude', 'factory', 'report.md'), 'utf8');
    assert.match(report, /nothing is wrong with the design server or its login/);
    assert.doesNotMatch(report, /opencode mcp auth|Authenticate|logged in/, 'the login advice is for a login problem, not for a limit');
    assert.equal(project.calls().filter((call) => call.role !== 'sources').length, 0, 'no builder was started');
  });

  it('asks once for the rows of a table that are one component, records the others as skipped and tells the builders', async () => {
    const rows = ['<frame id="72:18661" name="Table" x="0" y="0" width="336" height="427">', '  <instance id="72:18662" name="Table header / Final" x="1" y="1" width="600" height="44" />', ...[63, 64, 65, 66].map((n) => `  <instance id="72:186${n}" name="Table row / Final" x="1" y="45" width="600" height="48" />`), '</frame>'].join('\n') + OUTLINE.slice(OUTLINE.indexOf('IMPORTANT'));
    const scenario = { 'sources:sources:1': { stdout: [event(rows)] }, 'sources:sources:2': { stdout: [event('export default function Header() {}')] }, 'sources:sources:3': { stdout: [event('export default function Row() {}')] } };
    const project = makeProject({ names: ['Alpha'], scenario });
    withSources(project, [{ ...CONTEXT, calls: [{ ...CONTEXT.calls[0], args: { fileKey: 'n5iABADfx4c0Ju4OW6KcmE', nodeId: '72:18661' } }] }]);
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.equal(sourceCalls(project).length, 3, 'the outline, the header and one row, not the other three');
    const index = JSON.parse(readFileSync(join(project.root, 'design', 'sources', 'figma', 'index.json'), 'utf8'));
    assert.deepEqual(index.calls[0].skippedParts.map((part) => part.nodeId), ['72:18664', '72:18665', '72:18666']);
    assert.match(savedSourcesText(project.root), /Of its repeated parts only the first of each name was asked for \(Table row \/ Final\)/);
  });
  it('says nothing about icons when the plan names them all or the design has none', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources': { stdout: [event(TREE)] } } });
    withSources(project);
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
    assert.doesNotMatch(project.output.join('\n'), /icon\(s\) the plan does not name/);
  });

  it('--sources-only saves the sources and builds nothing: no bucket, no branch, exit status done', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources': { stdout: [event(TREE)] } } });
    withSources(project);
    const result = await project.run({ sourcesOnly: true });
    assert.deepEqual(result, { status: 'done', sourcesOnly: true }, project.output.join('\n'));
    assert.equal(readFileSync(join(project.root, 'design', 'sources', 'figma', 'mobile-light.txt'), 'utf8'), TREE);
    assert.equal(project.allCalls().filter((call) => call.role !== 'sources').length, 0, 'no builder, reviewer or writer was started');
    assert.equal(git(project.root, 'branch', '--list', 'factory/*'), '', 'no bucket branch was made');
    assert.equal(git(project.root, 'branch', '--show-current'), 'main');
    assert.match(project.output.join('\n'), /Design sources are saved; no bucket was built \(--sources-only\)/);
  });

  it('--sources-only still stops once, with the fix, when a source cannot be read', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources': { stdout: [event(CUT)] } } });
    withSources(project);
    const result = await project.run({ sourcesOnly: true });
    assert.equal(result.status, 'stopped');
    assert.match(result.reason, /failed 2 times/);
  });

  it('--sources-only with nothing declared says so and is done', async () => {
    const project = makeProject({ names: ['Alpha'] });
    const result = await project.run({ sourcesOnly: true });
    assert.equal(result.status, 'done');
    assert.match(project.output.join('\n'), /Nothing to read: the plan has no Sources line and the project has no \.claude\/sources\.json/);
    assert.equal(project.allCalls().length, 0);
  });

  it('parseArgs reads --sources-only and leaves it off by default', () => {
    assert.equal(parseArgs(['--root', 'x', '--sources-only'], {}).sourcesOnly, true);
    assert.equal(parseArgs(['--root', 'x'], {}).sourcesOnly, false);
  });

  it('does nothing for a project without a sources file', async () => {
    const project = makeProject({ names: ['Alpha'] });
    assert.equal((await project.run()).status, 'done');
    assert.equal(sourceCalls(project).length, 0);
    assert.equal(existsSync(join(project.root, 'design', 'sources')), false);
  });

  it('tells every worker where the saved values are, and nobody else gets the section', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources': { stdout: [event(TREE)] } } });
    withSources(project);
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
    const builder = project.allCalls().find((call) => call.role === 'builder').prompt;
    assert.match(builder, /## Exact design values \(saved from the design tool before the run\)/);
    assert.match(builder, /never from the plan or a README, and never from memory/);
    assert.match(builder, /order is: saved values, then the reference images, then written text/);
    assert.match(builder, /design\/sources\/figma\/ holds the raw results of the figma server/);
    assert.match(builder, new RegExp(`mobile-light\\.txt \\(${TREE.length} characters\\): get_metadata \\{"fileKey":"n5iABADfx4c0Ju4OW6KcmE","nodeId":"72:19984"\\}`));
    const writer = project.allCalls().find((call) => call.role === 'writer').prompt;
    assert.doesNotMatch(writer, /Exact design values/);
    assert.doesNotMatch(sourceCalls(project)[0].prompt, /Exact design values/, 'the retrieval worker has its own short prompt');
  });
});

// Autonomous mode (scripts/autonomy.mjs): no permission prompts for a worker that changes files, and a deny list instead of an allowed list.
describe('autonomous mode: "autonomy": "full" in .claude/orchestrator.json', () => {
  const configure = (project, change) => {
    const file = join(project.root, '.claude', 'orchestrator.json');
    const config = JSON.parse(readFileSync(file, 'utf8'));
    change(config);
    writeFileSync(file, JSON.stringify(config));
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '-m', 'orchestrator');
  };
  it('refuses to start when a project command is one no worker may run, and names it; with autonomy off it starts', async () => {
    const make = (autonomy) => {
      const project = makeProject({ names: ['Alpha'], worker: { tool: 'claude' } });
      writeFileSync(join(project.root, 'AGENTS.md'), '# Demo\n\n## Commands\n\n```\nnode check.mjs   # test\ngit tag --list && node check.mjs   # lint\n```\n');
      configure(project, (config) => { config.autonomy = autonomy; });
      return project;
    };
    const full = make('full');
    const refused = await full.run();
    assert.equal(refused.status, 'not-ready', full.output.join('\n'));
    assert.match(refused.problems.join('\n'), /lint[\s\S]*git tag --list[\s\S]*Bash\(git tag \*\)/);
    assert.equal(full.allCalls().length, 0);
    const off = make('off');
    assert.equal((await off.run()).status, 'done', off.output.join('\n'));
  });

  it('keeps a question about structure for the owner', () => {
    assert.match(autoAnswerText('where should the settings live?'), /structure[\s\S]*never[\s\S]*Decision[\s\S]*Then the owner is asked\.$/);
  });

  it('rewrites the usage summary after every worker call, not only at the end', async () => {
    const project = makeProject({ names: ['Alpha'] });
    writeFileSync(join(project.root, 'probe.mjs'), "import { appendFileSync, existsSync, mkdirSync } from 'node:fs';\nmkdirSync('.claude/factory', { recursive: true });\nappendFileSync('.claude/factory/probe.txt', `${existsSync('.claude/factory/usage.md')}\\n`);\n");
    writeFileSync(join(project.root, 'AGENTS.md'), '# Demo\n\n## Commands\n\n```\nnode probe.mjs   # test\n```\n');
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '-m', 'probe');
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
    assert.match(readFileSync(join(project.root, '.claude', 'factory', 'probe.txt'), 'utf8'), /true/, 'the checks after the builder see its cost');
  });

  it('replaces the permission flags of a Claude builder with no prompts and the deny list, and leaves the reviewer alone', async () => {
    const project = makeProject({ names: ['Alpha'], worker: { tool: 'claude' } });
    configure(project, (config) => {
      config.autonomy = 'full';
      config.workers.builder.command.push('--permission-mode', 'acceptEdits', '--allowedTools', 'Bash(git *)');
    });
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    const builder = project.allCalls().find((call) => call.role === 'builder');
    assert.ok(builder, 'a builder was started');
    assert.equal(builder.argv.includes('acceptEdits'), false);
    assert.equal(builder.argv[builder.argv.indexOf('--permission-mode') + 1], 'bypassPermissions');
    const deny = builder.argv[builder.argv.indexOf('--disallowedTools') + 1];
    assert.match(deny, /Bash\(git push --force \*\)/);
    assert.match(deny, /Bash\(git commit \*\)/);
    for (const call of project.allCalls().filter((other) => other.role === 'reviewer')) assert.equal(call.argv.includes('bypassPermissions'), false, 'the reviewer stays read-only');
    assert.match(project.output.join('\n'), /Autonomous mode \(builder\): no permission prompts/);
  });
  it('carries a git-ignored local file over from another worktree only when "carryLocalFiles": true is set', async () => {
    const { loadOrchestratorConfig } = await import('./factory-run.mjs');
    const project = makeProject({ names: ['Alpha'] });
    assert.equal(loadOrchestratorConfig(project.root).carryLocalFiles, false, 'off by default: the driver does not touch files that are not its own');
    configure(project, (config) => { config.carryLocalFiles = true; });
    assert.equal(loadOrchestratorConfig(project.root).carryLocalFiles, true);
    configure(project, (config) => { config.carryLocalFiles = 'yes'; });
    assert.equal(loadOrchestratorConfig(project.root).carryLocalFiles, false, 'only the value true counts');
  });
  it('stops at once, with the state kept, when a builder is cut off by the usage limit: no second attempt', async () => {
    const limitLine = JSON.stringify({ type: 'result', is_error: true, api_error_status: 429, result: "You've hit your 5-hour limit · resets 8:10pm (Europe/Warsaw)" });
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder': { stdout: [limitLine] } } });
    configure(project, (config) => { config.limits = { maxAttempts: 3 }; });
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.match(result.reason, /Usage limit: the 5-hour limit of the account was reached.*The builder worker was cut off\. Start the script again after the reset/s);
    assert.equal(project.calls().filter((call) => call.role === 'builder').length, 1, 'three attempts were allowed and none was spent on the limit');
    assert.equal(git(project.root, 'log', '--format=%s', 'main..HEAD'), '', 'nothing was committed');
  });
  const spendOf = (project, cost) => {
    mkdirSync(join(project.root, '.claude', 'factory'), { recursive: true });
    writeFileSync(join(project.root, '.claude', 'factory', 'usage.jsonl'), `${JSON.stringify({ role: 'sources', usage: { cost } })}\n`);
  };

  it('stops before a worker starts once the run has cost its budgetUsd (summed from usage.jsonl)', async () => {
    const project = makeProject({ names: ['Alpha'] });
    configure(project, (config) => { config.budgetUsd = 4; });
    spendOf(project, 5);
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.match(result.reason, /Budget: this run has cost \$5\.00, which reaches its budget of \$4\.00 \(budgetUsd\)\. Nothing more was started\./);
    assert.equal(project.calls().length, 0, 'no worker was started');
  });

  it('goes on while the run is under its budget, and has no limit without one', async () => {
    const under = makeProject({ names: ['Alpha'] });
    configure(under, (config) => { config.budgetUsd = 100; });
    spendOf(under, 5);
    assert.equal((await under.run()).status, 'done', under.output.join('\n'));
    const none = makeProject({ names: ['Alpha'] });
    spendOf(none, 5000);
    assert.equal((await none.run()).status, 'done', none.output.join('\n'));
  });

  it('takes --budget in place of budgetUsd, and the stop names both ways on', async () => {
    assert.equal(parseArgs(['--budget', '12.5']).budgetUsd, 12.5);
    assert.equal(parseArgs([]).budgetUsd, undefined);
    const raised = makeProject({ names: ['Alpha'] });
    configure(raised, (config) => { config.budgetUsd = 4; });
    spendOf(raised, 5);
    assert.equal((await raised.run({ budgetUsd: 100 })).status, 'done', raised.output.join('\n'));
    const lowered = makeProject({ names: ['Alpha'] });
    spendOf(lowered, 5);
    const result = await lowered.run({ budgetUsd: 3 });
    assert.equal(result.status, 'stopped');
    assert.match(result.reason, /\$3\.00 \(budgetUsd\).*budgetUsd.*\.claude\/orchestrator\.json.*--budget/s);
    const wrong = makeProject({ names: ['Alpha'] });
    assert.equal((await wrong.run({ budgetUsd: Number.NaN })).status, 'not-ready');
    assert.match(wrong.output.join('\n'), /--budget must be a number of dollars above 0/);
  });

  it('warns once when the run has cost 80 percent of its budget', async () => {
    const near = makeProject({ names: ['Alpha'] });
    configure(near, (config) => { config.budgetUsd = 10; });
    spendOf(near, 8.5);
    assert.equal((await near.run()).status, 'done', near.output.join('\n'));
    assert.equal(near.output.filter((line) => /Warning: this run has cost \$8\.50, 85% of its budget of \$10\.00/.test(line)).length, 1, near.output.join('\n'));
    const far = makeProject({ names: ['Alpha'] });
    configure(far, (config) => { config.budgetUsd = 100; });
    spendOf(far, 5);
    await far.run();
    assert.doesNotMatch(far.output.join('\n'), /% of its budget/);
  });

  it('stops with the fix for a budgetUsd that is not a number of dollars', async () => {
    const project = makeProject({ names: ['Alpha'] });
    configure(project, (config) => { config.budgetUsd = 'plenty'; });
    const result = await project.run();
    assert.equal(result.status, 'not-ready');
    assert.match(`${JSON.stringify(result)}\n${project.output.join('\n')}`, /"budgetUsd" must be a number of dollars above 0/);
  });

  it('does nothing without the setting', async () => {
    const project = makeProject({ names: ['Alpha'], worker: { tool: 'claude' } });
    configure(project, (config) => config.workers.builder.command.push('--permission-mode', 'acceptEdits'));
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
    const builder = project.allCalls().find((call) => call.role === 'builder');
    assert.equal(builder.argv[builder.argv.indexOf('--permission-mode') + 1], 'acceptEdits');
    assert.equal(builder.argv.includes('--disallowedTools'), false);
    assert.doesNotMatch(project.output.join('\n'), /Autonomous mode/);
  });
  it('does not widen a worker that is not Claude', async () => {
    const project = makeProject({ names: ['Alpha'] });
    configure(project, (config) => { config.autonomy = 'full'; });
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
    const builder = project.allCalls().find((call) => call.role === 'builder');
    assert.equal(builder.argv.includes('bypassPermissions'), false);
  });
  it('answers a blocked builder once from the plan\'s Decision policy and goes on, without asking the owner', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { handoff: 'blocked' } } });
    configure(project, (config) => { config.autonomy = 'full'; });
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    const prompts = project.calls().filter((call) => call.role === 'builder').map((call) => call.prompt);
    assert.equal(prompts.length, 2, 'the builder was asked to go on once');
    assert.doesNotMatch(prompts[0], /Your question was:/, 'the first prompt carries no answer');
    assert.match(prompts[1], /The user's answers to your earlier questions[\s\S]*Your question was: which format do you want\?[\s\S]*Decision policy[\s\S]*Decision: <question> -> <choice>/);
    assert.match(project.output.join('\n'), /the builder asked "which format do you want\?"; the plan's Decision policy answers it/);
    assert.equal(existsSync(join(project.root, '.claude', 'factory', 'report.md')), false, 'no stop was reported');
  });
  it('lists every Decision: line of a handoff under Known gaps of the pull request text, for the owner to read at the merge', async () => {
    const { prFacts } = await import('./factory-run.mjs');
    const root = mkdtempSync(join(tmpdir(), 'factory-decisions-'));
    try {
      mkdirSync(join(root, '.claude', 'factory', 'handoff'), { recursive: true });
      writeFileSync(join(root, '.claude', 'factory', 'handoff', '1.md'), ['Changed: a.js', 'Ran: node check.mjs: exit 0', 'Done when:', '- done: done (checked)', 'Notes: Decision: PhoneFrame fill of the second phone -> the first phone\'s (rule: source order, no saved value)', '- Decision: thin check icon -> created from design/system/icons (rule: asset the plan forgot)', '- something else the caller should know', '', 'Status: done', ''].join('\n'));
      const { gaps } = prFacts({ root, state: { buckets: { 1: {} } }, ids: ['1'] });
      assert.ok(gaps.includes('Decided by the run, not by the owner: PhoneFrame fill of the second phone -> the first phone\'s (rule: source order, no saved value)'), JSON.stringify(gaps));
      assert.ok(gaps.includes('Decided by the run, not by the owner: thin check icon -> created from design/system/icons (rule: asset the plan forgot)'), JSON.stringify(gaps));
      assert.equal(gaps.some((line) => /something else/.test(line)), false, 'only Decision: lines are listed');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('asks the owner when the builder is blocked again after that one answer', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { handoff: 'blocked' }, '1:builder:2': { handoff: 'blocked' } } });
    configure(project, (config) => { config.autonomy = 'full'; });
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.equal(project.calls().filter((call) => call.role === 'builder').length, 2, 'one automatic answer, not more');
    const report = readFileSync(join(project.root, '.claude', 'factory', 'report.md'), 'utf8');
    assert.match(report, /which format do you want\?/);
    assert.match(report, /\.claude[\\/]factory[\\/]answers[\\/]1\.md/);
  });
  it('does not answer for the owner without the setting', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { handoff: 'blocked' } } });
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.equal(project.calls().filter((call) => call.role === 'builder').length, 1);
    assert.equal(existsSync(join(project.root, '.claude', 'factory', 'answers', '1.md')), false);
  });
  it('stops with the fix when the setting has a value it does not know', async () => {
    const project = makeProject({ names: ['Alpha'] });
    configure(project, (config) => { config.autonomy = 'sometimes'; });
    const result = await project.run();
    assert.equal(result.status, 'not-ready');
    assert.match(`${JSON.stringify(result)}\n${project.output.join('\n')}`, /"autonomy" must be "full" or "off"/);
  });
});

describe('evidence written by the driver itself', () => {
  it('records what the checks ran for a bucket whose builder never called the guard, so the reviewer has it', async () => {
    const project = makeProject({ names: ['Alpha'] });
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    const evidence = readFileSync(join(project.root, '.claude', 'factory', 'evidence', '1.md'), 'utf8');
    assert.match(evidence, /by factory-run\.mjs \(the driver\)\. Result: all passed\./);
    assert.match(evidence, /Handoff: complete and done/);
  });
});

describe('the changelog when git has no hook that writes it (round 5: no entry for any bucket)', () => {
  // The kit's changelog script, reduced to what the driver calls: `should-skip` (exit 1 = do not skip) and `add`, which reads the
  // bump and the entry from the environment.
  const FAKE_CHANGELOG = `import { readFileSync, writeFileSync } from 'node:fs';
const command = process.argv[2];
if (command === 'should-skip') process.exit(1);
if (command === 'add') {
  const text = readFileSync('CHANGELOG.md', 'utf8');
  writeFileSync('CHANGELOG.md', text.replace('## Unreleased\\n', \`## Unreleased\\n\\n- \${process.env.CHANGELOG_ENTRY} [\${process.env.CHANGELOG_BUMP}]\\n\`));
}
`;
  const withChangelog = () => {
    const project = makeProject({ names: ['Alpha', 'Beta'] });
    writeFileSync(join(project.root, 'CHANGELOG.md'), '# Changelog\n\n## Unreleased\n');
    mkdirSync(join(project.root, 'scripts'), { recursive: true });
    writeFileSync(join(project.root, 'scripts', 'changelog.mjs'), FAKE_CHANGELOG);
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '-m', 'add the changelog');
    return project;
  };

  it('writes the entry itself before the commit of each bucket, and the entry is in the commit', async () => {
    const project = withChangelog();
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    const changelog = spawnSync('git', ['show', 'HEAD:CHANGELOG.md'], { cwd: project.root, encoding: 'utf8' }).stdout;
    assert.match(changelog, /Alpha \(bucket 1\) \[patch\]/);
    assert.match(changelog, /Beta \(bucket 2\) \[patch\]/);
    assert.match(project.output.join('\n'), /the changelog entry was written by the script, because git has no hook that writes it/);
  });

  it('puts the changelog back when the hook refuses the commit, so a restart writes the entry once and not twice (round 6)', async () => {
    const project = withChangelog();
    writeFileSync(join(project.root, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const result = await project.run();
    assert.equal(result.status, 'stopped', project.output.join('\n'));
    const changed = spawnSync('git', ['diff', 'HEAD', '--name-only', '--', 'CHANGELOG.md'], { cwd: project.root, encoding: 'utf8' }).stdout.trim();
    assert.equal(changed, '', 'CHANGELOG.md is back at its committed text, in the index and in the folder');
    assert.match(project.output.join('\n'), /the changelog entry was written by the script/);
  });

  it('uses the bump a bucket asks for with a Changelog line', async () => {
    const project = withChangelog();
    const plan = join(project.root, 'PLAN.md');
    writeFileSync(plan, readFileSync(plan, 'utf8').replace(/(\*\*Bucket 1:[^\n]*\n)/, '$1- Changelog: minor\n'));
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '-m', 'ask for a minor bump');
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.match(spawnSync('git', ['show', 'HEAD:CHANGELOG.md'], { cwd: project.root, encoding: 'utf8' }).stdout, /Alpha \(bucket 1\) \[minor\]/);
  });

  it('does nothing about the changelog in a project without the script', async () => {
    const project = makeProject({ names: ['Alpha'] });
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.doesNotMatch(project.output.join('\n'), /changelog entry/);
  });
});

describe('savedSourcesText: the saved design values as the text of a prompt', () => {
  it('is empty for a project that saved nothing', () => {
    assert.equal(savedSourcesText(makeProject().root), '');
  });
  it('lists the text styles of design/figma-spec.json with their exact numbers', () => {
    const project = makeProject();
    mkdirSync(join(project.root, 'design'), { recursive: true });
    const style = { fontFamily: 'Manrope', fontWeight: 700, fontSize: 13, lineHeightPx: 16.9, letterSpacingPx: 1.04, textCase: 'UPPER', uses: 2, nodes: ['72:20251'] };
    writeFileSync(join(project.root, 'design', 'figma-spec.json'), JSON.stringify({ source: { fileKey: 'K', fetchedAt: 'T' }, textStyles: [style], frames: [] }));
    const text = savedSourcesText(project.root);
    assert.match(text, /design\/figma-spec\.json holds the exact values of the design/);
    assert.match(text, /Manrope 700, size 13, line height 16\.9 px, letter spacing 1\.04 px, UPPER \(2 uses, e\.g\. node 72:20251\)/);
  });
  it('says so when a saved file cannot be read, instead of leaving it out', () => {
    const project = makeProject();
    mkdirSync(join(project.root, 'design', 'sources', 'figma'), { recursive: true });
    writeFileSync(join(project.root, 'design', 'figma-spec.json'), '{ broken');
    writeFileSync(join(project.root, 'design', 'sources', 'figma', 'index.json'), '{ broken');
    const text = savedSourcesText(project.root);
    assert.match(text, /design\/figma-spec\.json could not be read/);
    assert.match(text, /design\/sources\/figma\/index\.json could not be read/);
  });
});

// The driver runs the real crawl runner; only Playwright's command line is a stand-in. It "sees" a control that was
// dead before the run, and one that appears once the first bucket's file exists.
describe('the interaction crawl in the factory run', () => {
  const CRAWL_E2E = "import { mkdirSync, writeFileSync } from 'node:fs';\nmkdirSync('e2e-out', { recursive: true });\nwriteFileSync('e2e-out/home.png', 'png');\n";
  const FAKE_PLAYWRIGHT = `
const fs = require('node:fs');
fs.mkdirSync('.claude/factory', { recursive: true });
fs.appendFileSync('.claude/factory/crawl-runs.txt', 'run\\n');
const dead = (name) => ({ route: '/', state: '', width: 1920, kind: 'button', name, cursor: 'pointer', hoverChanged: false, clickChanged: false });
const controls = [dead('Old'), ...(fs.existsSync('1.txt') ? [dead('Fresh')] : [])];
fs.writeFileSync(process.env.FACTORY_CRAWL_OUT, JSON.stringify({ states: 1, controls }));
process.exit(fs.existsSync('.claude/factory/CRAWL_FAILS') ? 1 : 0);
`;
  const ENVIRONMENT = { ...ENV, TEST_E2E: 'browser', REVIEW_MODE: 'advisory' };

  function crawlProject({ names = ['Alpha'], e2e = true, settings = {} } = {}) {
    const project = makeProject({ names, review: {}, settings });
    const write = (path, text) => {
      mkdirSync(join(project.root, path, '..'), { recursive: true });
      writeFileSync(join(project.root, path), text);
    };
    let plan = readFileSync(join(project.root, 'PLAN.md'), 'utf8');
    if (e2e) plan = plan.replace(/^- Done when: .*$/gm, '$&\n- E2E: yes');
    write('PLAN.md', plan);
    write('AGENTS.md', '# Demo\n\n## Commands\n\n```\nnode check.mjs   # test\nnode e2e.mjs   # e2e\n```\n');
    write('e2e.mjs', CRAWL_E2E);
    write('playwright.config.mjs', 'export default {};\n');
    write('.gitignore', '.claude/factory/\nnode_modules/\n');
    write('node_modules/@playwright/test/package.json', '{ "name": "@playwright/test", "version": "0.0.0" }');
    write('node_modules/@playwright/test/cli.js', FAKE_PLAYWRIGHT);
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '--amend', '--no-edit');
    const runs = () => {
      const file = join(project.root, '.claude', 'factory', 'crawl-runs.txt');
      return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).length : 0;
    };
    const prText = (id) => readFileSync(join(project.root, '.claude', 'factory', `pr-${id}.md`), 'utf8');
    return { ...project, runs, prText };
  }
  const of = (project, role) => project.calls().filter((call) => call.role === role);

  it('sends what is new since before the bucket to one fixer, lists everything for the reviewer, and does not stop', async () => {
    const project = crawlProject();
    const result = await project.run({ env: ENVIRONMENT });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(project.runs(), 3, 'before the bucket, after it, and after the fix');
    assert.equal(of(project, 'fixer').length, 1);
    assert.match(of(project, 'fixer')[0].prompt, /interaction crawl[\s\S]*dead-control: "Fresh"/);
    assert.doesNotMatch(of(project, 'fixer')[0].prompt, /dead-control: "Old"/);
    const [reviewer] = of(project, 'reviewer');
    assert.match(reviewer.prompt, /New with this bucket:[\s\S]*"Fresh"[\s\S]*Already there before it:[\s\S]*"Old"/);
    assert.match(project.prText(1), /Interaction crawl[\s\S]*"Fresh"/);
    assert.equal(existsSync(join(project.root, '.factory-crawl')), false);
  });

  it('does not send a finding of an earlier bucket to a later one again', async () => {
    const project = crawlProject({ names: ['Alpha', 'Beta'] });
    const result = await project.run({ env: ENVIRONMENT });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.deepEqual(of(project, 'fixer').map((call) => call.bucket), ['1']);
    assert.equal(project.runs(), 4);
  });

  const sweepOf = (project) => join(project.root, '.claude', 'factory', 'final-sweep.md');

  it('sweeps after the last bucket, clicking through again only when something was built since the last look', async () => {
    const single = crawlProject();
    await single.run({ env: ENVIRONMENT });
    assert.equal(single.runs(), 3, 'the look after the last fix is still current');
    assert.match(readFileSync(sweepOf(single), 'utf8'), /# Final sweep[\s\S]*dead-control/);
    assert.match(single.prText(1), /### Final sweep[\s\S]*dead-control: "Fresh"/);

    const later = crawlProject({ names: ['Alpha', 'Beta'] });
    const plan = readFileSync(join(later.root, 'PLAN.md'), 'utf8').replace(/(\*\*Bucket 2[\s\S]*?)\n- E2E: yes/, '$1');
    writeFileSync(join(later.root, 'PLAN.md'), plan);
    git(later.root, 'add', '-A');
    git(later.root, 'commit', '-q', '--amend', '--no-edit');
    const result = await later.run({ env: ENVIRONMENT });
    assert.equal(result.status, 'done', later.output.join('\n'));
    assert.equal(later.runs(), 4, 'before, after bucket 1, after its fix, and once more because bucket 2 came after');
    assert.match(later.output.join('\n'), /Final sweep/);
    assert.match(later.prText(2), /### Final sweep[\s\S]*dead-control/);
    assert.doesNotMatch(later.prText(1), /### Final sweep/);
  });

  it('has nothing to sweep in a project without a user interface', async () => {
    const plain = crawlProject({ e2e: false });
    await plain.run({ env: ENVIRONMENT });
    assert.equal(plain.runs(), 0);
    assert.equal(existsSync(sweepOf(plain)), false);
    assert.doesNotMatch(plain.output.join('\n'), /Final sweep/);
  });

  it('does not click through the app again for a bucket that changed only backend files, and says so', async () => {
    const project = crawlProject();
    for (const folder of ['api', 'e2e']) mkdirSync(join(project.root, folder));
    project.setScenario({ '1:builder': { writes: { '1.txt': 'built 1', 'api/orders.py': 'x = 1', 'api/test_orders.py': 'pass', 'e2e/orders.spec.ts': '// spec' } } });
    const result = await project.run({ env: ENVIRONMENT });
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.equal(project.runs(), 1, 'only the look before the first bucket');
    assert.match(project.output.join('\n'), /interaction crawl is skipped[\s\S]*only backend files/);
  });

  it('still clicks through when a backend bucket also touches a page', async () => {
    const mixed = crawlProject();
    for (const folder of ['api', 'app']) mkdirSync(join(mixed.root, folder));
    mixed.setScenario({ '1:builder': { writes: { '1.txt': 'built 1', 'api/orders.py': 'x = 1', 'app/orders.tsx': 'export {};' } } });
    await mixed.run({ env: ENVIRONMENT });
    assert.equal(mixed.runs(), 3, `before the bucket, after its checks and after the fixer that got the new finding\n${mixed.output.join('\n')}`);
    assert.doesNotMatch(mixed.output.join('\n'), /interaction crawl is skipped/);
  });

  it('says why a bucket with a user interface gets no crawl', async () => {
    const off = crawlProject({ names: ['Alpha', 'Beta'], settings: { crawl: false } });
    await off.run({ env: ENVIRONMENT });
    assert.equal(off.output.filter((line) => /interaction crawl is not used[\s\S]*"crawl": false/.test(line)).length, 1, off.output.join('\n'));
    const native = crawlProject();
    await native.run({ env: { ...ENVIRONMENT, TEST_E2E: 'native' } });
    assert.match(native.output.join('\n'), /interaction crawl is not used[\s\S]*tests\.e2e is "native"/);
    const plain = crawlProject({ e2e: false, settings: { crawl: false } });
    await plain.run({ env: ENVIRONMENT });
    assert.doesNotMatch(plain.output.join('\n'), /interaction crawl/i, 'a bucket without a user interface hears nothing');
  });

  it('leaves a bucket without a user interface alone, and can be switched off', async () => {
    const plain = crawlProject({ e2e: false });
    await plain.run({ env: ENVIRONMENT });
    assert.equal(plain.runs(), 0);
    const off = crawlProject({ settings: { crawl: false } });
    await off.run({ env: ENVIRONMENT });
    assert.equal(off.runs(), 0);
  });

  it('a crawl that does not finish is reported as a gap, sends no fixer and does not stop the run', async () => {
    const project = crawlProject();
    mkdirSync(join(project.root, '.claude', 'factory'), { recursive: true });
    writeFileSync(join(project.root, '.claude', 'factory', 'CRAWL_FAILS'), '');
    const result = await project.run({ env: ENVIRONMENT });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(of(project, 'fixer').length, 0);
    assert.match(project.prText(1), /interaction crawl did not finish/i);
  });
});

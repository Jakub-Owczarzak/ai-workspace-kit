// Run: node --test factory-run.test.mjs
// The driver is tested with FAKE workers: small node scripts that run as real child processes (so spawning, time limits,
// handoff files and git are real) but never call a model. A scenario file says what each worker call does.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { markBucketDone, runFactory } from './factory-run.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DRIVER = join(HERE, 'factory-run.mjs');
const BUILDER_TEMPLATE = readFileSync(join(HERE, '..', 'agents', 'factory-builder.md'), 'utf8');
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
fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ bucket, role, n, promptChars: prompt.length, prompt, cwd: process.cwd(), argv: process.argv.slice(2) }) + '\\n');
const step = scenario[bucket + ':' + role + ':' + n] ?? scenario[bucket + ':' + role] ?? scenario.default ?? {};
if (step.sleepMs) await new Promise((resolve) => setTimeout(resolve, step.sleepMs));
const writes = step.writes ?? (role === 'builder' ? { [bucket + '.txt']: 'built ' + bucket } : {});
for (const [file, text] of Object.entries(writes)) fs.writeFileSync(file, text);
for (const file of step.removes ?? []) fs.rmSync(file, { force: true });
if (step.crashAfterWrite) process.exit(1);
if (step.exit) process.exit(step.exit);
const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' });
const changed = status.split(/\\r?\\n/).filter(Boolean).map((line) => line.slice(3).trim()).filter((file) => !file.startsWith('.claude/factory/') && file !== 'PLAN.md' && !(step.hideFromHandoff ?? []).includes(file));
const kind = step.handoff ?? 'done';
if (kind !== 'none') {
  const lines = ['Changed: ' + (changed.join(', ') || 'nothing'), 'Ran: node check.mjs: exit 0'];
  if (kind !== 'incomplete') lines.push('Done when:', '- done: done (checked)');
  lines.push('Notes: none', '', kind === 'blocked' ? 'Status: blocked: which format do you want?' : 'Status: done');
  fs.mkdirSync(path.dirname(handoff), { recursive: true });
  fs.writeFileSync(handoff, lines.join('\\n') + '\\n');
}
`;

const CHECK = `import fs from 'node:fs';
if (fs.existsSync('FAIL')) { console.log('check failed: FAIL file present'); process.exit(1); }
console.log('check ok');
`;

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

const git = (root, ...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();

/** A git project with a two-bucket plan, a project check, the builder template and a worker config. */
function makeProject({ names = ['Alpha', 'Beta'], scenario = {}, worker = {}, withWorker = true, agents = true } = {}) {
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
  }
  if (withWorker) {
    const command = ['node', 'fake-worker.mjs', '{prompt_file}', '{handoff}', '{bucket}', '{role}', scenarioFile];
    writeFileSync(join(root, '.claude', 'orchestrator.json'), JSON.stringify({ workers: { builder: { command, tool: 'fake', side: 'local', timeoutSeconds: 20, ...worker } } }, null, 2));
  }
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 'test@example.invalid');
  git(root, 'config', 'user.name', 'test');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'start');
  const calls = () => (existsSync(join(outside, 'calls.jsonl')) ? readFileSync(join(outside, 'calls.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
  const setScenario = (next) => writeFileSync(scenarioFile, JSON.stringify(next));
  const quiet = [];
  const run = (options = {}) => runFactory({ root, env: ENV, out: (line) => quiet.push(line), ...options });
  return { root, calls, setScenario, run, output: quiet, startCommit: git(root, 'rev-parse', 'main') };
}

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
    assert.equal(first.cwd.replace(/\\/g, '/').toLowerCase(), project.root.replace(/\\/g, '/').toLowerCase());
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
    assert.equal(lines.length, 2);
    assert.deepEqual(lines.map((line) => [line.role, line.bucket, line.tool, line.side, line.exit]), [['builder', '1', 'fake', 'local', 0], ['builder', '2', 'fake', 'local', 0]]);
    assert.ok(lines.every((line) => typeof line.seconds === 'number' && line.promptChars > 0 && 'usage' in line));
  });

  it('puts every bucket on one branch with the single layout', async () => {
    const project = makeProject();
    const result = await project.run({ env: { ...ENV, FACTORY_PR_LAYOUT: 'single' } });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(git(project.root, 'branch', '--show-current'), 'factory/demo-plan');
    assert.equal(git(project.root, 'log', '--format=%s', 'main..factory/demo-plan').split('\n').length, 2);
  });
});

describe('what stops the run, with a report and nothing committed', () => {
  const reportOf = (project) => readFileSync(join(project.root, '.claude', 'factory', 'report.md'), 'utf8');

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
    const silent = makeProject({ scenario: { '1:builder:1': { handoff: 'none' } } });
    assert.equal((await silent.run()).status, 'stopped');
    assert.match(reportOf(silent), /handoff/i);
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
    const project = makeProject({ scenario: { '1:builder:1': { writes: { FAIL: 'x', '1.txt': 'built 1' } }, '1:fixer': { writes: { FAIL: 'x' } } } });
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.equal(project.calls().length, 4, 'one build and three fix rounds');
    assert.match(reportOf(project), /node check\.mjs/);
    assert.equal(git(project.root, 'log', '--format=%s', 'main..HEAD'), '');
  });

  it('a file changed that the handoff does not list stops the run before anything is staged', async () => {
    const project = makeProject({ scenario: { '1:builder:1': { writes: { '1.txt': 'built 1', 'sneaky.txt': 'x' }, hideFromHandoff: ['sneaky.txt'] } } });
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.match(reportOf(project), /sneaky\.txt/);
    assert.equal(git(project.root, 'diff', '--cached', '--name-only'), '');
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

describe('what keeps a run from starting', () => {
  it('stops before any worker when the tree has changes outside PLAN.md', async () => {
    const project = makeProject();
    writeFileSync(join(project.root, 'stray.txt'), 'x');
    const result = await project.run();
    assert.equal(result.status, 'not-ready');
    assert.match(result.problems.join('\n'), /uncommitted changes/);
    assert.equal(project.calls().length, 0);
  });

  it('works in local mode only for now', async () => {
    const project = makeProject();
    const result = await project.run({ env: { ...ENV, FACTORY_MODE: 'pr' } });
    assert.equal(result.status, 'not-ready');
    assert.match(result.problems.join('\n'), /local mode/i);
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

  it('needs a reviewer worker when review.mode asks for a review (the reviewer arrives in the next part)', async () => {
    const project = makeProject();
    const result = await project.run({ env: { ...ENV, REVIEW_MODE: 'advisory' } });
    assert.equal(result.status, 'not-ready');
    assert.match(result.problems.join('\n'), /reviewer/i);
    assert.equal(project.calls().length, 0);
  });

  it('needs the builder instructions the kit installs', async () => {
    const project = makeProject({ agents: false });
    const result = await project.run();
    assert.equal(result.status, 'not-ready');
    assert.match(result.problems.join('\n'), /factory-builder/);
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

  it('never pushes, never skips a hook, and never forces anything', () => {
    const source = readFileSync(DRIVER, 'utf8');
    assert.doesNotMatch(source, /['"]push['"]/);
    assert.doesNotMatch(source, /--no-verify|--force|-f['"]/);
  });

  it('is started correctly through a directory link', () => {
    assert.doesNotMatch(readFileSync(DRIVER, 'utf8'), /import\.meta\.url\s*===\s*pathToFileURL/);
  });
});

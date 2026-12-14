// Shared fixtures of the factory driver tests (templates/scripts/factory-run*.test.mjs): a temporary git project,
// a fake worker and the clean-up after each test.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runFactory } from '../templates/scripts/factory-run.mjs';

export const HERE = fileURLToPath(new URL('../templates/scripts', import.meta.url));
export const DRIVER = join(HERE, 'factory-run.mjs');
export const BUILDER_TEMPLATE = readFileSync(join(HERE, '..', 'agents', 'factory-builder.md'), 'utf8');
export const REVIEWER_TEMPLATE = readFileSync(join(HERE, '..', 'agents', 'reviewer.md'), 'utf8');
export const GATE_SCRIPT = readFileSync(join(HERE, 'check-review-gate.mjs'), 'utf8');
export const ENV = { FACTORY_MODE: 'local', REVIEW_MODE: 'off', FACTORY_PR_LAYOUT: 'stack', FACTORY_UNTRUSTED_TEXT: 'stop' };

/** The fake worker. Runs in the project folder; `scenario` (a JSON file outside the project) says what to do per call. */
export const WORKER = `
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
  const child = spawn('"' + process.execPath + '" "' + script + '"', { shell: true, stdio: 'inherit' });
  if (step.leaveRunning) child.unref(); // the worker ends; its child keeps the output open
}
// A server left behind: a middle process starts it and ends, so no process tree leads from the worker to it any more.
if (step.orphanServer) {
  const server = "require('node:net').createServer().listen(" + step.orphanServer + ", '127.0.0.1', () => require('node:fs').writeFileSync(" + JSON.stringify(path.join(dir, 'server.pid')) + ", String(process.pid))); setTimeout(() => process.exit(), 60000);";
  const middle = "require('node:child_process').spawn(process.execPath, ['-e', " + JSON.stringify(server) + "], { detached: true, stdio: 'ignore' }).unref();";
  execFileSync(process.execPath, ['-e', middle]);
}
for (const text of step.early ?? []) console.log(text);
// Files written before the wait: a worker that was making progress when it ran out of time.
for (const [file, text] of Object.entries(step.writesFirst ?? {})) fs.writeFileSync(file, text);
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
if (step.sleepAfter) await new Promise((resolve) => setTimeout(resolve, step.sleepAfter));
if (step.say !== undefined || role === 'reviewer') console.log(step.say ?? 'Plan used: yes\\n\\nBlocking: 0');
`;

export const CHECK = `import fs from 'node:fs';
if (fs.existsSync('FAIL')) { console.log('check failed: FAIL file present (' + fs.readFileSync('FAIL', 'utf8') + ')'); process.exit(1); }
console.log('check ok');
`;

export const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

export const git = (root, ...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();

/** A git project with a two-bucket plan, a project check, the builder template and a worker config. */
export function makeProject({ names = ['Alpha', 'Beta'], scenario = {}, worker = {}, withWorker = true, agents = true, review = null, gateScript = true, limits = { maxAttempts: 1 }, extraWorkers = {}, settings = {} } = {}) {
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
    // The design pairs go in batches of 6 here, not the 3 of a local reviewer, so one scripted reviewer call covers a bucket.
    writeFileSync(join(root, '.claude', 'orchestrator.json'), JSON.stringify({ workers, limits: { reviewPairsPerCall: 6, ...limits }, supervisor: false, ...settings }, null, 2));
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

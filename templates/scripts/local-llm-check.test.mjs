import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkLocalLlm, localWorkerSettings } from './local-llm-check.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'local-llm-check.mjs');
const KEY = 'SECRET-KEY-123';
/** Runs the script as a separate process without blocking this one (the stand-in server lives in this process). */
const runScript = (args) => new Promise((resolve) => execFile(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' }, (error, stdout, stderr) => resolve({ status: error ? error.code : 0, stdout, stderr })));
const cleanups = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()();
});

/** A model server stand-in: answers GET /v1/models with `models` (or never answers when `hang` is set). */
async function startServer({ models = [], hang = false, status = 200 } = {}) {
  const seen = [];
  const server = createServer((request, response) => {
    seen.push({ url: request.url, authorization: request.headers.authorization });
    if (hang) return;
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ data: models }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return { baseURL: `http://127.0.0.1:${server.address().port}/v1`, seen, stop: () => new Promise((resolve) => server.close(resolve)) };
}

/** A project whose builder and reviewer are local workers on `baseURL` (config in a provider file and in the env text). */
function makeProject({ baseURL, workers } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'local-llm-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const providerFile = join(root, 'provider.json');
  writeFileSync(providerFile, JSON.stringify({ provider: { local: { options: { baseURL, apiKey: KEY }, models: { 'm/x': { limit: { context: 204800 } } } } } }));
  const env = { OPENCODE_CONFIG: providerFile, OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: 'local/m/x' }) };
  const local = { tool: 'opencode', side: 'local', env, command: [process.execPath, 'run', '-m', 'local/m/x', 'prompt'] };
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(join(root, '.claude', 'orchestrator.json'), JSON.stringify({ workers: workers ?? { builder: local, reviewer: local } }));
  return root;
}

describe('local-llm-check', () => {
  it('passes when the server lists the model as loaded, and sends the key only as a header', async () => {
    const server = await startServer({ models: [{ id: 'm/x', loaded: true, status: 'loaded', context_length: 204800 }] });
    const result = await checkLocalLlm({ root: makeProject({ baseURL: server.baseURL }), timeoutSeconds: 5 });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.servers[0].workers, ['builder', 'reviewer']);
    assert.equal(server.seen.length, 1, 'one request serves both workers');
    assert.equal(server.seen[0].url, '/v1/models');
    assert.equal(server.seen[0].authorization, `Bearer ${KEY}`);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(KEY));
  });

  it('fails when the model is listed but not loaded', async () => {
    const server = await startServer({ models: [{ id: 'm/x', loaded: false, status: 'unloaded' }] });
    const result = await checkLocalLlm({ root: makeProject({ baseURL: server.baseURL }), timeoutSeconds: 5 });
    assert.equal(result.ok, false);
    assert.match(result.problems.join('\n'), /not loaded/);
  });

  it('fails when the server does not list the model, naming what it does list', async () => {
    const server = await startServer({ models: [{ id: 'other/model' }] });
    const result = await checkLocalLlm({ root: makeProject({ baseURL: server.baseURL }), timeoutSeconds: 5 });
    assert.equal(result.ok, false);
    assert.match(result.problems.join('\n'), /does not list the model m\/x.*other\/model/);
  });

  it('fails when nothing listens on the port', async () => {
    const server = await startServer();
    await server.stop();
    const result = await checkLocalLlm({ root: makeProject({ baseURL: server.baseURL }), timeoutSeconds: 5 });
    assert.equal(result.ok, false);
    assert.match(result.problems.join('\n'), /could not connect/);
  });

  it('fails when the server accepts the connection but never answers, after trying twice', async () => {
    const server = await startServer({ hang: true });
    const result = await checkLocalLlm({ root: makeProject({ baseURL: server.baseURL }), timeoutSeconds: 0.3 });
    assert.equal(result.ok, false);
    assert.match(result.problems.join('\n'), /did not answer within 0\.3 s \(tried twice\)/);
    assert.equal(server.seen.length, 2);
  });

  it('fails on an HTTP error status', async () => {
    const server = await startServer({ status: 401 });
    const result = await checkLocalLlm({ root: makeProject({ baseURL: server.baseURL }), timeoutSeconds: 5 });
    assert.equal(result.ok, false);
    assert.match(result.problems.join('\n'), /HTTP 401/);
  });

  it('notes a context below the minimum without failing', async () => {
    const server = await startServer({ models: [{ id: 'm/x', loaded: true, context_length: 32768 }] });
    const result = await checkLocalLlm({ root: makeProject({ baseURL: server.baseURL }), timeoutSeconds: 5 });
    assert.equal(result.ok, true);
    assert.match(result.notes.join('\n'), /context of 32768 tokens, below 131072/);
  });

  it('has nothing to check when no worker is local', async () => {
    const root = makeProject({ baseURL: 'http://127.0.0.1:1/v1', workers: { builder: { tool: 'claude', side: 'paid', command: ['claude'] } } });
    const result = await checkLocalLlm({ root });
    assert.equal(result.ok, true);
    assert.match(result.notes.join('\n'), /No worker is local/);
  });

  it('reports a worker whose config file is missing, and a missing program', async () => {
    const root = makeProject({ baseURL: 'http://127.0.0.1:1/v1', workers: { builder: { tool: 'opencode', env: { OPENCODE_CONFIG: join(tmpdir(), 'no-such-file.json') }, command: ['x'] } } });
    const result = await checkLocalLlm({ root, timeoutSeconds: 1 });
    assert.equal(result.ok, false);
    assert.match(result.problems.join('\n'), /Worker builder: its OPENCODE_CONFIG file/);
    assert.deepEqual(localWorkerSettings({ tool: 'opencode', env: {}, command: ['x'] }).problem?.slice(0, 8), 'no model');
    const missing = makeProject({ baseURL: 'http://127.0.0.1:1/v1' });
    writeFileSync(join(missing, '.claude', 'orchestrator.json'), JSON.stringify({ workers: { builder: { tool: 'opencode', side: 'local', env: JSON.parse(JSON.stringify({ OPENCODE_CONFIG: join(missing, 'provider.json'), OPENCODE_CONFIG_CONTENT: '{"model":"local/m/x"}' })), command: [join(missing, 'no-such-program.exe')] } } }));
    const server = await startServer({ models: [{ id: 'm/x', loaded: true }] });
    writeFileSync(join(missing, 'provider.json'), JSON.stringify({ provider: { local: { options: { baseURL: server.baseURL } } } }));
    const found = await checkLocalLlm({ root: missing, timeoutSeconds: 5 });
    assert.equal(found.ok, false);
    assert.match(found.problems.join('\n'), /the program .*no-such-program\.exe does not exist/);
  });

  it('the command line: exit 0 with an ok line, exit 1 with a problem line, and the key is never printed', async () => {
    const good = await startServer({ models: [{ id: 'm/x', loaded: true, context_length: 204800 }] });
    const ok = await runScript(['--root', makeProject({ baseURL: good.baseURL }), '--timeout', '5']);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /ok: m\/x answers at .* \(workers builder, reviewer, context 204800\)/);
    assert.match(ok.stdout, /The local model server is ready\./);

    const down = await startServer();
    await down.stop();
    const bad = await runScript(['--root', makeProject({ baseURL: down.baseURL }), '--timeout', '5']);
    assert.equal(bad.status, 1);
    assert.match(bad.stdout, /problem: Workers builder, reviewer: the model server at .* could not connect/);
    for (const output of [ok.stdout, ok.stderr, bad.stdout, bad.stderr]) assert.doesNotMatch(output, new RegExp(KEY));
  });
});

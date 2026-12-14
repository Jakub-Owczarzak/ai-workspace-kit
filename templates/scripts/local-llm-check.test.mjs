import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
async function startServer({ models = [], hang = false, status = 200, props = null } = {}) {
  const seen = [];
  const server = createServer((request, response) => {
    seen.push({ url: request.url, authorization: request.headers.authorization });
    if (hang) return;
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(props && request.url === '/props' ? props : { data: models }));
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
    assert.deepEqual(server.seen.map((item) => item.url), ['/v1/models', '/props'], 'one model list and one /props serve both workers');
    assert.equal(server.seen[0].url, '/v1/models');
    assert.equal(server.seen[0].authorization, `Bearer ${KEY}`);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(KEY));
  });

  it('reads the context from the server\'s /props when the model list does not say, and names one below the minimum', async () => {
    const server = await startServer({ models: [{ id: 'm/x', loaded: true }], props: { default_generation_settings: { n_ctx: 65536 } } });
    const result = await checkLocalLlm({ root: makeProject({ baseURL: server.baseURL }), timeoutSeconds: 5, freeMemory: () => null });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.servers[0].context, 65536);
    assert.match(result.notes.join('\n'), /context of 65536 tokens, below 131072/);
    assert.ok(server.seen.some((item) => item.url === '/props'));
  });

  it('advises --parallel 1 when the server runs several slots, and says nothing for one slot', async () => {
    const many = await startServer({ models: [{ id: 'm/x', loaded: true, context_length: 204800 }], props: { total_slots: 2 } });
    const warned = await checkLocalLlm({ root: makeProject({ baseURL: many.baseURL }), timeoutSeconds: 5, freeMemory: () => null });
    assert.equal(warned.ok, true, JSON.stringify(warned));
    assert.match(warned.notes.join('\n'), /runs 2 slots.*--parallel 1/);
    const one = await startServer({ models: [{ id: 'm/x', loaded: true, context_length: 204800 }], props: { total_slots: 1 } });
    const quiet = await checkLocalLlm({ root: makeProject({ baseURL: one.baseURL }), timeoutSeconds: 5, freeMemory: () => null });
    assert.doesNotMatch(quiet.notes.join('\n'), /--parallel 1/);
  });

  it('names little free GPU memory for a server on this machine, and says nothing when it is enough or cannot be read', async () => {
    const server = await startServer({ models: [{ id: 'm/x', loaded: true, context_length: 204800 }] });
    const root = makeProject({ baseURL: server.baseURL });
    const low = await checkLocalLlm({ root, timeoutSeconds: 5, freeMemory: () => [900, 4000] });
    assert.match(low.notes.join('\n'), /The GPU has 900 MiB free/);
    assert.equal(low.ok, true, 'a note, not a problem: the run may still go on');
    for (const free of [() => [4000], () => null, () => []]) {
      assert.doesNotMatch((await checkLocalLlm({ root, timeoutSeconds: 5, freeMemory: free })).notes.join('\n'), /GPU/);
    }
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

  it('fails when no worker is local: a local run must not turn into a paid one', async () => {
    const paid = { tool: 'claude', side: 'paid', command: ['claude'] };
    const root = makeProject({ baseURL: 'http://127.0.0.1:1/v1', workers: { builder: paid, reviewer: paid } });
    const result = await checkLocalLlm({ root });
    assert.equal(result.ok, false);
    assert.match(result.problems.join('\n'), /no worker in \.claude\/orchestrator\.json is local: builder \(claude\), reviewer \(claude\)/);
    const script = await runScript(['--root', root]);
    assert.equal(script.status, 1);
    assert.doesNotMatch(script.stdout, /server is ready/);
  });

  it('fails on one paid worker beside local ones, until "allowPaidWorkers" names it', async () => {
    const server = await startServer({ models: [{ id: 'm/x', loaded: true }] });
    const root = makeProject({ baseURL: server.baseURL });
    const file = join(root, '.claude', 'orchestrator.json');
    const config = JSON.parse(readFileSync(file, 'utf8'));
    config.workers.reviewer = { tool: 'claude', side: 'paid', command: ['claude'] };
    writeFileSync(file, JSON.stringify(config));
    const refused = await checkLocalLlm({ root, timeoutSeconds: 5 });
    assert.equal(refused.ok, false);
    assert.match(refused.problems.join('\n'), /the reviewer worker \(claude\) is paid/);
    writeFileSync(file, JSON.stringify({ ...config, allowPaidWorkers: ['reviewer'] }));
    const allowed = await checkLocalLlm({ root, timeoutSeconds: 5 });
    assert.equal(allowed.ok, true, JSON.stringify(allowed));
    assert.match(allowed.notes.join('\n'), /reviewer \(claude\) worker is paid/);
    // What the local driver skill runs: the paid reviewer gives way to the local model, and the file stays as written.
    const written = JSON.stringify({ ...config, allowPaidWorkers: ['reviewer'] });
    const local = await checkLocalLlm({ root, timeoutSeconds: 5, allLocal: true });
    assert.equal(local.ok, true, JSON.stringify(local));
    assert.match(local.notes.join('\n'), /all local: reviewer uses the local model/);
    assert.doesNotMatch(local.notes.join('\n'), /is paid/);
    assert.ok(local.servers[0].workers.includes('reviewer'));
    assert.equal(readFileSync(file, 'utf8'), written);
  });

  it('reads the OpenCode settings of the shell for a worker that has none of its own', async () => {
    const server = await startServer({ models: [{ id: 'm/x', loaded: true }] });
    const bare = { tool: 'opencode', side: 'local', command: [process.execPath, 'run', '-m', 'local/m/x', 'prompt'] };
    const root = makeProject({ baseURL: server.baseURL, workers: { builder: bare } });
    const env = { OPENCODE_CONFIG: join(root, 'provider.json') };
    assert.equal((await checkLocalLlm({ root, timeoutSeconds: 5, env })).ok, true);
    assert.match((await checkLocalLlm({ root, timeoutSeconds: 5, env: {} })).problems.join('\n'), /no provider "local"/);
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

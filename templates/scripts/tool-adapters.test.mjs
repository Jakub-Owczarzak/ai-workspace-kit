import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FEATURES, adapterFor, featureNotices, missingFeatures, openCodeStart, parseOpenCodeEvents, toolKind } from './tool-adapters.mjs';

const worker = (tool, command = [tool], extra = {}) => ({ tool, command, side: 'local', env: {}, ...extra });

test('a worker is read by its tool name or by the program it starts', () => {
  assert.equal(toolKind(worker('claude')), 'claude');
  assert.equal(toolKind(worker('paid', ['C:\\tools\\claude.exe', '-p'])), 'claude');
  assert.equal(toolKind(worker('opencode', ['C:\\npm\\opencode.exe', 'run'])), 'opencode');
  assert.equal(toolKind(worker('local', ['/usr/bin/opencode2', 'run'])), 'opencode');
  assert.equal(toolKind(worker('codex', ['codex', 'exec'])), 'other');
});

test('a Claude worker lacks nothing, so a Claude run prints no notice', () => {
  assert.deepEqual(featureNotices({ builder: worker('claude'), reviewer: worker('claude'), supervisor: worker('claude') }), []);
});

test('what a tool cannot do is said for the role that would use it', () => {
  const builder = missingFeatures(worker('opencode'), 'builder');
  assert.ok(builder.includes('cleanStart') && builder.includes('autonomy') && builder.includes('cost'));
  assert.ok(!builder.includes('readOnlyReview') && !builder.includes('usage'));
  const reviewer = missingFeatures(worker('opencode'), 'reviewer');
  assert.ok(reviewer.includes('readOnlyReview') && !reviewer.includes('autonomy'));
  const [line] = featureNotices({ reviewer: worker('opencode') });
  assert.match(line, /^Not available for the reviewer worker \(opencode\): /);
  assert.ok(line.includes(FEATURES.readOnlyReview));
});

test('a tool without an adapter is told it measures no usage and gets no design server', () => {
  const missing = missingFeatures(worker('codex'), 'sources');
  assert.ok(missing.includes('usage') && missing.includes('sourcesMcp'));
});

test('an OpenCode worker gets a design server in its inline config and keeps what it had', () => {
  const given = worker('opencode', ['opencode'], { env: { OPENCODE_CONFIG_CONTENT: '{"model":"a/b","mcp":{"servers":{"old":{}}}}' } });
  const content = JSON.parse(adapterFor(given).withMcp(given, 'figma', 'https://mcp.figma.com/mcp').env.OPENCODE_CONFIG_CONTENT);
  assert.equal(content.model, 'a/b');
  assert.deepEqual(Object.keys(content.mcp.servers), ['old', 'figma']);
});

test('a Claude worker gets a design server in its clean start, and none when the clean start is off', () => {
  const given = worker('claude');
  assert.equal(adapterFor(given).withMcp(given, 'figma', 'u').cleanStart.mcp.figma.url, 'u');
  const own = worker('claude', ['claude'], { cleanStart: false });
  assert.equal(adapterFor(own).withMcp(own, 'figma', 'u'), own);
});

test('an OpenCode worker is refused questions, and a reviewer also the edit tools and subagents, after its own rules', () => {
  const given = worker('opencode', ['opencode'], { env: { OPENCODE_CONFIG_CONTENT: '{"model":"a/b","permissions":[{"action":"edit","resource":"*","effect":"allow"}]}' } });
  const rulesOf = (result) => JSON.parse(result.override.OPENCODE_CONFIG_CONTENT).permissions.map((rule) => `${rule.action}:${rule.effect}`);
  const root = mkdtempSync(join(tmpdir(), 'adapters-'));
  const local = { ...given, side: 'local' };
  // A local writer gets no subagents (they share one model server's memory pool) unless its worker allows them; a paid one keeps them.
  assert.deepEqual(rulesOf(openCodeStart(local, false, { root, env: {} })), ['edit:allow', 'question:deny', 'subagent:deny']);
  assert.deepEqual(rulesOf(openCodeStart({ ...local, subagents: true }, false, { root, env: {} })), ['edit:allow', 'question:deny']);
  assert.deepEqual(rulesOf(openCodeStart({ ...given, side: 'paid' }, false, { root, env: {} })), ['edit:allow', 'question:deny']);
  assert.deepEqual(rulesOf(openCodeStart(given, true, { root, env: {} })), ['edit:allow', 'question:deny', 'edit:deny', 'subagent:deny']);
  assert.deepEqual(rulesOf(openCodeStart({ ...local, cleanStart: false }, false, { root, env: {} })), ['edit:allow', 'question:deny', 'subagent:deny']);
  rmSync(root, { recursive: true, force: true });
});

test('the inline config of the shell that started the run is kept', () => {
  const root = mkdtempSync(join(tmpdir(), 'adapters-'));
  const result = openCodeStart(worker('opencode'), false, { root, env: { OPENCODE_CONFIG_CONTENT: '{"model":"x/y"}' } });
  assert.equal(JSON.parse(result.override.OPENCODE_CONFIG_CONTENT).model, 'x/y');
  rmSync(root, { recursive: true, force: true });
});

test('your own skills are skipped unless that would hide the project\'s only copy', () => {
  const root = mkdtempSync(join(tmpdir(), 'adapters-'));
  assert.equal(openCodeStart(worker('opencode'), false, { root, env: {} }).env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS, '1');
  mkdirSync(join(root, '.claude', 'skills'), { recursive: true });
  const only = openCodeStart(worker('opencode'), false, { root, env: {} });
  assert.deepEqual(only.env, {});
  assert.match(only.notes.join(' '), /still loaded/);
  mkdirSync(join(root, '.agents', 'skills'), { recursive: true });
  assert.equal(openCodeStart(worker('opencode'), false, { root, env: {} }).env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS, '1');
  assert.deepEqual(openCodeStart(worker('opencode', ['opencode'], { cleanStart: false }), false, { root, env: {} }).env, {});
  rmSync(root, { recursive: true, force: true });
});

test('OpenCode tokens and the last reply are read from its events', () => {
  const lines = [
    { type: 'text', part: { messageID: 'm1', text: 'early' } },
    { type: 'step_finish', part: { tokens: { input: 10, output: 2, reasoning: 3, cache: { read: 5, write: 0 } }, cost: 0 } },
    { type: 'text', part: { messageID: 'm2', text: 'done' } },
  ].map((event) => JSON.stringify(event)).join('\n');
  assert.deepEqual(parseOpenCodeEvents(`a warning\n${lines}`), { text: 'done', usage: { turns: 1, input: 10, cacheWrite: 0, cacheRead: 5, output: 5, cost: 0 } });
  assert.equal(parseOpenCodeEvents('plain text'), null);
});

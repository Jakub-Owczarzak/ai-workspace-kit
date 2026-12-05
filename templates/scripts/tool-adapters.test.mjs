import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FEATURES, adapterFor, featureNotices, missingFeatures, parseOpenCodeEvents, toolKind } from './tool-adapters.mjs';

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

test('OpenCode tokens and the last reply are read from its events', () => {
  const lines = [
    { type: 'text', part: { messageID: 'm1', text: 'early' } },
    { type: 'step_finish', part: { tokens: { input: 10, output: 2, reasoning: 3, cache: { read: 5, write: 0 } }, cost: 0 } },
    { type: 'text', part: { messageID: 'm2', text: 'done' } },
  ].map((event) => JSON.stringify(event)).join('\n');
  assert.deepEqual(parseOpenCodeEvents(`a warning\n${lines}`), { text: 'done', usage: { turns: 1, input: 10, cacheWrite: 0, cacheRead: 5, output: 5, cost: 0 } });
  assert.equal(parseOpenCodeEvents('plain text'), null);
});

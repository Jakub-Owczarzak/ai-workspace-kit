import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_PROMPT, parseArgs, runManager, runUntilDone, sessionBucketsFromConfig, sessionLimitText } from './factory-manager.mjs';

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});
const tempRoot = () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-sessions-'));
  roots.push(root);
  mkdirSync(join(root, '.claude', 'factory'), { recursive: true });
  return root;
};

// A fake session runner and a fake status: `open` lists how many of the 5 buckets are verified before the first session, after
// the first, and so on. Nothing is paid or spawned.
const loop = ({ open, config, stopReportAfter = [], exits = [] }) => {
  const root = tempRoot();
  if (config !== undefined) writeFileSync(join(root, '.claude', 'orchestrator.json'), JSON.stringify(config));
  const sessions = [];
  const said = [];
  let index = 0;
  const deps = {
    run: async (options) => {
      sessions.push(options);
      const exit = exits[index] ?? 0;
      index += 1;
      return { exit, status: 'finished', text: '' };
    },
    status: () => ({ buckets: Array.from({ length: 5 }, (_, at) => ({ id: at + 1, verified: at < open[Math.min(index, open.length - 1)] })) }),
    hasStopReport: () => stopReportAfter.includes(index),
    sleep: async () => {},
    out: (text) => said.push(text),
  };
  return { root, sessions, said, deps };
};
const options = (root, more = {}) => ({ ...parseArgs(['--root', root]).options, ...more });

describe('--session-buckets', () => {
  it('is read from the command line and refuses a bad number', () => {
    assert.equal(parseArgs(['--session-buckets', '3']).options.sessionBuckets, 3);
    assert.equal(parseArgs([]).options.sessionBuckets, null);
    for (const bad of ['0', '1.5', 'x']) assert.match(parseArgs(['--session-buckets', bad]).problems[0], /--session-buckets needs a whole number/);
  });
  it('reads managerSessionBuckets from orchestrator.json and ignores a bad value or a missing file', () => {
    const root = tempRoot();
    assert.equal(sessionBucketsFromConfig(root), null);
    writeFileSync(join(root, '.claude', 'orchestrator.json'), JSON.stringify({ managerSessionBuckets: 2 }));
    assert.equal(sessionBucketsFromConfig(root), 2);
    writeFileSync(join(root, '.claude', 'orchestrator.json'), JSON.stringify({ managerSessionBuckets: 'many' }));
    assert.equal(sessionBucketsFromConfig(root), null);
    writeFileSync(join(root, '.claude', 'orchestrator.json'), '{ not json');
    assert.equal(sessionBucketsFromConfig(root), null);
  });
  it('puts the limit in the start text only when it is set', async () => {
    assert.match(sessionLimitText(2), /Finish at most 2 buckets in this session.*stop cleanly/);
    assert.match(sessionLimitText(1), /at most 1 bucket in/);
    const root = tempRoot();
    const prompts = [];
    const spawnFn = (_command, args) => {
      prompts.push(args[args.indexOf('-p') + 1]);
      const handlers = {};
      return { stdout: { on: () => {} }, stderr: { on: () => {} }, on: (name, handler) => { handlers[name] = handler; if (name === 'close') setImmediate(() => handler(0)); } };
    };
    await runManager({ root, budget: 5, model: 'sonnet', prompt: DEFAULT_PROMPT, claude: 'claude', totalBudget: 0, sessionBuckets: 2 }, { spawnFn, out: () => {} });
    await runManager({ root, budget: 5, model: 'sonnet', prompt: DEFAULT_PROMPT, claude: 'claude', totalBudget: 0 }, { spawnFn, out: () => {} });
    assert.match(prompts[0], /Finish at most 2 buckets in this session/);
    assert.doesNotMatch(prompts[1], /Finish at most/);
  });
});

describe('runUntilDone with a bucket limit per session', () => {
  it('starts a new session while buckets remain and stops when all are verified', async () => {
    // before session 1: 5 open; after 1: 3 open; after 2: 1 open; after 3: 0 open.
    const { root, sessions, deps } = loop({ open: [0, 2, 4, 5] });
    const result = await runUntilDone(options(root, { sessionBuckets: 2 }), deps);
    assert.equal(sessions.length, 3);
    assert.equal(result.exit, 0);
    assert.ok(sessions.every((session) => session.sessionBuckets === 2));
  });
  it('uses the number of orchestrator.json when the command line has none', async () => {
    const { root, sessions, deps } = loop({ open: [0, 5], config: { managerSessionBuckets: 4 } });
    await runUntilDone(options(root), deps);
    assert.equal(sessions[0].sessionBuckets, 4);
  });
  it('runs one session as before when no limit is set', async () => {
    const { root, sessions, deps } = loop({ open: [0] });
    const result = await runUntilDone(options(root), deps);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].sessionBuckets, null);
    assert.equal(result.stalled, undefined);
  });
  it('counts a session that finished no bucket as a stop, not a loop', async () => {
    const { root, sessions, said, deps } = loop({ open: [0, 0, 0, 0] });
    const result = await runUntilDone(options(root, { sessionBuckets: 2 }), deps);
    assert.equal(sessions.length, 1);
    assert.equal(result.stalled, true);
    assert.match(said.join('\n'), /finished no bucket/);
  });
  it('stops when the manager left a stop report, even after progress', async () => {
    const { root, sessions, said, deps } = loop({ open: [0, 2, 4], stopReportAfter: [1] });
    await runUntilDone(options(root, { sessionBuckets: 2 }), deps);
    assert.equal(sessions.length, 1);
    assert.match(said.join('\n'), /stopped with a report/);
  });
  it('does not start another session after an error or a budget stop', async () => {
    for (const exit of [1, 3]) {
      const { root, sessions, deps } = loop({ open: [0, 2], exits: [exit] });
      const result = await runUntilDone(options(root, { sessionBuckets: 2 }), deps);
      assert.equal(sessions.length, 1);
      assert.equal(result.exit, exit);
    }
  });
  it('does not start another session when the state cannot be read', async () => {
    const { root, sessions, deps } = loop({ open: [0, 2] });
    deps.status = () => { throw new Error('no plan'); };
    await runUntilDone(options(root, { sessionBuckets: 2 }), deps);
    assert.equal(sessions.length, 1);
  });
});

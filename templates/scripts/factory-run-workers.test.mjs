// Run: node --test factory-run-workers.test.mjs
// The factory driver: worker setup, what keeps a run from starting, the review and usage.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  cleanStartFor, findProgram, firstTurnTokens, loadOrchestratorConfig, markBucketDone, parseReview, parseWorkerOutput,
  renderUsage,
} from './factory-run.mjs';
import { DRIVER, ENV, roots, git, makeProject } from '../../test-support/factory-run-fixtures.mjs';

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
      assert.equal(valueOf(cleanStartFor(claude(), role, paths).command, '--tools'), 'Bash,Read,Write,Edit,MultiEdit,Glob,Grep,WebFetch,WebSearch');
    }
    // Only the roles that write code read the web.
    for (const role of ['reviewer', 'writer', 'sources', 'diagnoser', 'supervisor']) {
      assert.doesNotMatch(valueOf(cleanStartFor(claude(), role, paths).command, '--tools'), /Web/, role);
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
    const other = { tool: 'codex', side: 'local', timeoutSeconds: 60, env: {}, command: ['codex', 'exec', 'task'] };
    const same = cleanStartFor(other, 'builder', paths);
    assert.deepEqual(same.command, other.command);
    assert.equal(same.applied, false);
    assert.deepEqual(same.notes, []);
    const asked = cleanStartFor({ ...other, cleanStart: true }, 'builder', paths);
    assert.deepEqual(asked.command, other.command);
    assert.equal(asked.applied, false);
    assert.match(asked.notes.join(' '), /no clean start adapter.*codex/);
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
          assert.equal(valueOf(extra, '--tools'), ['builder', 'fixer', 'escalation'].includes(call.role) ? 'Bash,Read,Write,Edit,MultiEdit,Glob,Grep,WebFetch,WebSearch' : 'Bash,Read,Write,Edit,MultiEdit,Glob,Grep');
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

  it('treats a test an earlier bucket of the run added as that run\'s own', async () => {
    const project = makeProject({ names: ['Alpha', 'Beta'], review: {}, scenario: { '1:builder:1': { writes: { '1.txt': 'built 1', 'new.test.js': 'first' } }, '2:builder:1': { writes: { '2.txt': 'built 2', 'new.test.js': 'second' } } } });
    const result = await project.run({ env: REVIEW_ENV });
    assert.equal(result.status, 'done', JSON.stringify(result));
    const second = project.calls().filter((call) => call.role === 'reviewer').at(-1);
    assert.match(second.prompt, /An earlier bucket of this run added these tests and this bucket changed them: new\.test\.js\./);
    assert.doesNotMatch(second.prompt, /Existing test files this bucket changed/);
  });

  it('tells the reviewer a test on the "Changes tests:" line was meant to change', async () => {
    const project = makeProject({ names: ['Alpha'], review: {}, scenario: { '1:builder:1': { writes: { '1.txt': 'built 1', 'old.test.js': 'changed' } } } });
    writeFileSync(join(project.root, 'old.test.js'), 'original');
    const plan = join(project.root, 'PLAN.md');
    writeFileSync(plan, readFileSync(plan, 'utf8').replace(/^- Done when:.*$/m, '$&\n- Changes tests: old.test.js (it says something else now)'));
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '--amend', '--no-edit');
    const result = await project.run({ env: REVIEW_ENV });
    assert.equal(result.status, 'done', JSON.stringify(result));
    const reviewer = project.calls().find((call) => call.role === 'reviewer');
    assert.match(reviewer.prompt, /this bucket changes these tests: old\.test\.js \("Changes tests: old\.test\.js \(it says/);
    assert.doesNotMatch(reviewer.prompt, /Existing test files this bucket changed/);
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

import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_BUDGET, DEFAULT_PROMPT, MANAGER_TOOLS, managerArgs, moveStaleReport, parseArgs, runManager, runUntilDone, summarize } from './factory-manager.mjs';
import { MANAGER_DENY } from './autonomy.mjs';

const roots = [];
afterEach(() => {
  delete process.env.FAKE_SCENARIO;
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});
const tempRoot = () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-manager-'));
  roots.push(root);
  mkdirSync(join(root, '.claude', 'factory'), { recursive: true });
  return root;
};

const line = (value) => `${JSON.stringify(value)}\n`;
const RESULT = { type: 'result', subtype: 'success', is_error: false, num_turns: 42, duration_ms: 125000, total_cost_usd: 3.1415, terminal_reason: 'completed', result: 'All 9 buckets are committed and the stack is open.', permission_denials: [] };
const LIMIT = { type: 'result', subtype: 'success', is_error: true, api_error_status: 429, num_turns: 94, duration_ms: 1345161, total_cost_usd: 4.5036, terminal_reason: 'api_error', result: "You've hit your 5-hour limit · resets 3:10pm (Europe/Warsaw)", permission_denials: [{ tool_name: 'Bash' }] };

// A stand-in for `claude`: records its arguments and environment, then prints the stream of the scenario in FAKE_SCENARIO.
const FAKE = `
import { writeFileSync } from 'node:fs';
const scenario = process.env.FAKE_SCENARIO;
writeFileSync(process.env.FAKE_RECORD, JSON.stringify({ argv: process.argv.slice(2), env: { CLAUDE_CODE_DISABLE_CLAUDE_MDS: process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, CLAUDE_CODE_DISABLE_AUTO_MEMORY: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY }, cwd: process.cwd() }));
const lines = JSON.parse(process.env.FAKE_LINES ?? '[]');
for (const text of lines) console.log(typeof text === 'string' ? text : JSON.stringify(text));
process.exit(Number(process.env.FAKE_EXIT ?? 0));
`;
const setup = (lines, exit = 0) => {
  const root = tempRoot();
  const script = join(root, 'fake-claude.mjs');
  writeFileSync(script, FAKE);
  process.env.FAKE_RECORD = join(root, 'record.json');
  process.env.FAKE_LINES = JSON.stringify(lines);
  process.env.FAKE_EXIT = String(exit);
  const said = [];
  const run = (more = {}) => runManager({ root, budget: 12, model: 'sonnet', prompt: DEFAULT_PROMPT, claude: [process.execPath, script], ...more }, { out: (text) => said.push(text) });
  return { root, said, run, record: () => JSON.parse(readFileSync(process.env.FAKE_RECORD, 'utf8')) };
};

describe('parseArgs', () => {
  it('has a budget, a model and the continue-to-the-end prompt by default', () => {
    const { options, problems } = parseArgs([]);
    assert.deepEqual(problems, []);
    assert.equal(options.budget, DEFAULT_BUDGET);
    assert.equal(options.model, 'sonnet');
    assert.equal(options.prompt, DEFAULT_PROMPT);
    assert.match(DEFAULT_PROMPT, /^\/wk-run-factory /);
    assert.match(DEFAULT_PROMPT, /never start over, never ask what to do/);
  });
  it('makes unsaved design sources a stop, publishing screenshots part of the run, and the decisions part of the pull request', () => {
    assert.match(DEFAULT_PROMPT, /a design source that could not be saved/);
    assert.match(DEFAULT_PROMPT, /never build without the saved design values, and never treat that as a minor question/);
    assert.match(DEFAULT_PROMPT, /node scripts\/factory-run\.mjs --sources-only/);
    assert.match(DEFAULT_PROMPT, /node scripts\/e2e-shots\.mjs publish.*factory-screenshots.*part of the run, not another branch/s);
    assert.match(DEFAULT_PROMPT, /a bucket PR without its screenshots counts as failed/);
    assert.match(DEFAULT_PROMPT, /node scripts\/factory-guard\.mjs decisions --bucket <id>/);
    assert.match(DEFAULT_PROMPT, /question about structure[^.]*is never a Decision/);
  });
  it('reads the options and names a wrong one', () => {
    const { options } = parseArgs(['--budget', '7.5', '--model', 'opus', '--prompt', '/wk-run-factory go', '--root', tmpdir()]);
    assert.equal(options.budget, 7.5);
    assert.equal(options.model, 'opus');
    assert.equal(options.prompt, '/wk-run-factory go');
    assert.match(parseArgs(['--budget', 'free']).problems.join('\n'), /--budget needs a number/);
    assert.match(parseArgs(['--nonsense']).problems.join('\n'), /Unknown option --nonsense/);
  });
});

describe('managerArgs', () => {
  it('starts clean, has no connectors or MCP servers, loads only the manager tools, and runs without prompts with the deny list', () => {
    const args = managerArgs({ prompt: '/wk-run-factory', model: 'sonnet', budget: 9 }, { settings: 'S.json', mcp: 'M.json' });
    const at = (flag) => args[args.indexOf(flag) + 1];
    assert.equal(args[0], '-p');
    assert.equal(at('--max-budget-usd'), '9');
    assert.equal(at('--setting-sources'), 'project,local');
    assert.equal(at('--settings'), 'S.json');
    assert.ok(args.includes('--strict-mcp-config'));
    assert.equal(at('--mcp-config'), 'M.json');
    assert.equal(at('--tools'), MANAGER_TOOLS);
    assert.equal(at('--permission-mode'), 'bypassPermissions');
    assert.equal(at('--disallowedTools'), MANAGER_DENY.join(' '));
    assert.equal(args.includes('--disable-slash-commands'), false, 'the manager is a skill and needs slash commands');
    assert.equal(args.includes('--allowedTools'), false, 'no allowed list: it is the thing that stops a run');
  });
});

describe('summarize', () => {
  it('reads a finished session', () => {
    const summary = summarize(line({ type: 'system', subtype: 'init' }) + line(RESULT));
    assert.deepEqual({ status: summary.status, cost: summary.cost, turns: summary.turns, seconds: summary.seconds, denials: summary.denials }, { status: 'finished', cost: 3.1415, turns: 42, seconds: 125, denials: 0 });
  });
  it('knows the usage limit of the account by its status and by its words', () => {
    assert.equal(summarize(line(LIMIT)).status, 'usage-limit');
    assert.equal(summarize(line({ ...RESULT, api_error_status: undefined, is_error: true, result: 'You have reached the 5-hour limit' })).status, 'usage-limit');
    assert.equal(summarize(line(LIMIT)).denials, 1);
  });
  it('tells an error from a finish, and no result from both', () => {
    assert.equal(summarize(line({ ...RESULT, is_error: true, result: 'boom' })).status, 'error');
    assert.equal(summarize('not json\n').status, 'no-result');
    assert.equal(summarize('').status, 'no-result');
  });
});

describe('runUntilDone: waiting out a usage limit', () => {
  const LIMITED = { exit: 2, status: 'usage-limit', text: "You've hit your 5-hour limit · resets 8:10pm (Europe/Warsaw)" };
  const WEEKLY = { exit: 2, status: 'usage-limit', text: "You've hit your weekly limit · resets Nov 30, 6pm (Europe/Warsaw)" };
  const FINISHED = { exit: 0, status: 'finished', text: 'All nine buckets are built.' };
  const NOW = new Date('2026-11-28T18:39:48Z');
  const harness = (results, more = {}) => {
    const calls = { runs: 0, sleeps: [], said: [] };
    const options = { wait: true, maxWaits: 3, maxWaitHours: 6, ...more };
    const deps = {
      run: async () => results[Math.min(calls.runs++, results.length - 1)],
      now: () => NOW,
      sleep: async (ms) => { calls.sleeps.push(ms); },
      out: (text) => calls.said.push(text),
    };
    return { calls, options, deps };
  };

  it('waits until the reset time plus a minute and runs the manager again, which then finishes', async () => {
    const { calls, options, deps } = harness([LIMITED, FINISHED]);
    const result = await runUntilDone(options, deps);
    assert.equal(result.status, 'finished');
    assert.equal(calls.runs, 2);
    assert.deepEqual(calls.sleeps, [1_872_000], '19:10 UTC is 30 min 12 s after 18:39:48, plus the minute');
    assert.match(calls.said.join('\n'), /Waiting for the 5-hour limit to reset \(2026-11-28T19:10:00\.000Z, plus a minute\).*wait 1 of 3/);
  });

  it('does not wait for a weekly limit that is days away, and says when to start again', async () => {
    const { calls, options, deps } = harness([WEEKLY]);
    const result = await runUntilDone(options, deps);
    assert.equal(result.exit, 2);
    assert.equal(calls.runs, 1);
    assert.deepEqual(calls.sleeps, []);
    assert.match(calls.said.join('\n'), /The weekly limit resets at 2026-11-30T17:00:00\.000Z, more than --max-wait-hours \(6\) away: start this script again then/);
  });

  it('waits as long as --max-wait-hours allows', async () => {
    const { calls, options, deps } = harness([WEEKLY, FINISHED], { maxWaitHours: 72 });
    assert.equal((await runUntilDone(options, deps)).status, 'finished');
    assert.equal(calls.sleeps.length, 1);
  });

  it('stops waiting after --max-waits and returns the last result', async () => {
    const { calls, options, deps } = harness([LIMITED], { maxWaits: 2 });
    const result = await runUntilDone(options, deps);
    assert.equal(result.exit, 2);
    assert.equal(calls.runs, 3, 'one run and two waits');
    assert.equal(calls.sleeps.length, 2);
  });

  it('does not wait with --no-wait, for an error, or for a limit with no readable reset time', async () => {
    const off = harness([LIMITED], { wait: false });
    assert.equal((await runUntilDone(off.options, off.deps)).exit, 2);
    assert.equal(off.calls.runs, 1);
    const failed = harness([{ exit: 1, status: 'error', text: 'boom' }]);
    assert.equal((await runUntilDone(failed.options, failed.deps)).exit, 1);
    assert.equal(failed.calls.runs, 1);
    const unreadable = harness([{ exit: 2, status: 'usage-limit', text: 'usage_limit_reached' }]);
    assert.equal((await runUntilDone(unreadable.options, unreadable.deps)).exit, 2);
    assert.equal(unreadable.calls.runs, 1);
    assert.match(unreadable.calls.said.join('\n'), /no reset time I can read/);
  });

  it('does not wait for a run that has reached its budget (exit 3 is not a limit that resets)', async () => {
    const { calls, options, deps } = harness([{ exit: 3, status: 'budget', text: '' }]);
    assert.equal((await runUntilDone(options, deps)).exit, 3);
    assert.equal(calls.runs, 1);
    assert.deepEqual(calls.sleeps, []);
  });

  it('reads --total-budget and names a wrong one', () => {
    assert.equal(parseArgs([]).options.totalBudget, 0);
    assert.equal(parseArgs(['--total-budget', '25']).options.totalBudget, 25);
    assert.match(parseArgs(['--total-budget', 'free']).problems.join('\n'), /--total-budget needs a number of dollars above 0/);
  });

  it('reads --no-wait, --max-waits and --max-wait-hours, with waiting on by default', () => {
    const defaults = parseArgs([]).options;
    assert.deepEqual([defaults.wait, defaults.maxWaits, defaults.maxWaitHours], [true, 3, 6]);
    const set = parseArgs(['--no-wait', '--max-waits', '1', '--max-wait-hours', '12']).options;
    assert.deepEqual([set.wait, set.maxWaits, set.maxWaitHours], [false, 1, 12]);
    assert.match(parseArgs(['--max-waits', 'many']).problems.join('\n'), /--max-waits needs a whole number/);
    assert.match(parseArgs(['--max-wait-hours', '0']).problems.join('\n'), /--max-wait-hours needs a number of hours above 0/);
  });
});

describe('moveStaleReport', () => {
  const at = (path, seconds) => utimesSync(path, seconds, seconds);
  const setup = ({ reportAt, evidenceAt }) => {
    const root = tempRoot();
    const report = join(root, '.claude', 'factory', 'report.md');
    writeFileSync(report, '# Factory stopped\nReason: Sources: figma ...');
    at(report, reportAt);
    if (evidenceAt !== undefined) {
      mkdirSync(join(root, '.claude', 'factory', 'evidence'), { recursive: true });
      const file = join(root, '.claude', 'factory', 'evidence', '1.md');
      writeFileSync(file, 'Result: all passed.');
      at(file, evidenceAt);
    }
    return root;
  };
  it('moves a stop report aside when a bucket was verified after it', () => {
    const root = setup({ reportAt: 1000, evidenceAt: 2000 });
    assert.equal(moveStaleReport(root), true);
    assert.equal(existsSync(join(root, '.claude', 'factory', 'report.md')), false);
    assert.match(readFileSync(join(root, '.claude', 'factory', 'report.stale.md'), 'utf8'), /Factory stopped/);
  });
  it('keeps a stop report that is newer than the last evidence, or that has no evidence at all', () => {
    const newer = setup({ reportAt: 3000, evidenceAt: 2000 });
    assert.equal(moveStaleReport(newer), false);
    assert.equal(existsSync(join(newer, '.claude', 'factory', 'report.md')), true);
    const none = setup({ reportAt: 1000 });
    assert.equal(moveStaleReport(none), false);
    assert.equal(existsSync(join(none, '.claude', 'factory', 'report.md')), true);
  });
  it('does nothing without a report', () => {
    assert.equal(moveStaleReport(tempRoot()), false);
  });
});

describe('runManager', () => {
  it('runs the manager clean in the project, records its stream and its cost, and exits 0 when it finished', async () => {
    const t = setup([{ type: 'system', subtype: 'init' }, RESULT]);
    const result = await t.run();
    assert.equal(result.status, 'finished');
    assert.equal(result.exit, 0);
    const record = t.record();
    assert.equal(record.argv[record.argv.indexOf('--permission-mode') + 1], 'bypassPermissions');
    assert.equal(record.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, '1');
    assert.equal(record.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1');
    assert.equal(realpathSync(record.cwd), realpathSync(t.root), 'the session starts in the project');
    assert.match(readFileSync(join(t.root, '.claude', 'factory', 'manager', 'manager-1.jsonl'), 'utf8'), /All 9 buckets are committed/);
    assert.deepEqual(JSON.parse(readFileSync(join(t.root, '.claude', 'factory', 'manager', 'settings.json'), 'utf8')), { disableClaudeAiConnectors: true });
    assert.deepEqual(JSON.parse(readFileSync(join(t.root, '.claude', 'factory', 'manager', 'mcp.json'), 'utf8')), { mcpServers: {} });
    const usage = readFileSync(join(t.root, '.claude', 'factory', 'usage.jsonl'), 'utf8').trim().split('\n').map((text) => JSON.parse(text));
    assert.equal(usage.length, 1);
    assert.deepEqual({ bucket: usage[0].bucket, role: usage[0].role, tool: usage[0].tool, side: usage[0].side, cost: usage[0].usage.cost, status: usage[0].status }, { bucket: 'manager', role: 'manager', tool: 'claude', side: 'paid', cost: 3.1415, status: 'finished' });
    assert.match(t.said.join('\n'), /Manager session 1 finished: \$3\.14, 42 turns, 0 permission denials/);
  });
  it('says the state is on disk and exits 2 at the usage limit of the account', async () => {
    const t = setup([LIMIT]);
    const result = await t.run();
    assert.equal(result.status, 'usage-limit');
    assert.equal(result.exit, 2);
    assert.match(t.said.join('\n'), /usage limit of the account.*resets 3:10pm.*start this script again after the reset and it continues/s);
  });
  it('exits 1 and points at the stream when the session left no result', async () => {
    const t = setup(['no json at all'], 1);
    const result = await t.run();
    assert.equal(result.status, 'no-result');
    assert.equal(result.exit, 1);
    assert.match(t.said.join('\n'), /left no result.*manager-1\.jsonl/s);
  });
  const spend = (root, ...costs) => {
    mkdirSync(join(root, '.claude', 'factory'), { recursive: true });
    writeFileSync(join(root, '.claude', 'factory', 'usage.jsonl'), costs.map((cost, at) => JSON.stringify({ role: at === 0 ? 'sources' : 'manager', usage: { cost } })).join('\n') + '\n');
  };

  it('limits a session to what is left of the run budget (the sources step included), and says so', async () => {
    const t = setup([RESULT]);
    spend(t.root, 3, 1.5);
    const result = await t.run({ totalBudget: 6, budget: 12 });
    assert.equal(result.status, 'finished');
    const argv = t.record().argv;
    assert.equal(argv[argv.indexOf('--max-budget-usd') + 1], '1.5', 'the session budget is what is left, not the 12 that was asked for');
    assert.match(t.said.join('\n'), /Run budget: \$4\.50 spent of \$6\.00; this session may spend \$1\.50\./);
    assert.match(t.said.join('\n'), /Manager session 1: sonnet, budget \$1\.5,/);
  });

  it('keeps the session budget it was given when the run has money left, and when there is no run budget', async () => {
    const rich = setup([RESULT]);
    spend(rich.root, 1);
    await rich.run({ totalBudget: 100, budget: 12 });
    assert.equal(rich.record().argv[rich.record().argv.indexOf('--max-budget-usd') + 1], '12');
    const none = setup([RESULT]);
    spend(none.root, 50);
    await none.run({ budget: 12 });
    assert.equal(none.record().argv[none.record().argv.indexOf('--max-budget-usd') + 1], '12', 'no --total-budget: no run limit');
    assert.doesNotMatch(none.said.join('\n'), /Run budget/);
  });

  it('starts no session when under $0.50 of the run budget is left, and exits 3', async () => {
    const t = setup([RESULT]);
    spend(t.root, 4.75);
    const result = await t.run({ totalBudget: 5 });
    assert.equal(result.exit, 3);
    assert.equal(result.status, 'budget');
    assert.equal(existsSync(join(t.root, 'record.json')), false, 'claude was not started');
    assert.match(t.said.join('\n'), /Run budget reached: \$4\.75 spent of \$5\.00, less than the \$0\.50 a session needs\. Nothing was started: raise --total-budget to go on\./);
  });

  it('tells the manager the branch prefix of the run, when there is one, and names a prefix that cannot be a branch name', async () => {
    assert.equal(parseArgs(['--prefix', 'r4-arm1c']).options.prefix, 'r4-arm1c');
    assert.equal(parseArgs([]).options.prefix, '');
    assert.match(parseArgs(['--prefix', 'Bad Prefix']).problems.join('\n'), /--prefix needs lower-case letters, digits and dashes/);
    const t = setup([RESULT]);
    await t.run({ prefix: 'r4-arm1c' });
    const prompt = t.record().argv[t.record().argv.indexOf('-p') + 1];
    assert.match(prompt, /Name every bucket branch factory\/r4-arm1c-<bucket id>-<short name> \(for example factory\/r4-arm1c-1-e2e-harness\), stacked on the one before\./);
    assert.match(prompt, /^\/wk-run-factory /, 'the skill is still what starts');
  });
  it('gives no branch instruction without a prefix', async () => {
    const t = setup([RESULT]);
    await t.run();
    assert.doesNotMatch(t.record().argv[t.record().argv.indexOf('-p') + 1], /Name every bucket branch/);
  });
  it('moves the old stop report aside, numbers the sessions, and appends to the usage file', async () => {
    const t = setup([RESULT]);
    writeFileSync(join(t.root, '.claude', 'factory', 'report.md'), '# Factory stopped\nReason: old');
    await t.run();
    assert.equal(existsSync(join(t.root, '.claude', 'factory', 'report.md')), false, 'a finished run shows no old stop');
    assert.match(readFileSync(join(t.root, '.claude', 'factory', 'report.previous.md'), 'utf8'), /Reason: old/);
    await t.run();
    assert.ok(existsSync(join(t.root, '.claude', 'factory', 'manager', 'manager-2.jsonl')));
    assert.equal(readFileSync(join(t.root, '.claude', 'factory', 'usage.jsonl'), 'utf8').trim().split('\n').length, 2);
  });
});

#!/usr/bin/env node
// Starts the AI manager (the /wk-run-factory skill) as one headless Claude Code session that runs without a person.
//
//   node scripts/factory-manager.mjs [--budget 15] [--model sonnet] [--prompt "..."] [--root <dir>]
//
// What it does for the manager that a bare `claude -p "/wk-run-factory"` does not:
//   - starts clean, like the script driver's workers (docs/clean-start.md): no personal CLAUDE.md, memory, hooks, settings or
//     claude.ai connectors (a clean manager has no mail or drive tools), only the built-in tools the manager needs;
//   - runs without permission prompts and with the deny list of scripts/autonomy.mjs (no force push, no push to the default
//     branch, no merge, no recursive delete, no secrets): a list of allowed commands cannot cover the shell a model writes;
//   - starts the manager by default as "continue to the end": when the run has state it resumes, it never asks what to do;
//   - keeps the stream of the session under .claude/factory/manager/, records its cost in .claude/factory/usage.jsonl, and moves
//     the previous stop report aside so a finished run never shows an old "Factory stopped";
//   - says plainly how the session ended: finished, usage limit (start it again after the reset: the state is on disk), or error.
// Exit code: 0 the session finished, 2 the usage limit of the account was reached, 1 anything else.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { claudeAutonomyArgs, resetInstant, usageLimitIn } from './autonomy.mjs';
import { borrowLocalFiles, canonicalRoot, runCost, runStatus } from './factory-guard.mjs';

export const MANAGER_DIR = join('.claude', 'factory', 'manager');
export const DEFAULT_BUDGET = 15;
export const DEFAULT_MODEL = 'sonnet';
// A session needs at least this much of the run's budget to be worth starting.
export const MIN_SESSION_BUDGET = 0.5;
// The tools a manager needs; nothing else is loaded (no mail, no drive, no scheduling).
export const MANAGER_TOOLS = 'Bash,Read,Write,Edit,MultiEdit,Glob,Grep,Task,Skill';
export const CLEAN_ENV = { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };

export const DEFAULT_PROMPT = '/wk-run-factory Run PLAN.md to the END without pausing for confirmation. If .claude/factory has state (driver-state.json, handoff files, committed bucket branches) this is a resume: continue from the first bucket that is not committed, never start over, never ask what to do. '
  + 'Take every design number from design/sources and design/figma-spec.json first, then the reference images, then written text; decide minor questions yourself from the plan and list each decision under Known gaps. '
  + 'Stop only for a hard stop: the budget, anything that touches the default branch, deleting files outside the run, a missing credential, a design source that could not be saved (run `node scripts/factory-run.mjs --sources-only` before the first bucket when the plan or .claude/sources.json names one; if it stops, STOP: never build without the saved design values, and never treat that as a minor question), or a check that still fails after the allowed fix rounds. '
  + 'Never merge a pull request. Publish each E2E bucket\'s screenshots with `node scripts/e2e-shots.mjs publish` (it pushes only the images-only branch factory-screenshots, which is part of the run, not another branch) and show them in the pull request: a bucket PR without its screenshots counts as failed. '
  + 'Put every Decision: line of a bucket under Known gaps of its pull request (`node scripts/factory-guard.mjs decisions --bucket <id>`). '
  + 'Before you open or edit a pull request run `node scripts/factory-guard.mjs pr-check --bucket <id> --body-file <file> --stack`: it checks the sections, every Decision: line, an image for each screenshot and the passing verify evidence, and the text is fixed until it passes. '
  + 'A difference you or a reviewer see between the build and a reference image or a saved design value (a second header or navigation, a section that is not in the frame, a duplicated control, a sheet where the frame has a popover) is a defect: order a builder to fix it before you open the pull request, and never record it as a Decision: or list it as flagged for the owner. Design screenshots show the whole route as a user first sees it, never scrolled or cropped to a component. '
  + 'A question about structure (which screens, pages or services exist, where a user or a caller enters, how a screen or a module is divided, a change to a data model or a public interface) is never a Decision: it is the owner\'s, so stop and ask. '
  + 'When the last pull request of the run is open, run `node scripts/factory-guard.mjs stack-link --start <start branch> --branches <the branches, bottom to top, comma separated>` (a required last step: it puts every PR number into each body and links the GitHub stack), and say in your final summary whether it printed ok: or not linked; never call the pull requests a GitHub stack unless it printed ok:.';

/** `--budget`, `--model`, `--prompt`, `--root`, `--claude` (the program) and `--help`. Returns { options, problems }. */
export function parseArgs(argv) {
  const options = { root: canonicalRoot(process.cwd()), budget: DEFAULT_BUDGET, model: DEFAULT_MODEL, prompt: DEFAULT_PROMPT, claude: 'claude', prefix: '', wait: true, maxWaits: 3, maxWaitHours: 6, totalBudget: 0, sessionBuckets: null, help: false };
  const problems = [];
  for (let at = 0; at < argv.length; at += 1) {
    const flag = argv[at];
    const value = () => argv[++at];
    if (flag === '--help' || flag === '-h') options.help = true;
    else if (flag === '--root') options.root = canonicalRoot(value() ?? '');
    else if (flag === '--model') options.model = value() ?? '';
    else if (flag === '--prompt') options.prompt = value() ?? '';
    else if (flag === '--claude') options.claude = value() ?? '';
    else if (flag === '--no-wait') options.wait = false;
    else if (flag === '--total-budget') {
      const dollars = Number(value());
      if (!(dollars > 0)) problems.push('--total-budget needs a number of dollars above 0.');
      else options.totalBudget = dollars;
    }
    else if (flag === '--session-buckets') {
      const count = Number(value());
      if (!Number.isInteger(count) || count < 1) problems.push('--session-buckets needs a whole number of 1 or more.');
      else options.sessionBuckets = count;
    }
    else if (flag === '--max-waits') {
      const times = Number(value());
      if (!Number.isInteger(times) || times < 0) problems.push('--max-waits needs a whole number of 0 or more.');
      else options.maxWaits = times;
    } else if (flag === '--max-wait-hours') {
      const hours = Number(value());
      if (!(hours > 0)) problems.push('--max-wait-hours needs a number of hours above 0.');
      else options.maxWaitHours = hours;
    }
    else if (flag === '--prefix') {
      options.prefix = value() ?? '';
      if (!/^[a-z0-9][a-z0-9-]*$/.test(options.prefix)) problems.push('--prefix needs lower-case letters, digits and dashes (the branches are named factory/<prefix>-<bucket>-<name>).');
    }
    else if (flag === '--budget') {
      const amount = Number(value());
      if (!(amount > 0)) problems.push('--budget needs a number of dollars above 0.');
      else options.budget = amount;
    } else problems.push(`Unknown option ${flag}.`);
  }
  if (!options.model) problems.push('--model needs a model name.');
  if (!options.prompt.trim()) problems.push('--prompt needs text.');
  return { options, problems };
}

/** The `claude` arguments of the manager session. `files` are the clean-start files the caller writes before the start. */
export function managerArgs({ prompt, model, budget }, files) {
  return [
    '-p', prompt, '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
    '--model', model, '--max-budget-usd', String(budget),
    '--setting-sources', 'project,local', '--settings', files.settings, '--strict-mcp-config', '--mcp-config', files.mcp,
    '--tools', MANAGER_TOOLS,
    ...claudeAutonomyArgs('manager'),
  ];
}

/** How a session ended, from its stream: the last `result` record. */
export function summarize(stream) {
  let last = null;
  for (const line of String(stream ?? '').split(/\r?\n/)) {
    const text = line.trim();
    if (!text.startsWith('{')) continue;
    try {
      const event = JSON.parse(text);
      if (event?.type === 'result') last = event;
    } catch {
      // A line that is not JSON is not a result.
    }
  }
  if (!last) return { status: 'no-result', cost: 0, turns: 0, text: '' };
  const text = String(last.result ?? '');
  const limit = last.api_error_status === 429 || /usage limit|\d+-hour limit/i.test(text);
  const status = limit ? 'usage-limit' : last.is_error ? 'error' : 'finished';
  return { status, cost: Number(last.total_cost_usd ?? 0), turns: Number(last.num_turns ?? 0), seconds: Math.round(Number(last.duration_ms ?? 0) / 1000), reason: last.terminal_reason ?? null, text: text.slice(0, 600), denials: Array.isArray(last.permission_denials) ? last.permission_denials.length : 0 };
}

/**
 * A stop report written during the session is stale when work went on after it: the sources step of the driver writes one
 * when it stops, and a manager that carried on (or was told to) leaves it behind a finished run. It is moved to
 * report.stale.md when any evidence file of a bucket is newer than it. Returns whether it moved one.
 */
export function moveStaleReport(root) {
  const report = join(root, '.claude', 'factory', 'report.md');
  const evidence = join(root, '.claude', 'factory', 'evidence');
  if (!existsSync(report) || !existsSync(evidence)) return false;
  const stopped = statSync(report).mtimeMs;
  if (!readdirSync(evidence).some((file) => statSync(join(evidence, file)).mtimeMs > stopped)) return false;
  renameSync(report, join(root, '.claude', 'factory', 'report.stale.md'));
  return true;
}

/** The sentence that ends a session after `count` buckets: every turn re-reads the whole context, so a long session costs more per bucket. */
export function sessionLimitText(count) {
  return `Finish at most ${count} bucket${count === 1 ? '' : 's'} in this session (merge-ready, verified, handoff written), then stop cleanly: end the session without starting the next bucket. A new session continues from the saved state.`;
}

/** "managerSessionBuckets" of .claude/orchestrator.json: a whole number of 1 or more, otherwise null (no limit). */
export function sessionBucketsFromConfig(root) {
  try {
    const value = JSON.parse(readFileSync(join(root, '.claude', 'orchestrator.json'), 'utf8')).managerSessionBuckets;
    return Number.isInteger(value) && value >= 1 ? value : null;
  } catch {
    return null;
  }
}

const nextNumber = (dir) => (existsSync(dir) ? readdirSync(dir).filter((name) => /^manager-\d+\.jsonl$/.test(name)).length : 0) + 1;

/**
 * One manager session. `spawnFn` is injectable for tests. Returns { status, exit, cost, ...summary, stream }.
 * Before the start the previous .claude/factory/report.md is moved aside (report.previous.md).
 */
export async function runManager(options, { spawnFn = spawn, out = (text) => console.log(text) } = {}) {
  const root = resolve(options.root);
  const dir = join(root, MANAGER_DIR);
  mkdirSync(dir, { recursive: true });
  // A fresh worktree has no git-ignored AGENTS.md (the commands and the e2e line): carry it over from another worktree.
  for (const item of borrowLocalFiles(root)) out(`Carried ${item.file} over from ${item.from} (a git-ignored local file this worktree did not have).`);
  // The budget of the whole run (--total-budget): a session may spend what is left of it, and none starts when almost nothing is.
  // What the run has cost is summed from .claude/factory/usage.jsonl: the sources step and the earlier sessions are in it.
  let sessionBudget = options.budget;
  if (options.totalBudget > 0) {
    const spent = runCost(root).total;
    const left = options.totalBudget - spent;
    if (left < MIN_SESSION_BUDGET) {
      out(`Run budget reached: $${spent.toFixed(2)} spent of $${options.totalBudget.toFixed(2)}, less than the $${MIN_SESSION_BUDGET.toFixed(2)} a session needs. Nothing was started: raise --total-budget to go on.`);
      return { status: 'budget', exit: 3, cost: 0, turns: 0, text: '', stream: null };
    }
    sessionBudget = Math.min(options.budget, left);
    out(`Run budget: $${spent.toFixed(2)} spent of $${options.totalBudget.toFixed(2)}; this session may spend $${sessionBudget.toFixed(2)}.`);
  }
  const files = { settings: join(dir, 'settings.json'), mcp: join(dir, 'mcp.json') };
  writeFileSync(files.settings, `${JSON.stringify({ disableClaudeAiConnectors: true })}\n`);
  writeFileSync(files.mcp, `${JSON.stringify({ mcpServers: {} })}\n`);
  const report = join(root, '.claude', 'factory', 'report.md');
  if (existsSync(report)) renameSync(report, join(root, '.claude', 'factory', 'report.previous.md'));
  const number = nextNumber(dir);
  const streamFile = join(dir, `manager-${number}.jsonl`);
  const command = Array.isArray(options.claude) ? options.claude : [options.claude];
  let prompt = options.prefix ? `${options.prompt} Name every bucket branch factory/${options.prefix}-<bucket id>-<short name> (for example factory/${options.prefix}-1-e2e-harness), stacked on the one before.` : options.prompt;
  if (options.sessionBuckets > 0) prompt = `${prompt} ${sessionLimitText(options.sessionBuckets)}`;
  const args = [...command.slice(1), ...managerArgs({ ...options, budget: sessionBudget, prompt }, files)];
  out(`Manager session ${number}: ${options.model}, budget $${sessionBudget}, no permission prompts (deny list of scripts/autonomy.mjs), clean start. Stream: ${join(MANAGER_DIR, `manager-${number}.jsonl`)}`);
  const started = Date.now();
  // The stream goes to its file as it arrives, so a session can be watched while it runs.
  writeFileSync(streamFile, '');
  const outcome = await new Promise((done) => {
    const child = spawnFn(command[0], args, { cwd: root, env: { ...process.env, ...CLEAN_ENV }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const chunks = [];
    child.stdout.on('data', (chunk) => {
      chunks.push(chunk);
      appendFileSync(streamFile, chunk);
    });
    child.stderr.on('data', () => {});
    child.on('error', (error) => done({ exit: 1, text: '', error: error.message }));
    child.on('close', (code) => done({ exit: code ?? 1, text: Buffer.concat(chunks).toString('utf8') }));
  });
  const summary = summarize(outcome.text);
  const movedReport = summary.status === 'finished' ? moveStaleReport(root) : false;
  appendFileSync(join(root, '.claude', 'factory', 'usage.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), bucket: 'manager', role: 'manager', round: number, tool: 'claude', side: 'paid', exit: outcome.exit, timedOut: false, seconds: Math.round((Date.now() - started) / 1000), usage: { cost: summary.cost, turns: summary.turns }, status: summary.status })}\n`);
  const lines = {
    finished: `Manager session ${number} finished: $${summary.cost.toFixed(2)}, ${summary.turns} turns, ${summary.denials ?? 0} permission denials.`,
    'usage-limit': `Manager session ${number} stopped at the usage limit of the account: ${summary.text}. The state is on disk: start this script again after the reset and it continues.`,
    error: `Manager session ${number} ended with an error: ${summary.text || summary.reason}.`,
    'no-result': `Manager session ${number} left no result${outcome.error ? ` (${outcome.error})` : ''}: look at ${join(MANAGER_DIR, `manager-${number}.jsonl`)}.`,
  };
  out(lines[summary.status]);
  if (movedReport) out('The stop report of an earlier step was moved aside (.claude/factory/report.stale.md): work went on after it.');
  return { ...summary, exit: summary.status === 'finished' ? 0 : summary.status === 'usage-limit' ? 2 : 1, stream: streamFile };
}

/**
 * Runs the manager, and after a usage limit of the account waits for the reset (the time is in the limit's own words) and runs it
 * again: the state is on disk, so the new session continues where the old one stopped. At most `maxWaits` times, and never for a
 * reset more than `maxWaitHours` away (a weekly limit is days away: the owner starts it again then). `--no-wait` turns it off.
 * Everything else a session can end with is returned as it is.
 */
export async function runUntilDone(options, { run = runManager, now = () => new Date(), sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), out = (text) => console.log(text), status = (root) => runStatus(root), hasStopReport = (root) => existsSync(join(root, '.claude', 'factory', 'report.md')) } = {}) {
  const root = resolve(options.root ?? process.cwd());
  const perSession = options.sessionBuckets ?? sessionBucketsFromConfig(root);
  const sessionOptions = perSession > 0 ? { ...options, sessionBuckets: perSession } : options;
  const runWithWaits = async () => {
    let result = await run(sessionOptions);
    for (let waits = 0; result.exit === 2 && options.wait && waits < options.maxWaits; waits += 1) {
      const limit = usageLimitIn(result.text);
      const at = limit?.resets ? resetInstant(limit.resets, now()) : null;
      if (!at) {
        out('The usage limit has no reset time I can read: start this script again after the reset (the state is on disk).');
        break;
      }
      const wait = at.getTime() - now().getTime() + 60_000;
      if (wait > options.maxWaitHours * 3_600_000) {
        out(`The ${limit.kind} limit resets at ${at.toISOString()}, more than --max-wait-hours (${options.maxWaitHours}) away: start this script again then (the state is on disk).`);
        break;
      }
      out(`Waiting for the ${limit.kind} limit to reset (${at.toISOString()}, plus a minute), then the manager continues from the saved state (wait ${waits + 1} of ${options.maxWaits}).`);
      await sleep(Math.max(wait, 0));
      result = await run(sessionOptions);
    }
    return result;
  };
  // The buckets that are not verified yet; null when the state cannot be read (then no further session is started).
  const open = () => {
    try {
      return status(root).buckets.filter((bucket) => !bucket.verified).length;
    } catch {
      return null;
    }
  };
  if (!(perSession > 0)) return runWithWaits();
  let before = open();
  for (;;) {
    const result = await runWithWaits();
    if (result.exit !== 0) return result;
    const after = open();
    if (after === null || after === 0) return result;
    if (hasStopReport(root)) {
      out(`The manager stopped with a report (.claude/factory/report.md) and ${after} bucket(s) are not verified: no new session is started, read the report.`);
      return result;
    }
    if (before !== null && after >= before) {
      out(`The session finished no bucket (${after} not verified): no new session is started, so a stuck run does not loop. Read ${join(MANAGER_DIR)} and the state, then start again.`);
      return { ...result, stalled: true };
    }
    out(`${after} bucket(s) left: starting the next session with a fresh context.`);
    before = after;
  }
}

const HELP =`Starts the AI manager (/wk-run-factory) as one headless session, clean and without permission prompts.

  node scripts/factory-manager.mjs [--budget 15] [--model sonnet] [--prompt "..."] [--root <dir>] [--claude <program>]

  --total-budget <usd> the budget of the whole run: a session may spend what is left of it (summed from usage.jsonl,
                       the sources step included), and none starts when under $0.50 is left (exit code 3)
  --session-buckets <n> a session finishes at most n buckets and stops; the next one starts with a fresh context while buckets
                       remain (also "managerSessionBuckets" in .claude/orchestrator.json). A session that finishes no bucket,
                       or leaves a stop report, ends the run instead of looping. Default: no limit, one long session
  --no-wait            do not wait for a usage limit to reset and resume (the default waits)
  --max-waits <n>      how many times to wait and resume (default 3)
  --max-wait-hours <h> never wait for a reset further away than this (default 6; a weekly limit is longer)

Exit code: 0 finished, 2 usage limit of the account that was not waited for (start again after the reset), 1 error.`;

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { options, problems } = parseArgs(process.argv.slice(2));
  if (options.help || problems.length) {
    console.log(problems.length ? `${problems.join('\n')}\n\n${HELP}` : HELP);
    process.exit(problems.length ? 1 : 0);
  }
  const result = await runUntilDone(options);
  process.exit(result.exit);
}

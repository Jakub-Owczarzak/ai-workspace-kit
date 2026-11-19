#!/usr/bin/env node
// Script-driven factory (experimental): a script, not a model, carries an approved PLAN.md through build, verify and
// commit. Models are only short-lived workers that the script starts, each in a fresh process with a small prompt file.
//
//   node scripts/factory-run.mjs [--root <dir>] [--local]
//
// --local runs in local mode this once even when factory.mode is pr (the driver does not push yet). Started by hand or by
// the wk-run-factory-driver skill. Exit 0: every bucket done; 1: stopped (report in .claude/factory/report.md) or not ready.
//
// What the script does itself: the preflight and the baseline (through factory-guard.mjs), the branches, the prompts,
// the checks, the handoff check, staging, the commit and the plan row. What a worker does: builds the bucket, or fixes
// what the script found wrong. The script judges the result by the handoff file and the project's own checks, never
// by what a worker says about itself. A judgment it cannot make (a blocked builder, checks that stay red, a file nobody
// listed) is a stop with a report, not a guess.
//
// Settings: `.claude/orchestrator.json` names the command of each worker as a list (the program and its arguments, no
// shell), with `tool`, `side` ("paid" or "local") and `timeoutSeconds`. Placeholders in the arguments: {prompt_file},
// {handoff}, {bucket}, {role}, {cwd}. The roles are `builder`, `fixer` (falls back to the builder) and `reviewer`
// (needed when `review.mode` is not off). Everything else comes from the same controls as the interactive factory
// (`factory.mode`, `factory.prLayout`, `factory.untrustedText`, `review.mode`).
//
// Limits and escalation (optional): `limits.maxPromptTokens` (a prompt estimated above it is a failed attempt and no worker is
// started; default 25,000 for a local worker, none for a paid one) and `limits.maxAttempts` (tries of the builder; default 2).
// A worker called `escalation` (for example a strong paid model) builds the bucket once after the builder's attempts are used
// up or its prompt was too large; without one the run stops with a report. A builder or fixer call that changes no files is
// a failed attempt too.
//
// Review: the script stages the bucket, starts the reviewer worker on the staged change, checks that the reviewer changed
// nothing, reads its `Blocking: <n>` line, sends blocking and [bug] findings to a fixer (at most three rounds), and records
// the clean review with `scripts/check-review-gate.mjs record`. A reviewer started with the same command as the builder is
// recorded as `--self-review`, so a gate that wants an independent review says so at push time.
//
// Usage: each worker call writes a record to `.claude/factory/usage.jsonl`; when the worker prints Claude Code's JSON result
// (`claude -p --output-format json`) turns and tokens are read from it. The run ends with `.claude/factory/usage.md`:
// one table for paid workers and one for local ones.
//
// Limits, on purpose: local mode only for now (nothing is pushed, no pull request is opened, so no pull request text is
// written); only Claude Code's result JSON is parsed for usage (other tools show `n/a`); the "Verify by" line of a bucket is
// prose and is not run. The script never merges, deploys, pushes or skips a hook.
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanCiLog, handoffPath, handoffProblems, isProtectedBranch, planExcerpt, preflight, projectCommands, recordBaseline, writeFactoryText, writeReport } from './factory-guard.mjs';
import { loadWorkflowConfig } from './workflow-config.mjs';

const FACTORY_DIR = join('.claude', 'factory');
const MAX_FIX_ROUNDS = 3;
const DEFAULT_TIMEOUT_SECONDS = 900;
// A local worker is meant for a small context window (the design target is 32K, a prompt of about 25K tokens or less).
const DEFAULT_LOCAL_PROMPT_TOKENS = 25000;
// `maxPromptTokens: null` means the default above for a local worker and no limit for a paid one.
// `maxOutputChars` is how much of the end of a worker's output is kept (the usage figures and the log come from it). A
// worker that records every turn (claude with --output-format stream-json) can need more than the default.
const DEFAULT_LIMITS = { maxPromptTokens: null, maxAttempts: 2, maxOutputChars: 200000 };
const CHECKS = ['lint', 'typecheck', 'test'];

// ---- Settings --------------------------------------------------------------------------------------------------

/** A worker's `env`: a plain object whose names are non-empty without "=" and whose values are text. */
const isEnvObject = (env) => env !== null && typeof env === 'object' && !Array.isArray(env)
  && Object.entries(env).every(([name, value]) => name.length > 0 && !name.includes('=') && typeof value === 'string');

/** `.claude/orchestrator.json`: `{ workers, limits, problems }`. A worker is `{ command, tool, side, timeoutSeconds, env }`. */
export function loadOrchestratorConfig(root) {
  const path = join(root, '.claude', 'orchestrator.json');
  if (!existsSync(path)) return { workers: {}, limits: { ...DEFAULT_LIMITS }, problems: ['.claude/orchestrator.json not found. It names the command that runs each worker.'] };
  let data;
  try {
    data = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return { workers: {}, limits: { ...DEFAULT_LIMITS }, problems: ['.claude/orchestrator.json is not valid JSON.'] };
  }
  const workers = {};
  const problems = [];
  for (const [role, worker] of Object.entries(data?.workers ?? {})) {
    const label = `.claude/orchestrator.json, workers.${role}`;
    const command = worker?.command;
    if (!Array.isArray(command) || command.length === 0 || !command.every((part) => typeof part === 'string')) {
      problems.push(`${label}: "command" must be a list of strings (the program, then its arguments), not one text.`);
    } else if (!['paid', 'local'].includes(worker.side)) {
      problems.push(`${label}: "side" must be "paid" or "local".`);
    } else if (!isEnvObject(worker.env ?? {})) {
      problems.push(`${label}: "env" must be an object of text values, like {"NAME": "value"}; a name has no "=" in it.`);
    } else if (!isCleanStartSetting(worker.cleanStart)) {
      problems.push(`${label}: "cleanStart" must be true, false, or an object like {"model": "sonnet"}.`);
    } else {
      const seconds = Number(worker.timeoutSeconds);
      workers[role] = { command, tool: String(worker.tool ?? command[0]), side: worker.side, timeoutSeconds: seconds > 0 ? seconds : DEFAULT_TIMEOUT_SECONDS, env: { ...(worker.env ?? {}) }, cleanStart: worker.cleanStart };
    }
  }
  if (!data?.workers?.builder) problems.push('.claude/orchestrator.json has no "builder" worker.');
  const limits = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(DEFAULT_LIMITS)) {
    const value = data?.limits?.[key];
    if (value === undefined || value === null) continue;
    if (!Number.isInteger(value) || value < 1) problems.push(`.claude/orchestrator.json, limits.${key} must be a whole number of 1 or more.`);
    else limits[key] = value;
  }
  return { workers, limits, problems };
}

// ---- Clean start -----------------------------------------------------------------------------------------------
// A worker started as `claude -p` also loads the user's own setup (global CLAUDE.md and memory, user settings and hooks,
// plugins, claude.ai connectors) and re-reads all of it on every turn. A clean start gives the worker only the task and
// the project's own setup. It is on for a Claude worker unless the worker says `"cleanStart": false`; a flag or variable
// the user already set in the worker's command or `env` is never changed. Other tools have no adapter yet and are left as
// they are. docs/clean-start.md has the measurements.

const DEFAULT_CLEAN_MODEL = 'sonnet';
const CLEAN_ENV = { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };
const CLEAN_FILES = { mcp: '{"mcpServers":{}}\n', settings: '{"disableClaudeAiConnectors":true}\n' };
const CLEAN_TOOLS = { reviewer: 'Bash,Read,Glob,Grep', other: 'Bash,Read,Write,Edit,MultiEdit,Glob,Grep' };

const hasFlag = (command, flag) => command.some((part) => part === flag || part.startsWith(`${flag}=`));
const isClaudeWorker = (worker) => worker.tool === 'claude' || /^claude(\.exe|\.cmd)?$/i.test(String(worker.command[0]).split(/[\\/]/).pop());
const isCleanStartSetting = (value) => value === undefined || typeof value === 'boolean'
  || (value !== null && typeof value === 'object' && !Array.isArray(value) && (value.model === undefined || (typeof value.model === 'string' && value.model.length > 0)));

/**
 * The command and environment a worker is started with after a clean start: `{ command, env, files, notes, applied }`.
 * `paths` says where the two small config files go (`mcp`, `settings`); `files` holds their text, only for the ones the
 * command now refers to. `notes` says in words what was changed (nothing for what the user already set).
 */
export function cleanStartFor(worker, role, paths) {
  const unchanged = { command: worker.command, env: {}, files: {}, notes: [], applied: false };
  if (worker.cleanStart === false) return unchanged;
  if (!isClaudeWorker(worker)) {
    return worker.cleanStart === undefined ? unchanged : { ...unchanged, notes: [`no clean start adapter for "${worker.tool}", the command is unchanged`] };
  }
  const options = worker.cleanStart && typeof worker.cleanStart === 'object' ? worker.cleanStart : {};
  const given = worker.command;
  const command = [...given];
  const notes = [];
  const files = {};
  const env = {};
  const model = options.model ?? DEFAULT_CLEAN_MODEL;
  if (!hasFlag(given, '--model')) {
    command.push('--model', model);
    notes.push(`model ${model} (named, because skipping user settings drops your default model)`);
  }
  if (!hasFlag(given, '--setting-sources')) {
    command.push('--setting-sources', 'project,local');
    notes.push('your user settings, hooks and plugins are skipped');
  }
  if (!hasFlag(given, '--disable-slash-commands')) {
    command.push('--disable-slash-commands');
    notes.push('skills and slash commands are off');
  }
  if (!hasFlag(given, '--mcp-config') && !hasFlag(given, '--strict-mcp-config')) {
    command.push('--strict-mcp-config', '--mcp-config', paths.mcp);
    files.mcp = CLEAN_FILES.mcp;
    notes.push('no MCP servers');
  }
  if (!hasFlag(given, '--settings')) {
    command.push('--settings', paths.settings);
    files.settings = CLEAN_FILES.settings;
    notes.push('claude.ai connectors are off');
  }
  if (!hasFlag(given, '--tools')) {
    command.push('--tools', role === 'reviewer' ? CLEAN_TOOLS.reviewer : CLEAN_TOOLS.other);
    notes.push(`only the ${role === 'reviewer' ? 'read-only' : 'file and shell'} tools`);
  }
  for (const [name, value] of Object.entries(CLEAN_ENV)) if (!(name in worker.env)) env[name] = value;
  if (Object.keys(env).length) notes.push('your CLAUDE.md files and saved memory are skipped');
  return { command, env, files, notes, applied: notes.length > 0 };
}

// ---- The context a worker starts with, and the program it is started with ---------------------------------------------

// A worker that already holds this many tokens before it has read the task is carrying a lot of baggage: the model re-reads it
// on every turn. For comparison, a clean start measured 7,359 tokens and a normal start 56,256 (docs/clean-start.md).
const START_TOKENS_WARNING = 30000;

/** The tokens in the context of the first turn of a Claude stream-json line (the main session only), or null. */
export function firstTurnTokens(line) {
  if (!line.startsWith('{')) return null;
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return null;
  }
  const usage = event?.type === 'assistant' && !event.parent_tool_use_id ? event.message?.usage : null;
  if (!usage) return null;
  return (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
}

/**
 * The file a worker program name starts, or null. A name with a folder in it is a path (relative to `root`); a bare name is
 * searched on the PATH. The driver starts workers without a shell, so on Windows only .exe and .com files can start.
 */
export function findProgram(name, root = process.cwd(), extensions = process.platform === 'win32' ? ['', '.exe', '.com'] : ['']) {
  const isFile = (path) => {
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  };
  const candidates = /[\\/]/.test(name)
    ? [isAbsolute(name) ? name : join(root, name)]
    : String(process.env.PATH ?? '').split(delimiter).filter(Boolean).map((folder) => join(folder, name));
  for (const base of candidates) for (const extension of extensions) if (isFile(base + extension)) return base + extension;
  return null;
}

/** A problem for every worker whose program is not there, before any worker is started. */
function programProblems(workers, root) {
  const problems = [];
  for (const [role, worker] of Object.entries(workers)) {
    const program = worker.command[0];
    if (findProgram(program, root)) continue;
    const named = /[\\/]/.test(program) ? '' : ' on the PATH';
    const cmd = process.platform === 'win32' && findProgram(program, root, ['.cmd', '.bat'])
      ? ' A .cmd file of that name exists, but the driver starts workers without a shell and cannot start it. Use the program itself instead, for example the claude.exe inside the Claude Code package (node_modules/@anthropic-ai/claude-code/bin/claude.exe).' : '';
    problems.push(`.claude/orchestrator.json, workers.${role}: the program "${program}" was not found${named}. Give its full path.${cmd}`);
  }
  return problems;
}

const workerFor = (workers, role) => workers[role] ?? (role === 'fixer' ? workers.builder : undefined);

// ---- Small helpers ---------------------------------------------------------------------------------------------

const slug = (text) => String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

function git(root, args, env = process.env) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', env });
  return { status: result.error ? 1 : (result.status ?? 1), stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/** Every changed or new file outside the factory's own folder, one path each (renames count both names). */
function changedFiles(root) {
  const entries = git(root, ['status', '--porcelain', '-z', '--untracked-files=all']).stdout.split('\0').filter(Boolean);
  const files = [];
  for (let index = 0; index < entries.length; index += 1) {
    files.push(entries[index].slice(3));
    if (/[RC]/.test(entries[index].slice(0, 2))) files.push(entries[(index += 1)]);
  }
  return files.filter((file) => file && !file.replaceAll('\\', '/').startsWith('.claude/factory/'));
}

/** The plan with one bucket's status cell replaced by `done: <text>`; every other byte stays. Null when the row is missing. */
export function markBucketDone(planText, id, text) {
  const parts = String(planText).split(/(\r?\n)/);
  let inMap = false;
  const row = new RegExp(`^\\|\\s*${String(id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\|`);
  for (let index = 0; index < parts.length; index += 2) {
    const line = parts[index];
    if (/^##\s+Bucket map\s*$/i.test(line.trim())) inMap = true;
    else if (inMap && /^#{1,6}\s/.test(line.trim())) inMap = false;
    if (inMap && row.test(line.trim())) {
      parts[index] = line.replace(/\|[^|]*\|(\s*)$/, `| done: ${String(text).replaceAll('|', '/')} |$1`);
      return parts.join('');
    }
  }
  return null;
}

const statePath = (root) => join(root, FACTORY_DIR, 'driver-state.json');

function readState(root) {
  try {
    const state = JSON.parse(readFileSync(statePath(root), 'utf8'));
    return { buckets: {}, ...state };
  } catch {
    return { buckets: {} };
  }
}

function writeState(root, state) {
  mkdirSync(join(root, FACTORY_DIR), { recursive: true });
  writeFileSync(statePath(root), `${JSON.stringify(state, null, 2)}\n`);
}

/** The instructions of an agent file (`factory-builder`, `reviewer`) without its front matter, or null. */
function agentInstructions(root, name) {
  for (const relative of [join('.claude', 'agents', `${name}.md`), join('.claude', 'workspace-kit', 'templates', 'agents', `${name}.md`)]) {
    const path = join(root, relative);
    if (existsSync(path)) return readFileSync(path, 'utf8').replace(/^---[\s\S]*?\n---\s*/, '').trim();
  }
  return null;
}

// ---- What a worker printed -------------------------------------------------------------------------------------

/**
 * `{ text, usage }` from a worker's output. When the output is Claude Code's JSON result (`--output-format json`, or the last
 * `result` line of stream-json) the text is its `result` and the usage its turns and tokens; otherwise the text is the output
 * and the usage is null (unknown, never guessed).
 */
export function parseWorkerOutput(output) {
  const text = String(output ?? '');
  const candidates = [text.trim(), ...text.split(/\r?\n/).reverse()];
  for (const candidate of candidates) {
    if (!candidate.startsWith('{') && !candidate.startsWith('[')) continue;
    let data;
    try {
      data = JSON.parse(candidate);
    } catch {
      continue;
    }
    const result = Array.isArray(data) ? data.findLast((item) => item?.type === 'result') : data;
    if (result?.type !== 'result' || typeof result.result !== 'string') continue;
    const number = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
    const cost = Number.isFinite(Number(result.total_cost_usd)) ? Number(result.total_cost_usd) : null;
    // `modelUsage` holds the whole run per model (the main session and its subagents). The plain `usage` object covers less:
    // in live runs its output and cache-read counts were 20 to 50 percent below `modelUsage`, while `total_cost_usd` matched the
    // larger numbers. So the tokens come from `modelUsage` (all models added together, a Haiku token counted like any other,
    // as the token watcher does) and only fall back to `usage` when `modelUsage` is missing.
    const models = result.modelUsage && typeof result.modelUsage === 'object' ? Object.values(result.modelUsage).filter((m) => m && typeof m === 'object') : [];
    const u = result.usage;
    let usage = null;
    if (models.length) {
      const sum = (key) => models.reduce((total, model) => total + number(model[key]), 0);
      usage = { turns: number(result.num_turns), input: sum('inputTokens'), cacheWrite: sum('cacheCreationInputTokens'), cacheRead: sum('cacheReadInputTokens'), output: sum('outputTokens'), cost };
    } else if (u && typeof u === 'object') {
      usage = { turns: number(result.num_turns), input: number(u.input_tokens), cacheWrite: number(u.cache_creation_input_tokens), cacheRead: number(u.cache_read_input_tokens), output: number(u.output_tokens), cost };
    }
    return { text: result.result, usage };
  }
  return parseOpenCodeEvents(text) ?? { text, usage: null };
}

/** OpenCode's `--format json`: one event per line; each model turn ends with a `step_finish` that carries its tokens. */
function parseOpenCodeEvents(output) {
  const events = [];
  for (const line of output.split(/\r?\n/)) {
    if (!line.startsWith('{')) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // A line that is not an event (a warning, a broken line) is skipped.
    }
  }
  const finishes = events.filter((event) => event?.type === 'step_finish' && event.part?.tokens);
  if (!finishes.length) return null;
  const number = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
  const usage = { turns: finishes.length, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, cost: 0 };
  for (const { part } of finishes) {
    usage.input += number(part.tokens.input);
    usage.output += number(part.tokens.output) + number(part.tokens.reasoning);
    usage.cacheRead += number(part.tokens.cache?.read);
    usage.cacheWrite += number(part.tokens.cache?.write);
    usage.cost += number(part.cost);
  }
  // The reply is what the last message said: its text parts in order.
  const texts = events.filter((event) => event?.type === 'text' && typeof event.part?.text === 'string');
  const lastMessage = texts.at(-1)?.part.messageID;
  const reply = texts.filter((event) => event.part.messageID === lastMessage).map((event) => event.part.text).join('');
  return { text: reply, usage };
}

/** What the reviewer said: the last `Blocking: <n>` line (null when there is none) and the number of [bug] findings. */
export function parseReview(text) {
  const matches = [...String(text ?? '').matchAll(/^\s*Blocking:\s*(\d+)\s*$/gim)];
  const bugs = [...String(text ?? '').matchAll(/^\s*(?:\d+\.|[-*])\s*\[bug\]/gim)].length;
  return { blocking: matches.length ? Number(matches.at(-1)[1]) : null, bugs };
}

const EQUIVALENT = { cacheWrite: 1.25, cacheRead: 0.1, output: 5 };
const whole = (value) => Math.round(value).toLocaleString('en-US');

/**
 * The usage tables as text: one for paid workers, one for local ones. Paid tokens also show input-token equivalents with the
 * same assumed ratios as the token watcher (cache write 1.25, cache read 0.1, output 5); local tokens are raw counts only.
 * Calls whose tool printed no usage count as calls and seconds, and the table says how many were not measured.
 */
export function renderUsage(records) {
  const blocks = [];
  for (const side of ['paid', 'local']) {
    const mine = records.filter((record) => record.side === side);
    if (!mine.length) continue;
    const roles = [...new Set(mine.map((record) => record.role))];
    const lines = [`### ${side === 'paid' ? 'Paid models' : 'Local models (cost: electricity only)'}`, '', side === 'paid' ? '| Step | Tool | Calls | Seconds | Turns | Input | Cache write | Cache read | Output | Input-equivalents (assumed ratios) | Cost (USD, as reported) | Not measured |' : '| Step | Tool | Calls | Seconds | Turns | Input | Cache read | Output | Not measured |', side === 'paid' ? '|---|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|' : '|---|---|--:|--:|--:|--:|--:|--:|--:|'];
    // Dollars only where the tool printed them (Claude Code does); a step without any shows a dash, not a guess.
    const dollars = (rows) => (rows.some((record) => typeof record.usage?.cost === 'number') ? `$${rows.reduce((total, record) => total + (record.usage?.cost ?? 0), 0).toFixed(3)}` : '—');
    for (const role of roles) {
      const rows = mine.filter((record) => record.role === role);
      const sum = (key) => rows.reduce((total, record) => total + (record.usage?.[key] ?? 0), 0);
      const unmeasured = rows.filter((record) => !record.usage).length;
      const cells = [role, [...new Set(rows.map((record) => record.tool))].join(', '), rows.length, whole(rows.reduce((total, record) => total + (record.seconds ?? 0), 0)), whole(sum('turns')), whole(sum('input'))];
      if (side === 'paid') cells.push(whole(sum('cacheWrite')), whole(sum('cacheRead')), whole(sum('output')), whole(sum('input') + EQUIVALENT.cacheWrite * sum('cacheWrite') + EQUIVALENT.cacheRead * sum('cacheRead') + EQUIVALENT.output * sum('output')), dollars(rows));
      else cells.push(whole(sum('cacheRead')), whole(sum('output')));
      cells.push(unmeasured);
      lines.push(`| ${cells.join(' | ')} |`);
    }
    if (side === 'paid' && dollars(mine) !== '—') {
      const missing = mine.filter((record) => typeof record.usage?.cost !== 'number').length;
      lines.push('', `Paid total: ${dollars(mine)}${missing ? ` (${missing} call(s) printed no cost and are not in it)` : ''}.`);
    }
    blocks.push(lines.join('\n'));
  }
  return blocks.length ? `## Token usage of this run\n\n${blocks.join('\n\n')}\n\nCounts come from what each tool printed; "Not measured" is the number of calls whose tool printed no usage.\n` : '';
}

function readUsageRecords(root) {
  try {
    return readFileSync(join(root, FACTORY_DIR, 'usage.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

/** True when the project's pre-commit hook takes care of the changelog (the kit's hook does). */
function changelogHook(root) {
  const configured = git(root, ['config', 'core.hooksPath']).stdout.trim();
  const folder = configured ? join(root, configured) : join(root, git(root, ['rev-parse', '--git-path', 'hooks']).stdout.trim());
  try {
    return /changelog/i.test(readFileSync(join(folder, 'pre-commit'), 'utf8'));
  } catch {
    return false;
  }
}

/** A fingerprint of the working tree and the index, to see whether a read-only worker changed anything. */
function treeFingerprint(root) {
  return [git(root, ['write-tree']).stdout, git(root, ['diff']).stdout, git(root, ['status', '--porcelain', '-z', '--untracked-files=all']).stdout].join('\n--\n');
}

// ---- Workers ---------------------------------------------------------------------------------------------------

/** Starts one worker as a fresh process (no shell) and waits for it, with a time limit. Never throws. */
function runWorker({ root, args, timeoutSeconds, env = {}, maxOutputChars = DEFAULT_LIMITS.maxOutputChars }) {
  return new Promise((resolve) => {
    const started = Date.now();
    let settled = false;
    let timedOut = false;
    let output = '';
    let startTokens = null; // the context of the first turn, when the worker prints Claude's stream-json
    let pending = '';
    const finish = (exit, extra = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exit, timedOut, output: output + extra, seconds: Math.round((Date.now() - started) / 100) / 10, startTokens });
    };
    const watchStart = (chunk) => {
      if (startTokens !== null) return;
      pending += chunk;
      const lines = pending.split('\n');
      pending = lines.pop().slice(-1000000);
      for (const line of lines) {
        const found = firstTurnTokens(line.trim());
        if (found !== null) {
          startTokens = found;
          pending = '';
          return;
        }
      }
    };
    let child;
    const timer = setTimeout(() => {
      timedOut = true;
      child?.kill();
    }, timeoutSeconds * 1000);
    try {
      // The worker gets the driver's environment plus the `env` of its config (which wins on a name both have).
      child = spawn(args[0], args.slice(1), { cwd: root, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      finish(1, String(error.message));
      return;
    }
    const keep = (chunk) => {
      output = (output + chunk).slice(-maxOutputChars);
    };
    child.stdout.on('data', (chunk) => {
      keep(chunk);
      watchStart(String(chunk));
    });
    child.stderr.on('data', keep);
    child.on('error', (error) => finish(1, String(error.message)));
    child.on('close', (code) => finish(code ?? 1));
  });
}

// ---- The run ---------------------------------------------------------------------------------------------------

/**
 * Builds every pending bucket of PLAN.md in local mode. Returns `{ status, problems?, reason?, built? }` where status is
 * `done`, `stopped` (a report was written) or `not-ready` (nothing was changed). `out(line)` prints progress.
 */
export async function runFactory({ root, env = process.env, out = console.log }) {
  try {
    return await run({ root, env, out });
  } catch (error) {
    writeReport(root, { reason: `The driver hit an unexpected error: ${error.message}`, details: String(error.stack ?? '') });
    out(`Stopped: the driver hit an unexpected error: ${error.message}`);
    return { status: 'stopped', reason: error.message };
  }
}

async function run({ root, env, out }) {
  const settings = loadWorkflowConfig(root, env);
  const control = (name) => settings.controls[name].value;
  const orchestrator = loadOrchestratorConfig(root);
  const state = readState(root);
  const pre = preflight(root, { env });
  const inProgress = Object.entries(state.buckets).filter(([, bucket]) => bucket.step && bucket.step !== 'done');
  const resuming = inProgress.length > 0;

  const problems = [...orchestrator.problems, ...programProblems(orchestrator.workers, root)];
  for (const problem of pre.problems) {
    // A run that stopped half way leaves changes on its branch, and a bucket whose plan row is already done but not committed.
    if (resuming && /^There are uncommitted changes/.test(problem) && inProgress.some(([, bucket]) => bucket.branch === pre.branch)) continue;
    if (resuming && /^Every bucket is done/.test(problem)) continue;
    problems.push(problem);
  }
  if (pre.mode === 'pr') problems.push('The driver works in local mode only for now (factory.mode is pr). Set factory.mode to local.');
  if (control('review.mode') !== 'off' && !orchestrator.workers.reviewer) {
    problems.push(`review.mode is ${control('review.mode')}, so a reviewer worker is needed (workers.reviewer in .claude/orchestrator.json). Set review.mode to off, or add one.`);
  }
  const instructions = agentInstructions(root, 'factory-builder');
  if (!instructions) problems.push('The builder instructions were not found (.claude/agents/factory-builder.md). Install the factory-core option.');
  const reviewing = control('review.mode') !== 'off';
  const reviewerText = reviewing ? agentInstructions(root, 'reviewer') : null;
  if (reviewing && !reviewerText) problems.push('The reviewer instructions were not found (.claude/agents/reviewer.md). Install the review gate option, or set review.mode to off.');
  if (reviewing && !existsSync(join(root, 'scripts', 'check-review-gate.mjs'))) problems.push('scripts/check-review-gate.mjs was not found, so a review cannot be recorded. Install the review gate option, or set review.mode to off.');
  if (problems.length) {
    for (const problem of problems) out(`problem: ${problem}`);
    return { status: 'not-ready', problems };
  }

  const todo = [...pre.buckets];
  for (const [id, bucket] of inProgress) if (!todo.some((item) => item.id === id)) todo.unshift({ id, name: bucket.name });
  const planText = readFileSync(join(root, 'PLAN.md'), 'utf8');
  const planName = slug(planText.match(/^#\s+(?:Plan:\s*)?(.+)$/m)?.[1] ?? 'plan');
  const layout = control('factory.prLayout');
  const untrusted = control('factory.untrustedText');
  const agentsText = existsSync(join(root, 'AGENTS.md')) ? readFileSync(join(root, 'AGENTS.md'), 'utf8') : '';
  if (!existsSync(statePath(root))) recordBaseline(root);
  let baseline = {};
  try {
    baseline = JSON.parse(readFileSync(join(root, FACTORY_DIR, 'baseline.json'), 'utf8'));
  } catch {
    // No baseline: every failing check counts as this run's.
  }

  const writeUsage = () => {
    const table = renderUsage(readUsageRecords(root));
    if (table) writeFactoryText(join(root, FACTORY_DIR, 'usage.md'), table);
    return table;
  };
  const NEXT_STEP = 'What to do next: remove the cause named above, then start `node scripts/factory-run.mjs` again. It continues with this bucket where the step stopped (a stop in the build or check step builds the bucket again; the files already changed stay, and the builder is told to continue from them).';
  const stop = (reason, details = '', next = NEXT_STEP) => {
    writeState(root, state);
    writeUsage();
    writeReport(root, { reason, details: `${next}\n\n${details}`.trim() });
    out(`Stopped: ${reason}`);
    out(`Report: ${join(FACTORY_DIR, 'report.md')}`);
    return { status: 'stopped', reason };
  };

  const built = [];
  const announced = new Set(); // the roles whose clean start has been announced: once per run each
  const warnedStart = new Set(); // the roles already warned about a large starting context
  for (const item of todo) {
    const { id, name } = item;
    const entry = (state.buckets[id] ??= { name, step: 'build', calls: {}, fixRounds: 0 });
    entry.name = name;
    entry.branch ??= layout === 'single' ? `factory/${planName}` : `factory/${slug(id)}-${slug(name)}`;
    const handoff = handoffPath(root, id);
    const handoffRelative = join(FACTORY_DIR, 'handoff', `${String(id).replace(/[^\w.-]+/g, '-')}.md`);

    // 1. The branch.
    if (isProtectedBranch(entry.branch, pre.defaultBranch)) return stop(`Bucket ${id}: ${entry.branch} is a protected branch name.`);
    if (git(root, ['branch', '--show-current']).stdout.trim() !== entry.branch) {
      const exists = git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${entry.branch}`]).status === 0;
      const switched = git(root, exists ? ['switch', '--quiet', entry.branch] : ['switch', '--quiet', '-c', entry.branch]);
      if (switched.status !== 0) return stop(`Bucket ${id}: could not switch to ${entry.branch}.`, switched.stderr);
    }
    writeState(root, state);
    out(`Bucket ${id} ${name}: branch ${entry.branch}`);

    // One worker call: the prompt file, the process, the log and the usage record.
    let lastText = '';
    const callWorker = async (role, problemText) => {
      const worker = workerFor(orchestrator.workers, role);
      entry.calls[role] = (entry.calls[role] ?? 0) + 1;
      const number = entry.calls[role];
      const partly = (role === 'escalation' || (role === 'builder' && number > 1)) ? 'The files of this bucket may already be partly changed by an earlier attempt: run `git status` and `git diff` first and continue from there; do not start over.\n\n' : '';
      const commands = Object.entries(projectCommands(agentsText)).map(([key, command]) => `- ${key}: ${command}`).join('\n') || '- (none found in AGENTS.md)';
      const task = role === 'fixer' ? `Fix bucket ${id} (${name}). The script found this wrong:\n\n${problemText}\n\nFix the cause, run the checks again and write the handoff file again (the whole report: its Changed lines must list every file of this bucket that differs from the last commit, by full path, not only the files you change now; git status shows them).`
        : role === 'reviewer' ? `Review bucket ${id} (${name}): the staged change (\`git diff --cached\`). Read the handoff file, then judge the change from the diff and the files.`
          : `Build bucket ${id} (${name}).`;
      // What the user answered to an earlier "blocked" question of this bucket (a plain text file the user writes).
      const answerFile = join(root, FACTORY_DIR, 'answers', `${String(id).replace(/[^\w.-]+/g, '-')}.md`);
      const answers = role !== 'reviewer' && existsSync(answerFile) ? readFileSync(answerFile, 'utf8').trim() : '';
      const prompt = [
        `# Factory worker task: ${task.split('\n')[0]}`,
        '',
        role === 'reviewer' ? reviewerText : instructions,
        '',
        '## This run',
        `- Project folder: ${root}`,
        `- Branch: ${entry.branch} (do not switch branches and do not change git state)`,
        `- Bucket id: ${id}`,
        `- Handoff file: ${handoffRelative}`,
        `- factory.untrustedText: ${untrusted}`,
        '- Do not edit CHANGELOG.md and do not run git add, git commit or the changelog skill: the script writes the changelog entry and makes the commit.',
        '- In the handoff, write every file you changed or created on a `Changed:` line by its full path from the project folder, for example `src/locale/locales/pl.json`, never as `pl.json` or `en.json, pl.json`. The script compares the paths letter for letter and sends a changed file it cannot find in that list back to a fixer.',
        '- You may run the project commands below (checks, build, e2e) as often as you need, and you never need permission for that. Report `Status: blocked: <question>` only for a question that needs the user (a product decision or information that is not in the plan or the project), never for permission to run a command.',
        '- Project commands:',
        commands,
        '',
        '## Your task',
        '',
        partly + (role === 'builder' || role === 'escalation' ? 'Build the bucket whose plan follows.' : task),
        '',
        '## The plan for this bucket',
        '',
        planExcerpt(planText, id),
        '',
        ...(answers ? ['## The user\'s answers to your earlier questions', '', answers, ''] : []),
      ].join('\n');
      const promptFile = writeFactoryText(join(root, FACTORY_DIR, 'prompts', `${String(id).replace(/[^\w.-]+/g, '-')}-${role}-${number}.md`), prompt);
      const values = { '{prompt_file}': promptFile, '{handoff}': handoff, '{bucket}': String(id), '{role}': role, '{cwd}': root };
      const cleanPaths = { mcp: join(root, FACTORY_DIR, 'clean', 'mcp.json'), settings: join(root, FACTORY_DIR, 'clean', 'settings.json') };
      const clean = cleanStartFor(worker, role, cleanPaths);
      for (const [key, text] of Object.entries(clean.files)) writeFactoryText(cleanPaths[key], text);
      if (clean.notes.length && !announced.has(role)) {
        announced.add(role);
        out(`Clean start (${role}): ${clean.notes.join('; ')}`);
      }
      const args = clean.command.map((part) => Object.entries(values).reduce((text, [key, value]) => text.replaceAll(key, value), part));
      // A prompt over the worker's context budget is a failed attempt before any worker is started: the same prompt would
      // overflow again, so the caller does not retry it with the same worker.
      const promptTokens = Math.ceil(prompt.length / 4);
      const cap = orchestrator.limits.maxPromptTokens ?? (worker.side === 'local' ? DEFAULT_LOCAL_PROMPT_TOKENS : Infinity);
      if (promptTokens > cap) {
        return { tooLarge: true, reason: `the ${role} prompt is about ${promptTokens} tokens, over the limit of ${cap} for this worker, so no worker was started.`, details: `Prompt file: ${promptFile}` };
      }
      writeState(root, state);
      // Watchdog: a worker that is meant to change files (everything but the reviewer) and leaves both the tree and the handoff
      // file as they were has done nothing. (The handoff file is git-ignored, so a retry that only finishes the report counts.)
      const handoffTime = () => (existsSync(handoff) ? statSync(handoff).mtimeMs : null);
      const treeBefore = role === 'reviewer' ? null : treeFingerprint(root);
      const handoffBefore = handoffTime();
      const result = await runWorker({ root, args, timeoutSeconds: worker.timeoutSeconds, env: { ...clean.env, ...worker.env }, maxOutputChars: orchestrator.limits.maxOutputChars });
      const logFile = join(root, FACTORY_DIR, 'logs', `${String(id).replace(/[^\w.-]+/g, '-')}-${role}-${number}.log`);
      mkdirSync(dirname(logFile), { recursive: true });
      writeFileSync(logFile, result.output);
      const parsed = parseWorkerOutput(result.output);
      lastText = parsed.text;
      if (result.startTokens !== null && result.startTokens > START_TOKENS_WARNING && !warnedStart.has(role)) {
        warnedStart.add(role);
        out(`Warning: the ${role} worker started with ${result.startTokens.toLocaleString('en-US')} tokens of context before it read the task, and the model re-reads that on every turn. See docs/clean-start.md.`);
      }
      appendFileSync(join(root, FACTORY_DIR, 'usage.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), bucket: String(id), role, round: number, tool: worker.tool, side: worker.side, exit: result.exit, timedOut: result.timedOut, seconds: result.seconds, promptChars: prompt.length, promptTokens, cleanStart: clean.applied, startTokens: result.startTokens, usage: parsed.usage })}\n`);
      if (result.timedOut) return { reason: `the ${role} worker ran past its time limit of ${worker.timeoutSeconds} s and was stopped.`, details: result.output };
      if (result.exit !== 0) return { reason: `the ${role} worker failed (exit code ${result.exit}).`, details: result.output };
      if (treeBefore !== null && treeFingerprint(root) === treeBefore && handoffTime() === handoffBefore) return { reason: `the ${role} worker finished but changed no files and wrote no handoff.`, details: parsed.text || result.output };
      return null;
    };

    // 2. Build, then verify and fix.
    if (entry.step === 'build') {
      // The builder gets `limits.maxAttempts` tries (a timeout, a crash or a call that changed no files is a failed try; a
      // prompt that is too large is not tried again, and a blocked handoff is the worker's own decision, judged below).
      // After that the `escalation` worker, when one is configured, builds the bucket once; otherwise the run stops.
      let failure = null;
      let tries = 0;
      for (; tries < orchestrator.limits.maxAttempts; tries += 1) {
        failure = await callWorker('builder', null);
        if (!failure) break;
        out(`Bucket ${id}: builder attempt ${tries + 1} of ${orchestrator.limits.maxAttempts} failed: ${failure.reason}`);
        if (failure.tooLarge) {
          tries += 1;
          break;
        }
      }
      if (failure && orchestrator.workers.escalation) {
        out(`Bucket ${id}: escalating to the ${orchestrator.workers.escalation.tool} worker.`);
        failure = await callWorker('escalation', null);
        if (failure) failure = { ...failure, reason: `${failure.reason} (the escalation worker was tried after ${tries} builder attempt${tries === 1 ? '' : 's'})` };
      } else if (failure && tries > 1) {
        failure = { ...failure, reason: `${failure.reason} (after ${tries} attempts)` };
      }
      if (failure) return stop(`Bucket ${id}: ${failure.reason}`, failure.details);
      entry.step = 'verify';
      writeState(root, state);
    }
    // A stop in this loop means the last attempt cannot be judged again as it is: the next run builds the bucket afresh.
    const stopAndRestart = (reason, details, next) => {
      entry.step = 'build';
      entry.fixRounds = 0;
      entry.reviewRounds = 0;
      return stop(reason, details, next);
    };
    // The plan row and the staging come before the review: the review record is tied to the staged content, which must be
    // exactly what is committed.
    const stageBucket = () => {
      const files = changedFiles(root).filter((file) => file !== 'PLAN.md');
      const marked = markBucketDone(readFileSync(join(root, 'PLAN.md'), 'utf8'), id, `built by the driver, ${files.length} file${files.length === 1 ? '' : 's'}`);
      if (marked === null) return { reason: `Bucket ${id}: its row was not found in the bucket map of PLAN.md.`, details: '' };
      writeFileSync(join(root, 'PLAN.md'), marked);
      const staged = git(root, ['add', '-A', '--', 'PLAN.md', ...files]);
      if (staged.status !== 0) return { reason: `Bucket ${id}: git add failed.`, details: staged.stderr };
      return null;
    };
    entry.reviewRounds ??= 0;
    // Records a clean review of the staged content (the review gate ties a record to the staged tree).
    const recordReview = (review, suffix) => spawnSync('node', ['scripts/check-review-gate.mjs', 'record', '--blocking', '0', '--summary', `Reviewed by the ${review.tool} worker (script-driven factory)${suffix}`, '--findings-file', review.findings, ...(review.self ? ['--self-review'] : [])], { cwd: root, encoding: 'utf8' });
    while (entry.step === 'verify' || entry.step === 'review') {
      if (entry.step === 'verify') {
        // The commit hook writes the changelog line; a line a worker wrote by hand would make the hook refuse the commit.
        if (changelogHook(root) && changedFiles(root).includes('CHANGELOG.md')) {
          git(root, ['checkout', 'HEAD', '--', 'CHANGELOG.md']);
          out(`Bucket ${id}: CHANGELOG.md was changed by a worker; put back to its committed text, because the commit hook writes the entry.`);
        }
        const verdict = assess({ root, handoff, agentsText, baseline });
        if (verdict.kind === 'ok') {
          const problem = stageBucket();
          if (problem) return stop(problem.reason, problem.details);
          entry.step = reviewing ? 'review' : 'commit';
          writeState(root, state);
          continue;
        }
        if (verdict.kind === 'blocked') {
          const answerFile = join(FACTORY_DIR, 'answers', `${String(id).replace(/[^\w.-]+/g, '-')}.md`);
          return stopAndRestart(`Bucket ${id}: the builder is blocked: ${verdict.question}`, verdict.details, `What to do next: the builder asked a question that needs you. Write your answer as plain text in \`${answerFile}\` and start \`node scripts/factory-run.mjs\` again; the script puts the answer into the worker's prompt. (If the question was only about running a project command, tell it in the answer that it may run the command as often as it needs.)`);
        }
        if (verdict.kind === 'stop') return stopAndRestart(`Bucket ${id}: ${verdict.reason}`, verdict.details);
        if (entry.fixRounds >= MAX_FIX_ROUNDS) return stopAndRestart(`Bucket ${id}: still failing after ${MAX_FIX_ROUNDS} fix rounds: ${verdict.summary}`, verdict.text);
        entry.fixRounds += 1;
        const failure = await callWorker('fixer', verdict.text);
        if (failure) return stopAndRestart(`Bucket ${id}: ${failure.reason}`, failure.details);
        continue;
      }

      // The review of the staged change by a fresh worker that must not change anything.
      const before = treeFingerprint(root);
      const failure = await callWorker('reviewer', null);
      if (failure) return stop(`Bucket ${id}: ${failure.reason}`, failure.details);
      if (treeFingerprint(root) !== before) return stopAndRestart(`Bucket ${id}: the reviewer changed files or the index; a reviewer must only read. Look at git status before running again.`, lastText);
      const review = parseReview(lastText);
      if (review.blocking === null) return stop(`Bucket ${id}: the reviewer's report has no "Blocking: <number>" line, so it cannot be recorded.`, lastText);
      const findings = writeFactoryText(join(root, FACTORY_DIR, 'review', `${String(id).replace(/[^\w.-]+/g, '-')}-${entry.calls.reviewer}.md`), lastText);
      if (review.blocking > 0 || review.bugs > 0) {
        if (entry.reviewRounds >= MAX_FIX_ROUNDS) return stopAndRestart(`Bucket ${id}: the review still finds problems after ${MAX_FIX_ROUNDS} fix rounds (${review.blocking} blocking, ${review.bugs} [bug]).`, lastText);
        entry.reviewRounds += 1;
        out(`Bucket ${id}: review found ${review.blocking} blocking and ${review.bugs} [bug] finding(s); fix round ${entry.reviewRounds}`);
        const fixed = await callWorker('fixer', `A reviewer read the staged change and found problems (blocking findings and [bug] findings must be fixed; [nit] ones may stay):\n\n${lastText}`);
        if (fixed) return stopAndRestart(`Bucket ${id}: ${fixed.reason}`, fixed.details);
        entry.step = 'verify';
        entry.fixRounds = 0;
        writeState(root, state);
        continue;
      }
      const self = JSON.stringify(workerFor(orchestrator.workers, 'reviewer').command) === JSON.stringify(orchestrator.workers.builder.command);
      entry.review = { findings, self, tool: workerFor(orchestrator.workers, 'reviewer').tool, tree: git(root, ['write-tree']).stdout.trim() };
      const recorded = recordReview(entry.review, '');
      if (recorded.status !== 0) return stop(`Bucket ${id}: the review could not be recorded.`, `${recorded.stdout}${recorded.stderr}`);
      if (self) out(`Bucket ${id}: the reviewer runs the same command as the builder, so the review is recorded as a self-review; a gate that wants an independent review will ask for one at push time.`);
      entry.step = 'commit';
      writeState(root, state);
    }

    // 3. Commit (the plan row and the staging were done before the review).
    if (entry.step === 'commit') {
      const commitEnv = { ...process.env, CHANGELOG_BUMP: env.CHANGELOG_BUMP ?? process.env.CHANGELOG_BUMP ?? 'patch', CHANGELOG_ENTRY: `${env.CHANGELOG_ENTRY ?? process.env.CHANGELOG_ENTRY ?? name} (bucket ${id})` };
      const committed = git(root, ['commit', '--quiet', '-m', `${name} (factory bucket ${id})`, '-m', `Built by the script-driven factory. Handoff: ${handoffRelative.replaceAll('\\', '/')}`], commitEnv);
      if (committed.status !== 0) return stop(`Bucket ${id}: git commit failed (a commit hook refused, or git reported an error).`, `${committed.stdout}${committed.stderr}`);
      // The commit hook may add a changelog line, so the committed tree is not the reviewed one. When that line is the only
      // difference, the same review is recorded for the committed tree (the index now equals HEAD); any other difference gets no record.
      if (reviewing && entry.review?.tree) {
        const committedTree = git(root, ['rev-parse', 'HEAD^{tree}']).stdout.trim();
        const differing = committedTree === entry.review.tree ? [] : git(root, ['diff', '--name-only', entry.review.tree, committedTree]).stdout.split(/\r?\n/).filter(Boolean);
        if (differing.length && differing.every((file) => file === 'CHANGELOG.md')) {
          const again = recordReview(entry.review, ', plus the changelog line the commit hook added');
          if (again.status !== 0) out(`Bucket ${id}: the review of the committed tree could not be recorded: ${again.stderr.trim()}`);
        }
      }
      entry.step = 'done';
      writeState(root, state);
      built.push({ id, name, branch: entry.branch });
      out(`Bucket ${id} ${name}: built and committed on ${entry.branch}`);
    }
  }
  const table = writeUsage();
  if (table) out(`\n${table}`);
  out(`Done: ${built.map((item) => `${item.id} ${item.name}`).join(', ') || 'nothing new'}. Nothing was pushed.`);
  return { status: 'done', built };
}

/**
 * The script's own verdict on a bucket after a worker call: `ok`, `blocked` (the worker asked a question), `fix` (send a
 * fixer the text) or `stop` (nothing a worker can fix).
 */
function assess({ root, handoff, agentsText, baseline }) {
  if (!existsSync(handoff)) return { kind: 'stop', reason: `the worker finished without writing its handoff file (${handoff}).`, details: '' };
  const text = readFileSync(handoff, 'utf8');
  const blocked = text.match(/^Status:\s*blocked:?\s*(.*)$/im);
  if (blocked) return { kind: 'blocked', question: blocked[1].trim() || '(no question given)', details: text };
  const flaws = handoffProblems(text);
  if (flaws.length) return { kind: 'fix', summary: 'the handoff file', text: `The handoff file is not usable:\n${flaws.join('\n')}` };

  const failing = [];
  for (const name of CHECKS) {
    const command = projectCommands(agentsText)[name];
    if (!command) continue;
    const result = spawnSync(command, { cwd: root, shell: true, encoding: 'utf8', timeout: 600000 });
    const exit = result.status ?? 1;
    const before = baseline?.commands?.[name]?.exit ?? 0;
    if (exit !== 0 && before === 0) failing.push({ command, exit, output: `${result.stdout ?? ''}${result.stderr ?? ''}` });
  }
  if (failing.length) {
    const body = failing.map((item) => `$ ${item.command}  (exit ${item.exit})\n${cleanCiLog(item.output, { lines: 40 })}`).join('\n\n');
    return { kind: 'fix', summary: failing.map((item) => item.command).join(', '), text: body };
  }

  // The part of the handoff from "Changed:" up to the next section label.
  const from = text.search(/^Changed:/m);
  const rest = from === -1 ? '' : text.slice(from);
  const next = rest.slice(1).search(/^(Ran|Done when|Notes|Status):/m);
  const listed = (next === -1 ? rest : rest.slice(0, next + 1)).replaceAll('\\', '/');
  const unlisted = changedFiles(root).filter((file) => file !== 'PLAN.md' && !listed.includes(file.replaceAll('\\', '/')));
  // A handoff that leaves out a changed file is a paperwork problem, not a failed build: a fixer corrects the handoff (or undoes a
  // change that should not be there), so the bucket is not built again.
  if (unlisted.length) {
    return {
      kind: 'fix',
      summary: `the handoff does not list ${unlisted.length} changed file${unlisted.length === 1 ? '' : 's'}`,
      text: `The handoff file does not list these changed files:\n${unlisted.map((file) => `- ${file}`).join('\n')}\n\nList each one in a Changed line by its full path from the project folder; a short form such as "en.json, pl.json" does not count. If one of them is a change that should not be there, undo it instead. Then write the handoff file again (the whole report).`,
    };
  }
  return { kind: 'ok' };
}

// ---- Command line ----------------------------------------------------------------------------------------------

/**
 * `--root <dir>` (default: the current folder) and `--local`: run in local mode this once, whatever factory.mode says
 * (the same as FACTORY_MODE=local, without setting a variable, which some permission setups refuse).
 */
export function parseArgs(argv, env = process.env) {
  const at = argv.indexOf('--root');
  const root = at !== -1 && argv[at + 1] ? argv[at + 1] : process.cwd();
  return { root, env: argv.includes('--local') ? { ...env, FACTORY_MODE: 'local' } : env };
}

async function main(argv) {
  const result = await runFactory(parseArgs(argv));
  return result.status === 'done' ? 0 : 1;
}

/** True when started directly, also through a symlink or a short Windows path (see the other shipped scripts). */
function startedDirectly() {
  try {
    return realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (process.argv[1] && startedDirectly()) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

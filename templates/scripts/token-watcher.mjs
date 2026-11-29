// Token watcher: prints (and saves) a small Markdown table of how many model turns and tokens each step of a run used,
// so the pull request can show it. It reads usage numbers only and never prints the content of a transcript.
//
//   node scripts/token-watcher.mjs [--session <id or .jsonl path>] [--current] [--after "<text>"] [--project <dir>] [--no-write]
//
// `--update-pr <number>[,<number>]` (GitHub, needs `gh`) recounts the session named in the markers of that pull request's
// table and replaces only the table in the body; `--dry-run` shows the new body and changes nothing. Run it when the work is
// done: a table written when the PR text was composed does not include the turns that came after.
//
// `--current` counts only the session the command runs in (CLAUDE_CODE_SESSION_ID) and exits with an error and no table
// when there is none, for example in another tool: the pull request text uses it, so it never carries another session's numbers.
//
// Measured: the Claude Code session of this project and its subagents (paid models). Work done by other tools is NOT
// measured here: the table says so. Each tool is read by an adapter that returns rows
// `{ role, tool, side: 'paid' | 'local', turns, fresh, cacheWrite, cacheRead, output, processed, cost }`; the table is
// built from rows only, so another tool needs one adapter and nothing else.
//
// Which session: `--session`; otherwise the current session, named by the CLAUDE_CODE_SESSION_ID that Claude Code sets
// for the commands it runs; otherwise the newest transcript of this project's folder under `~/.claude/projects` (or
// `$CLAUDE_CONFIG_DIR/projects`). In that last case, when another transcript of the same project was active at about the
// same time, a warning says so, because the newest one may not be yours.
// The cost column is "input-token equivalents" with ASSUMED price ratios (cache read 0.1, cache write 1.25, output 5 times a
// fresh input token). It is not money. Local models have no such ratio: their table shows raw counts only.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const RATIO = { fresh: 1, cacheWrite: 1.25, cacheRead: 0.1, output: 5 };
const ACTIVE_WINDOW_MS = 10 * 60 * 1000;

/** The per-turn usage of one transcript (JSON lines). One assistant message written on several lines counts once. */
export function readTurns(text, after = null) {
  const turns = [];
  const seen = new Set();
  let started = after === null;
  for (const line of String(text).split('\n')) {
    if (!line) continue;
    if (!started) {
      if (line.includes(after)) started = true;
      continue;
    }
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const usage = entry?.message?.usage ?? entry?.usage;
    if (!usage) continue;
    const id = entry?.message?.id;
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    turns.push({
      fresh: usage.input_tokens ?? 0,
      cacheWrite: usage.cache_creation_input_tokens ?? 0,
      cacheRead: usage.cache_read_input_tokens ?? 0,
      output: usage.output_tokens ?? 0,
    });
  }
  return turns;
}

/** Totals for a list of turns. */
export function summarize(turns) {
  const sum = (field) => turns.reduce((total, turn) => total + turn[field], 0);
  const prompt = (turn) => turn.fresh + turn.cacheWrite + turn.cacheRead;
  const totals = { fresh: sum('fresh'), cacheWrite: sum('cacheWrite'), cacheRead: sum('cacheRead'), output: sum('output') };
  return {
    turns: turns.length,
    first: turns.length ? prompt(turns[0]) : 0,
    last: turns.length ? prompt(turns[turns.length - 1]) : 0,
    ...totals,
    processed: totals.fresh + totals.cacheWrite + totals.cacheRead + totals.output,
    cost: Math.round(Object.entries(RATIO).reduce((acc, [kind, ratio]) => acc + totals[kind] * ratio, 0)),
  };
}

// ---- Finding the session ---------------------------------------------------------------------------------------

/** The folder name Claude Code uses for a project: every character that is not a letter or digit becomes `-`. */
export function projectFolderName(projectPath) {
  return String(projectPath).replace(/[^A-Za-z0-9]/g, '-');
}

/** Where Claude Code keeps its sessions. */
export function projectsDir(env = process.env, home = homedir()) {
  return join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'projects');
}

/**
 * The transcript to read: the one asked for, or the newest of the project. `{ transcript, warning, reason }`: `transcript`
 * is null when nothing was found and `reason` says why; `warning` is set when another session was active at about the
 * same time as the newest one.
 */
export function findSession({ project, projects, session = null, current = false, env = process.env }) {
  const wanted = projectFolderName(project);
  let folder = join(projects, wanted);
  if (!existsSync(folder) && existsSync(projects)) {
    const same = readdirSync(projects).find((name) => name.toLowerCase() === wanted.toLowerCase());
    if (same) folder = join(projects, same);
  }
  if (session) {
    const direct = session.endsWith('.jsonl') || /[\\/]/.test(session) ? resolve(session) : join(folder, `${session}.jsonl`);
    if (existsSync(direct)) return { transcript: direct, warning: null, reason: null };
    return { transcript: null, warning: null, reason: `No transcript found for --session ${session}.` };
  }
  // Claude Code gives the commands a session runs its own session id: that is the current session, no guessing.
  const own = env.CLAUDE_CODE_SESSION_ID ? join(folder, `${env.CLAUDE_CODE_SESSION_ID}.jsonl`) : null;
  if (own && existsSync(own)) return { transcript: own, warning: null, reason: null };
  // `current` never falls back to another session: a pull request must not carry someone else's numbers.
  if (current) return { transcript: null, warning: null, reason: 'This is not a Claude Code session of this project, so there is no current session to count.' };
  if (!existsSync(folder)) {
    return { transcript: null, warning: null, reason: `No Claude Code sessions found for ${project} under ${projects}. Pass --session <id or .jsonl path>.` };
  }
  const files = readdirSync(folder)
    .filter((name) => name.endsWith('.jsonl'))
    .map((name) => ({ path: join(folder, name), time: statSync(join(folder, name)).mtimeMs }))
    .sort((a, b) => b.time - a.time);
  if (files.length === 0) return { transcript: null, warning: null, reason: `The session folder ${folder} has no transcripts. Pass --session <id or .jsonl path>.` };
  const [newest, ...others] = files;
  const concurrent = others.filter((file) => file.time >= newest.time - ACTIVE_WINDOW_MS);
  const warning = concurrent.length
    ? `Warning: another session of this project was active at about the same time (${concurrent.length}). Using the newest, ${basename(newest.path)}. If that is not yours, pass --session <id or .jsonl path>.`
    : null;
  return { transcript: newest.path, warning, reason: null };
}

// ---- Adapters: one per tool, each returns rows -----------------------------------------------------------------

/** Claude Code: the session transcript and every subagent next to it. Paid models. */
export const claudeCodeAdapter = {
  id: 'claude-code',
  label: 'Claude Code',
  side: 'paid',
  collect({ transcript, after = null }) {
    if (!transcript) return [];
    const folder = transcript.endsWith('.jsonl') ? transcript.slice(0, -'.jsonl'.length) : transcript;
    const file = `${folder}.jsonl`;
    const row = (role, turns) => ({ role, tool: 'claude-code', side: 'paid', ...summarize(turns) });
    const rows = [];
    if (existsSync(file)) rows.push(row('orchestrator', readTurns(readFileSync(file, 'utf8'), after)));
    const subagents = join(folder, 'subagents');
    if (existsSync(subagents)) {
      for (const name of readdirSync(subagents).filter((entry) => /^agent-.*\.jsonl$/.test(entry)).sort()) {
        let meta = {};
        try {
          meta = JSON.parse(readFileSync(join(subagents, name.replace(/\.jsonl$/, '.meta.json')), 'utf8'));
        } catch {
          // No meta file: the role is unknown.
        }
        rows.push(row(String(meta.agentType ?? 'subagent'), readTurns(readFileSync(join(subagents, name), 'utf8'))));
      }
    }
    return rows;
  },
};

/** The rows of every adapter, in order. */
export function buildRows(adapters, context) {
  return adapters.flatMap((adapter) => adapter.collect(context));
}

// ---- The table -------------------------------------------------------------------------------------------------

const n = (value) => Number(value).toLocaleString('en-US');
const TITLES = { paid: 'Paid models', local: 'Local models' };
const TOOL_LABELS = { 'claude-code': 'Claude Code' };

/** Rows of one role and side added into one line. */
function byRole(rows) {
  const map = new Map();
  for (const row of rows) {
    const line = map.get(row.role) ?? { role: row.role, runs: 0, turns: 0, input: 0, output: 0, cost: 0 };
    line.runs += 1;
    line.turns += row.turns;
    line.input += row.fresh + row.cacheWrite + row.cacheRead;
    line.output += row.output;
    line.cost += row.cost;
    map.set(row.role, line);
  }
  return [...map.values()];
}

const START = 'token-usage:start';
const END = 'token-usage:end';

/**
 * The Markdown block for a pull request: one small table per side (paid, local), a line per step. It sits between two
 * invisible comments that name the session and the run marker, so the table can be refreshed later from any terminal.
 */
export function renderTable(rows, { now = new Date(), after = null, session = null } = {}) {
  const tools = [...new Set(rows.map((row) => TOOL_LABELS[row.tool] ?? row.tool))];
  const attributes = [session ? ` session=${session}` : '', after !== null ? ` after=${encodeURIComponent(after)}` : ''].join('');
  const lines = ['## Token usage', `<!-- ${START}${attributes} -->`];
  // The marker text comes from a person or a transcript: show only safe characters so it cannot add markup to a pull request.
  const safe = (text) => String(text).replace(/[^\w .\/:@#-]/g, '?').slice(0, 60);
  const scope = after === null ? 'the whole session, including any planning before the run' : `what came after the message containing "${safe(after)}"`;
  lines.push(
    '',
    `_Measured: ${tools.length ? tools.join(', ') : 'nothing'}. The main session line covers ${scope}. Counted up to ${now.toISOString()}; later turns are not included. ` +
      'Work done by other tools is not measured._',
  );
  for (const side of ['paid', 'local']) {
    const sideRows = rows.filter((row) => row.side === side);
    if (sideRows.length === 0) continue;
    const paid = side === 'paid';
    lines.push('', `### ${TITLES[side]}`, '');
    lines.push(`| Step | Runs | Turns | Input tokens (incl. cached) | Output tokens |${paid ? ' Equivalent |' : ''}`,`|---|---|---|---|---|${paid ? '---|' : ''}`);
    const steps = byRole(sideRows);
    for (const step of steps) lines.push(`| ${step.role} | ${step.runs} | ${step.turns} | ${n(step.input)} | ${n(step.output)} |${paid ? ` ${n(step.cost)} |` : ''}`);
    const total = (field) => steps.reduce((acc, step) => acc + step[field], 0);
    lines.push(`| **Total** | ${total('runs')} | ${total('turns')} | ${n(total('input'))} | ${n(total('output'))} |${paid ? ` ${n(total('cost'))} |` : ''}`);
  }
  if (rows.some((row) => row.side === 'paid')) {
    lines.push('', '_Equivalent = input-token equivalents with assumed price ratios (cache read 0.1, cache write 1.25, output 5). Not money. One run is one sample._');
  }
  lines.push(`<!-- ${END} -->`);
  return lines.join('\n');
}

/** The markers of a table in a pull request body: `{ session, after }`, or null when there are none. */
export function parseMarkers(body) {
  const match = new RegExp(`<!-- ${START}([^>]*?) -->`).exec(String(body));
  if (!match) return null;
  const attribute = (name) => new RegExp(`(?:^| )${name}=(\\S+)`).exec(match[1])?.[1] ?? null;
  const after = attribute('after');
  return { session: attribute('session'), after: after === null ? null : decodeURIComponent(after) };
}

/**
 * The body with the table between the markers replaced by `block` (a fresh `renderTable` result). Every other byte stays.
 * A body without markers gets the whole block appended once; refreshing it later replaces that block.
 */
export function replaceSection(body, block) {
  const text = String(body);
  const open = new RegExp(`<!-- ${START}[^>]*? -->`).exec(text);
  const closeAt = open ? text.indexOf(`<!-- ${END} -->`, open.index) : -1;
  if (open && closeAt !== -1) return text.slice(0, open.index) + block.slice(block.indexOf('<!-- ' + START)) + text.slice(closeAt + `<!-- ${END} -->`.length);
  return `${text.replace(/\s+$/, '')}\n\n${block}\n`;
}

// ---- Refreshing the table in a pull request (GitHub) ---------------------------------------------------------------

const runCommand = (command, args) => {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.error) return { status: 1, stdout: '', stderr: result.error.message };
  return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
};

/**
 * Recounts the session named in the pull request's markers and replaces the table in the body with `gh pr edit`.
 * Only the text between the markers changes. Nothing is changed with `dryRun`. `run(command, args)` is the process runner.
 */
export function updatePullRequest({ number, project, projects, run = runCommand, dryRun = false, now = new Date(), env = process.env }) {
  if (!/^\d+$/.test(String(number))) return { ok: false, message: `"${number}" is not a pull request number.` };
  const view = run('gh', ['pr', 'view', String(number), '--json', 'body', '--jq', '.body']);
  if (view.status !== 0) return { ok: false, message: `Could not read pull request #${number}: ${String(view.stderr).trim() || 'gh failed'}` };
  const body = String(view.stdout).replace(/\r?\n$/, '');
  const marked = parseMarkers(body);
  const found = findSession({ project, projects, session: marked?.session ?? null, current: !marked?.session, env });
  if (!found.transcript) return { ok: false, message: `Pull request #${number}: ${found.reason}` };
  const after = marked?.after ?? null;
  const rows = buildRows([claudeCodeAdapter], { transcript: found.transcript, after });
  if (rows.length === 0) return { ok: false, message: `Pull request #${number}: nothing to count in ${found.transcript}.` };
  const next = replaceSection(body, renderTable(rows, { now, after, session: basename(found.transcript, '.jsonl') }));
  if (dryRun) return { ok: true, body: next, dryRun: true };
  const folder = mkdtempSync(join(tmpdir(), 'token-watcher-'));
  try {
    const file = join(folder, 'body.md');
    writeFileSync(file, `${next}\n`);
    const edit = run('gh', ['pr', 'edit', String(number), '--body-file', file]);
    if (edit.status !== 0) return { ok: false, message: `Could not update pull request #${number}: ${String(edit.stderr).trim() || 'gh failed'}` };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  return { ok: true, body: next, dryRun: false };
}

// ---- Command line ------------------------------------------------------------------------------------------------

function main(argv) {
  const args = [...argv];
  const take = (flag) => {
    const at = args.indexOf(flag);
    if (at === -1) return null;
    const [, value] = args.splice(at, 2);
    return value ?? null;
  };
  const flag = (name) => {
    const at = args.indexOf(name);
    if (at === -1) return false;
    args.splice(at, 1);
    return true;
  };
  const after = take('--after');
  const session = take('--session');
  const project = resolve(take('--project') ?? process.cwd());
  const projects = take('--projects') ?? projectsDir();
  const noWrite = flag('--no-write');
  const current = flag('--current');
  const dryRun = flag('--dry-run');
  const updating = args.includes('--update-pr');
  const numbers = updating ? String(take('--update-pr') ?? '').split(',') : [];
  if (updating && !numbers.every((value) => /^\d+$/.test(value))) {
    console.error('--update-pr needs a pull request number, or several separated by commas (for example --update-pr 12,13).');
    return 2;
  }
  if (args.length) {
    console.error('usage: node scripts/token-watcher.mjs [--session <id or .jsonl path>] [--current] [--after "<text>"] [--project <dir>] [--no-write]\n       node scripts/token-watcher.mjs --update-pr <number>[,<number>...] [--dry-run]   (GitHub: refreshes the table in the pull request body)');
    return 2;
  }
  if (updating) {
    let failed = false;
    for (const number of numbers) {
      const result = updatePullRequest({ number, project, projects, dryRun });
      if (!result.ok) {
        failed = true;
        console.error(result.message);
      } else if (result.dryRun) {
        console.log(`--- pull request #${number}: the body it would get ---\n${result.body}`);
      } else {
        console.log(`Updated the token table in pull request #${number}.`);
      }
    }
    return failed ? 1 : 0;
  }
  const found = findSession({ project, projects, session, current });
  if (!found.transcript) {
    console.error(found.reason);
    return 1;
  }
  if (found.warning) console.error(found.warning);
  const rows = buildRows([claudeCodeAdapter], { transcript: found.transcript, after });
  if (rows.length === 0) {
    console.error(`Nothing to count in ${found.transcript}. Pass --session <id or .jsonl path> for another session.`);
    return 1;
  }
  const table = renderTable(rows, { after, session: basename(found.transcript, '.jsonl') });
  console.log(table);
  if (!noWrite) {
    const out = isAbsolute(project) ? join(project, '.claude', 'factory', 'token-usage.md') : resolve(project, '.claude', 'factory', 'token-usage.md');
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, table + '\n');
  }
  return 0;
}

/** True when started directly, also through a symlink or a short Windows path (see the other shipped scripts). */
function startedDirectly() {
  try {
    return realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (process.argv[1] && startedDirectly()) process.exit(main(process.argv.slice(2)));

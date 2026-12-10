#!/usr/bin/env node
// Writes the workers of the script-driven factory into .claude/orchestrator.json: which tool and model build, review and
// supervise. Setup asks those questions and runs this; run it again to change the answer.
//
//   node scripts/factory-workers.mjs --builder opencode:<provider>/<model> [--reviewer <worker>] [--fixer <worker>]
//        [--supervisor <worker>] [--autonomy full|off] [--paid <role,...>] [--allow-paid <role,...>]
//        [--opencode-program <path>] [--opencode-config <path>] [--claude-program <path>] [--replace] [--dry-run] [--root <dir>]
//
// A <worker> is `claude`, `claude:<model>` or `opencode:<provider>/<model>`. A Claude worker is paid; an OpenCode worker is
// local unless --paid names its role. Without --reviewer the reviewer is set up like the builder (a self-review). Without
// --fixer or --supervisor the factory uses the builder for those. An existing file is changed only with --replace: its
// other settings are kept and the old file is saved beside it as orchestrator.json.bak. Other tools: write the file by hand.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { localRunProblems } from './tool-adapters.mjs';

export const ROLES = ['builder', 'reviewer', 'fixer', 'supervisor'];
const PROMPT = 'Read the file {prompt_file} completely and do exactly what it says. It is your whole task.';
const SECONDS = { claude: { builder: 1800, reviewer: 900, fixer: 1800, supervisor: 900 }, opencode: { builder: 5400, reviewer: 5400, fixer: 5400, supervisor: 1800 } };
const WRITE_TOOLS = 'Bash(git *) Bash(node *) Bash(npm *) Bash(npx *) Read Write Edit MultiEdit Glob Grep';
// Only the roles that write code read the web (current library documentation).
const WEB_TOOLS = 'WebFetch WebSearch';
const READ_TOOLS ='Bash(git *) Bash(npm run *) Bash(npm test) Bash(npm test *) Read Glob Grep';

/** The usual place of the program, or its name when it has to be found on the PATH. */
export function openCodeProgram(env = process.env, exists = existsSync) {
  const installed = env.APPDATA ? join(env.APPDATA, 'npm', 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe') : '';
  return installed && exists(installed) ? installed : 'opencode';
}

/** One worker entry from its text (`claude`, `claude:<model>`, `opencode:<provider>/<model>`), or `{ problem }`. */
export function workerFrom(text, role, { paid = false, openCode, openCodeConfig, claude = 'claude' } = {}) {
  const at = String(text).indexOf(':');
  const tool = at < 0 ? String(text) : String(text).slice(0, at);
  const model = at < 0 ? '' : String(text).slice(at + 1);
  if (tool === 'claude') {
    const reviewing = role === 'reviewer';
    const command = [claude, '-p', PROMPT, '--output-format', 'stream-json', '--verbose', '--no-session-persistence', ...(reviewing ? [] : ['--permission-mode', 'acceptEdits']), '--max-budget-usd', reviewing ? '0.4' : '1.2', '--allowedTools', reviewing ? READ_TOOLS : ['builder', 'fixer'].includes(role) ? `${WRITE_TOOLS} ${WEB_TOOLS}` : WRITE_TOOLS];
    return { tool: 'claude', side: 'paid', timeoutSeconds: SECONDS.claude[role], command, ...(model ? { cleanStart: { model } } : {}) };
  }
  if (tool === 'opencode') {
    if (!/^[^/\s]+\/\S+$/.test(model)) return { problem: `${role}: an OpenCode worker needs its model, like opencode:<provider>/<model> (opencode models lists them).` };
    const env = { ...(openCodeConfig ? { OPENCODE_CONFIG: openCodeConfig } : {}), OPENCODE_CONFIG_CONTENT: JSON.stringify({ model, small_model: model }) };
    return { tool: 'opencode', side: paid ? 'paid' : 'local', timeoutSeconds: SECONDS.opencode[role], env, command: [openCode ?? openCodeProgram(), 'run', '--standalone', '--auto', '--format', 'json', '-m', model, PROMPT] };
  }
  return { problem: `${role}: "${tool}" is not a tool this script can set up. Use claude or opencode:<provider>/<model>, or write the worker into .claude/orchestrator.json by hand.` };
}

export function parseArgs(argv) {
  const args = { root: process.cwd(), workers: {}, paid: [], allowPaid: [], replace: false, dryRun: false, problems: [] };
  const list = (text) => String(text ?? '').split(',').map((item) => item.trim()).filter(Boolean);
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = () => argv[(index += 1)];
    if (ROLES.includes(flag.slice(2)) && flag.startsWith('--')) args.workers[flag.slice(2)] = value();
    else if (flag === '--root') args.root = resolve(value());
    else if (flag === '--autonomy') args.autonomy = value();
    else if (flag === '--paid') args.paid = list(value());
    else if (flag === '--allow-paid') args.allowPaid = list(value());
    else if (flag === '--opencode-program') args.openCode = value();
    else if (flag === '--opencode-config') args.openCodeConfig = value();
    else if (flag === '--claude-program') args.claude = value();
    else if (flag === '--replace') args.replace = true;
    else if (flag === '--dry-run') args.dryRun = true;
    else args.problems.push(`unknown option ${flag}`);
  }
  return args;
}

/** Writes the file: `{ ok, problems, notes, config }`. Nothing is written when there is a problem or with `dryRun`. */
export function setWorkers({ root, workers = {}, autonomy, paid = [], allowPaid = [], openCode, openCodeConfig, claude, replace = false, dryRun = false, problems: given = [] }) {
  const problems = [...given];
  if (!workers.builder) problems.push('--builder is required.');
  if (autonomy !== undefined && !['full', 'off'].includes(autonomy)) problems.push('--autonomy is full or off.');
  for (const role of [...paid, ...allowPaid]) if (!ROLES.includes(role)) problems.push(`"${role}" is not a role (${ROLES.join(', ')}).`);
  const file = join(root, '.claude', 'orchestrator.json');
  let current = null;
  if (existsSync(file)) {
    try {
      current = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      problems.push('.claude/orchestrator.json is not valid JSON. Correct or move it first.');
    }
    if (!replace && !dryRun) problems.push('.claude/orchestrator.json exists. Add --replace to change its workers (the old file is kept as orchestrator.json.bak).');
  }
  const wanted = { ...workers, ...(workers.builder && !workers.reviewer ? { reviewer: workers.builder } : {}) };
  const built = {};
  for (const role of ROLES) {
    if (!wanted[role]) continue;
    const worker = workerFrom(wanted[role], role, { paid: paid.includes(role), openCode, openCodeConfig, claude });
    if (worker.problem) problems.push(worker.problem);
    else built[role] = worker;
  }
  if (problems.length) return { ok: false, problems, notes: [], config: null };

  const { _comment, workers: old, allowPaidWorkers, ...kept } = current ?? { limits: { maxAttempts: 2, maxOutputChars: 20000000 } };
  const config = {
    _comment: 'Workers of the script-driven factory, written by node scripts/factory-workers.mjs. It is your file.',
    ...kept,
    ...(autonomy ? { autonomy } : {}),
    ...(allowPaid.length ? { allowPaidWorkers: allowPaid } : {}),
    workers: built,
  };
  const notes = Object.entries(built).map(([role, worker]) => `${role}: ${wanted[role]} (${worker.side})`);
  if (!workers.reviewer) notes.push('The reviewer is set up like the builder, so its review is a self-review.');
  for (const role of ['fixer', 'supervisor']) if (!built[role]) notes.push(`No ${role} worker of its own: the factory uses the builder for it.`);
  const local = localRunProblems(config);
  const anyLocal = Object.values(built).some((worker) => worker.side === 'local');
  if (anyLocal) notes.push(...local.problems.map((problem) => `A local run would refuse to start: ${problem}`), ...local.notes);
  if (!dryRun) {
    mkdirSync(join(root, '.claude'), { recursive: true });
    if (current) copyFileSync(file, `${file}.bak`);
    writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
    notes.push(`Written: .claude/orchestrator.json${current ? ' (the old file is .claude/orchestrator.json.bak)' : ''}.`);
  }
  return { ok: true, problems: [], notes, config };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const result = setWorkers(args);
  for (const problem of result.problems) console.log(`problem: ${problem}`);
  for (const note of result.notes) console.log(note);
  if (result.ok && args.dryRun) console.log(JSON.stringify(result.config, null, 2));
  process.exit(result.ok ? 0 : 1);
}

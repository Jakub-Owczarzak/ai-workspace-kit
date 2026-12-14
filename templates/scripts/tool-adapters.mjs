// What each agent tool can do for the script-driven factory (scripts/factory-run.mjs), one adapter per tool. Everything the
// factory does differently for one tool belongs here, and what a tool cannot do is said in words at the start of a run:
// nothing is switched off without a line about it. A tool without an adapter runs with the `other` one.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** `claude`, `opencode` or `other`, from the worker's `tool` or the name of the program it starts. */
export function toolKind(worker) {
  const tool = String(worker?.tool ?? '').toLowerCase();
  const program = String(worker?.command?.[0] ?? '').split(/[\\/]/).pop().toLowerCase();
  if (tool === 'claude' || /^claude(\.exe|\.cmd)?$/.test(program)) return 'claude';
  if (/opencode/.test(`${tool} ${program}`)) return 'opencode';
  return 'other';
}

/** True when a worker runs on this machine's model: what its "side" says, and without one, OpenCode is taken as local. */
export function isLocalWorker(worker) {
  return worker?.side ? worker.side === 'local' : toolKind(worker) === 'opencode';
}

/**
 * The config of a run that stays on this machine (`--all-local`, what the local driver skill starts): every paid worker takes
 * the local builder's place (or another local worker's), and a paid escalation worker is left out. The file is not changed.
 * Returns `{ config, moved }`; with no local worker the config stays as it is, and localRunProblems says so.
 */
export function onLocalWorkers(config) {
  const workers = config?.workers ?? {};
  const isWorker = (worker) => Boolean(worker?.command);
  const local = [workers.builder, ...Object.values(workers)].find((worker) => isWorker(worker) && isLocalWorker(worker));
  if (!local) return { config, moved: [] };
  const moved = Object.keys(workers).filter((role) => isWorker(workers[role]) && !isLocalWorker(workers[role]));
  const replaced = Object.entries(workers)
    .filter(([role]) => !(role === 'escalation' && moved.includes(role)))
    .map(([role, worker]) => [role, moved.includes(role) ? { ...local } : worker]);
  return { config: { ...config, workers: Object.fromEntries(replaced) }, moved };
}

/**
 * What stands in the way of a run meant for local models, from `.claude/orchestrator.json`: `{ problems, notes }`. At least
 * one worker must be local, and each paid one is a problem unless its role is named in "allowPaidWorkers" there. A role
 * without a worker of its own uses another one's, so only the configured workers are looked at.
 */
export function localRunProblems(config) {
  const entries = Object.entries(config?.workers ?? {});
  const paid = entries.filter(([, worker]) => !isLocalWorker(worker));
  const named = ([role, worker]) => `${role} (${worker?.tool ?? worker?.command?.[0] ?? 'unknown'})`;
  const how = 'Set them with node scripts/factory-workers.mjs';
  if (paid.length === entries.length) {
    return { problems: [`This is a local run, but no worker in .claude/orchestrator.json is local: ${paid.map(named).join(', ') || 'no workers are set'}. ${how}.`], notes: [] };
  }
  const allowed = Array.isArray(config?.allowPaidWorkers) ? config.allowPaidWorkers : [];
  return {
    problems: paid.filter(([role]) => !allowed.includes(role)).map((entry) => `This is a local run, but the ${entry[0]} worker (${entry[1]?.tool ?? 'unknown'}) is paid. ${how}, or, if you want to pay for this one, add "${entry[0]}" to "allowPaidWorkers" in .claude/orchestrator.json.`),
    notes: paid.filter(([role]) => allowed.includes(role)).map((entry) => `The ${named(entry)} worker is paid, and "allowPaidWorkers" allows it.`),
  };
}

const number = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);

/** OpenCode's `--format json`: one event per line; each model turn ends with a `step_finish` that carries its tokens. */
export function parseOpenCodeEvents(output) {
  const events = [];
  for (const line of String(output ?? '').split(/\r?\n/)) {
    if (!line.startsWith('{')) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // A line that is not an event (a warning, a broken line) is skipped.
    }
  }
  const finishes = events.filter((event) => event?.type === 'step_finish' && event.part?.tokens);
  if (!finishes.length) return null;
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

/** The worker with one more remote MCP server in the inline OpenCode config (which Unsloth's own settings leave alone). */
function openCodeWithMcp(worker, name, url) {
  let content = {};
  try {
    content = JSON.parse(worker.env?.OPENCODE_CONFIG_CONTENT ?? '{}');
  } catch {
    // An unreadable setting is replaced: the call needs the server.
  }
  content.mcp = { ...(content.mcp ?? {}), servers: { ...(content.mcp?.servers ?? {}), [name]: { type: 'remote', url } } };
  return { ...worker, env: { ...worker.env, OPENCODE_CONFIG_CONTENT: JSON.stringify(content) } };
}

/** The Claude worker with one more server in its clean-start MCP file. Without a clean start it keeps the user's own servers. */
function claudeWithMcp(worker, name, url) {
  if (worker.cleanStart === false) return worker;
  const options = worker.cleanStart && typeof worker.cleanStart === 'object' ? worker.cleanStart : {};
  return { ...worker, cleanStart: { ...options, mcp: { ...(options.mcp ?? {}), [name]: { type: 'http', url } } } };
}

/**
 * How an OpenCode worker is started: `{ command, env, override, files, notes, applied }`. `override` wins over the worker's
 * own `env`, because it is that env's inline config with rules added. Every worker is refused the question tool (nobody can
 * answer an unattended run), and a read-only role loses the edit tools and subagents. These are not switched off by
 * `"cleanStart": false`, which only keeps your own Claude Code skills and instructions loaded. They are also kept loaded when
 * the project's skills are only in .claude/skills, which the same setting would hide. Rules later in the list win.
 */
export function openCodeStart(worker, readOnly, { root = process.cwd(), env = process.env } = {}) {
  const notes = [];
  const given = worker.env?.OPENCODE_CONFIG_CONTENT ?? env.OPENCODE_CONFIG_CONTENT;
  let content = {};
  try {
    content = JSON.parse(given ?? '{}');
  } catch {
    notes.push('OPENCODE_CONFIG_CONTENT was not valid JSON and was replaced');
  }
  const deny = (action) => ({ action, resource: '*', effect: 'deny' });
  // A local writer gets no subagents unless its worker says `"subagents": true`: the subagents of one builder share the model
  // server's one memory pool, and four of them in a row made the server drop requests and re-read the whole prompt (the Qwen4 run).
  const noSubagents = readOnly || (worker.side === 'local' && worker.subagents !== true);
  const rules = [deny('question'), ...(readOnly ? [deny('edit')] : []), ...(noSubagents ? [deny('subagent')] : [])];
  content.permissions = [...(Array.isArray(content.permissions) ? content.permissions : []), ...rules];
  notes.push(readOnly ? 'no questions, no edit tools and no subagents (the shell can still write; a changed file stops the run)' : noSubagents ? 'no questions and no subagents (a local model server shares one memory pool between them; set "subagents": true on the worker to allow them)' : 'no questions');
  const added = {};
  if (worker.cleanStart !== false && worker.env?.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS === undefined) {
    if (existsSync(join(root, '.claude', 'skills')) && !existsSync(join(root, '.agents', 'skills'))) {
      notes.push('your own skills are still loaded: this project has skills only in .claude/skills (run the kit\'s apply so they are in .agents/skills too)');
    } else {
      added.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS = '1';
      notes.push('your Claude Code skills are skipped');
    }
  }
  return { command: worker.command, env: added, override: { OPENCODE_CONFIG_CONTENT: JSON.stringify(content) }, files: {}, notes, applied: true };
}

// What the factory can ask of a tool, in the words a run uses for the ones a tool does not give.
export const FEATURES = {
  cleanStart: 'a full clean start (some of your own settings, instructions or MCP servers are still loaded)',
  readOnlyReview: 'a reviewer that cannot write by any route (a changed file stops the run)',
  autonomy: '"autonomy": "full" (set the tool\'s own permissions in its command or config)',
  callBudget: 'a money cap per call (only the time limit holds)',
  cost: 'a reported cost (the run budget in dollars cannot count these calls)',
  usage: 'token usage (shown as not measured)',
  startTokens: 'the warning about a large starting context',
  sourcesMcp: 'a design server given by the script (save the design sources before the run)',
};

const ADAPTERS = {
  claude: { has: ['cleanStart', 'readOnlyReview', 'autonomy', 'callBudget', 'cost', 'usage', 'startTokens', 'sourcesMcp'], withMcp: claudeWithMcp },
  opencode: { has: ['usage', 'sourcesMcp'], withMcp: openCodeWithMcp },
  other: { has: [], withMcp: (worker) => worker },
};

/** The adapter of a worker: `{ kind, supports(feature), withMcp(worker, name, url) }`. */
export function adapterFor(worker) {
  const kind = toolKind(worker);
  const adapter = ADAPTERS[kind];
  return { kind, supports: (feature) => adapter.has.includes(feature), withMcp: adapter.withMcp };
}

// The features a role has no use for.
const NOT_ASKED = { reviewer: ['autonomy', 'sourcesMcp'], builder: ['readOnlyReview', 'sourcesMcp'], sources: ['readOnlyReview', 'autonomy'] };

/** The features a role asks for that its worker's tool does not give, as keys of FEATURES. */
export function missingFeatures(worker, role) {
  const adapter = adapterFor(worker);
  const skipped = NOT_ASKED[role] ?? ['readOnlyReview', 'sourcesMcp'];
  return Object.keys(FEATURES).filter((feature) => !skipped.includes(feature) && !adapter.supports(feature));
}

/** One line per configured role whose tool lacks something, for the start of a run. */
export function featureNotices(workers) {
  return Object.entries(workers ?? {}).flatMap(([role, worker]) => {
    const missing = missingFeatures(worker, role);
    // Without a worker of its own, the design sources are read by the builder.
    if (role === 'builder' && !workers.sources && !adapterFor(worker).supports('sourcesMcp')) missing.push('sourcesMcp');
    return missing.length ? [`Not available for the ${role} worker (${worker.tool}): ${missing.map((feature) => FEATURES[feature]).join('; ')}.`] : [];
  });
}

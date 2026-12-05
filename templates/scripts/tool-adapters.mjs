// What each agent tool can do for the script-driven factory (scripts/factory-run.mjs), one adapter per tool. Everything the
// factory does differently for one tool belongs here, and what a tool cannot do is said in words at the start of a run:
// nothing is switched off without a line about it. A tool without an adapter runs with the `other` one.

/** `claude`, `opencode` or `other`, from the worker's `tool` or the name of the program it starts. */
export function toolKind(worker) {
  const tool = String(worker?.tool ?? '').toLowerCase();
  const program = String(worker?.command?.[0] ?? '').split(/[\\/]/).pop().toLowerCase();
  if (tool === 'claude' || /^claude(\.exe|\.cmd)?$/.test(program)) return 'claude';
  if (/opencode/.test(`${tool} ${program}`)) return 'opencode';
  return 'other';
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

// What the factory can ask of a tool, in the words a run uses for the ones a tool does not give.
export const FEATURES = {
  cleanStart: 'a clean start (your own settings, instructions, skills and MCP servers are still loaded)',
  readOnlyReview: 'a reviewer that cannot write (it is only told not to; a changed file stops the run)',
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

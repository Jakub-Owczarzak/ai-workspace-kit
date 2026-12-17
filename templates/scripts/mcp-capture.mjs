#!/usr/bin/env node
// Raw results of MCP calls, captured by the script and not by the model.
//
// Why this exists: the numbers of a design (or any other source) must reach the builders exactly as the server returned
// them. A model that fetches them and then writes them out in its own words can drop a digit or read a percent as pixels.
// Here the model only makes the calls; the script saves what the server returned, checks that it is whole, and keeps it as
// a file the builders read.
//
// The plan's sources live in .claude/sources.json:
//   { "sources": [ { "name": "figma", "url": "https://mcp.figma.com/mcp",
//       "instructions": "Call create_session first and pass its sessionId to every file tool.",
//       "calls": [ { "tool": "get_metadata", "args": { "fileKey": "...", "nodeId": "72:19984" }, "file": "mobile-light.txt" } ] } ] }
//
// Works with any worker that can use MCP: Claude Code (headless, stream-json) and OpenCode (run --format json).
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';

export const SOURCES_FILE = join('.claude', 'sources.json');
export const CAPTURE_DIR = join('.claude', 'factory', 'sources');
export const SAVED_DIR = join('design', 'sources');
export const MAX_TRIES = 2;
// A design node the server calls too large comes back as an outline only. The script then asks for its children one by one:
// at most this many levels down, and at most this many extra calls for one source.
export const MAX_DEPTH = 6;
export const MAX_FOLLOW_UPS = 100;

const NAME = /^[a-z0-9][a-z0-9-]*$/;
const TOOL = /^[A-Za-z][A-Za-z0-9_]*$/;
const FILE = /^[\w.-]+$/;

/** The sources the project declares. Returns { sources, problems }; a project without the file has none. */
export function loadSources(root) {
  const path = join(root, SOURCES_FILE);
  if (!existsSync(path)) return { sources: [], problems: [] };
  let data;
  try {
    data = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    return { sources: [], problems: [`${SOURCES_FILE} is not valid JSON (${error.message}).`] };
  }
  const problems = [];
  const list = Array.isArray(data?.sources) ? data.sources : null;
  if (!list) return { sources: [], problems: [`${SOURCES_FILE} needs a "sources" list.`] };
  const seen = new Set();
  const sources = list.map((source, index) => {
    const label = `${SOURCES_FILE}: source ${index + 1}`;
    if (!NAME.test(source?.name ?? '')) problems.push(`${label} needs a "name" of lower-case letters, digits and dashes.`);
    if (seen.has(source?.name)) problems.push(`${label}: the name "${source.name}" is used twice.`);
    seen.add(source?.name);
    if (!/^https?:\/\//.test(source?.url ?? '')) problems.push(`${label} (${source?.name}) needs an "url" of the MCP server (https://...).`);
    // `server`: the name the MCP server is known by (its login is kept under that name). Optional: it is the source's name unless given,
    // so captures can be saved in a folder of their own while a server that is already logged in keeps its name.
    if (source?.server !== undefined && !NAME.test(source.server)) problems.push(`${label} (${source?.name}): "server" must be lower-case letters, digits and dashes (the name the MCP server is logged in under).`);
    const calls = Array.isArray(source?.calls) ? source.calls : [];
    if (!calls.length) problems.push(`${label} (${source?.name}) needs at least one call.`);
    const files = new Set();
    const normalized = calls.map((call, position) => {
      if (!TOOL.test(call?.tool ?? '')) problems.push(`${label} (${source?.name}), call ${position + 1}: "tool" must be the name of an MCP tool.`);
      if (call?.args !== undefined && (typeof call.args !== 'object' || Array.isArray(call.args) || call.args === null)) problems.push(`${label} (${source?.name}), call ${position + 1}: "args" must be an object.`);
      const file = call?.file ?? `${call?.tool}-${position + 1}.txt`;
      if (!FILE.test(file)) problems.push(`${label} (${source?.name}), call ${position + 1}: "file" must be a plain file name.`);
      if (files.has(file)) problems.push(`${label} (${source?.name}): the file name ${file} is used twice.`);
      files.add(file);
      return { tool: call?.tool, args: call?.args ?? {}, file };
    });
    return { name: source?.name, ...(source?.server ? { server: source.server } : {}), url: source?.url, instructions: source?.instructions ?? '', calls: normalized };
  });
  return { sources, problems };
}

/** The prompt of one retrieval worker: one call, and only the raw result matters. `flavor` is 'claude', 'opencode' or 'other'. */
export function retrievalPrompt({ source, call, flavor }) {
  const args = JSON.stringify(call.args);
  const server = source.server ?? source.name;
  const notes = source.instructions ? `Server note: ${source.instructions}\n` : '';
  const tail = 'Do not summarise, trim, rewrite or explain the result: the script saves exactly what the server returns. When the call is done, reply with only the word DONE.';
  if (flavor === 'opencode') {
    return [
      `Read data from the MCP server "${server}". Use ONE execute call.`,
      notes + `Inside it, call tools.${server}.${call.tool}(${args}) (after any setup the server note asks for) and finish the code with: return { result };`,
      'where result is the unmodified return value of that call. Do not print or change anything else.',
      tail,
    ].join('\n');
  }
  return [
    `Read data from the MCP server "${server}". Call its tool ${call.tool} exactly once with these arguments: ${args}.`,
    notes.trimEnd(),
    tail,
  ].filter(Boolean).join('\n');
}

const parseLines = (text) => String(text ?? '').split(/\r?\n/).flatMap((line) => {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return [];
  try {
    return [JSON.parse(trimmed)];
  } catch {
    return [];
  }
});

const blockText = (content) => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter((block) => block?.type === 'text').map((block) => block.text ?? '').join('\n');
  return '';
};

/** Claude Code stream-json: the tool_result of the last call to `tool`. Returns { text, isError } or null. */
export function captureClaude(output, tool) {
  const names = new Map();
  let found = null;
  for (const event of parseLines(output)) {
    const content = event?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block?.type === 'tool_use') names.set(block.id, block.name);
      if (block?.type === 'tool_result') {
        const name = names.get(block.tool_use_id) ?? '';
        if (name === tool || name.endsWith(`__${tool}`)) found = { text: blockText(block.content), isError: block.is_error === true };
      }
    }
  }
  return found;
}

/** OpenCode run --format json: the first output line of the last completed execute call is the return value as JSON. */
export function captureOpenCode(output) {
  let found = null;
  for (const event of parseLines(output)) {
    const part = event?.part;
    if (event?.type !== 'tool_use' || part?.tool !== 'execute') continue;
    if (part.state?.status === 'error') {
      found = { text: '', isError: true, error: String(part.state?.error ?? part.state?.output ?? '').slice(0, 300) };
      continue;
    }
    if (part.state?.status !== 'completed') continue;
    const candidates = [String(part.state.output ?? '')];
    // OpenCode cuts the output it shows and keeps the whole of it in a file.
    const saved = part.state.metadata?.metadata?.outputPath;
    if (saved && existsSync(saved)) candidates.push(readFileSync(saved, 'utf8'));
    for (const candidate of candidates) {
      let value;
      try {
        value = JSON.parse(candidate.split(/\r?\n/, 1)[0]);
      } catch {
        continue;
      }
      if (value && typeof value === 'object' && 'result' in value) {
        const { result } = value;
        found = { text: typeof result === 'string' ? result : result == null ? '' : JSON.stringify(result, null, 2), isError: false };
        break;
      }
    }
  }
  return found;
}

/** The captured result of a worker's output, whichever tool it came from. Returns { text, isError } or null. */
export function captureResult(output, tool) {
  return captureClaude(output, tool) ?? captureOpenCode(output);
}

const frameBalance = (text) => {
  const opens = (text.match(/<frame\b[^>]*>/g) ?? []).filter((tag) => !tag.endsWith('/>')).length;
  const closes = (text.match(/<\/frame>/g) ?? []).length;
  return { opens, closes };
};

/** What is wrong with a captured result (an empty list when it is whole). Knows the Figma metadata tool by name. */
export function validateCapture(text, tool) {
  const problems = [];
  const body = String(text ?? '').trim();
  if (!body || body === 'null' || body === 'undefined') return ['the call returned nothing (empty or null).'];
  if (/^(error|failed)\b/i.test(body) && body.length < 400) problems.push(`the server answered with an error: ${body.slice(0, 200)}`);
  if (tool === 'get_metadata') {
    if (!body.includes('<frame')) problems.push('the metadata has no frame node.');
    const { opens, closes } = frameBalance(body);
    if (opens !== closes) problems.push(`the metadata looks cut off: ${opens} frames opened, ${closes} closed.`);
  }
  return problems;
}

const SPARSE_TAIL = /too large to fit into context[\s\S]{0,200}sparse metadata/i;

/**
 * True when a get_design_context answer is only the outline of a node (positions and sizes, no fills, no text styles): the
 * server says so at the end of the answer when the design is too large. Such an answer is whole as an outline and useless as
 * a source of values, so it must not be saved as if it were the values.
 */
export function isSparse(text, tool) {
  if (tool !== 'get_design_context') return false;
  return SPARSE_TAIL.test(String(text ?? '').slice(-1500));
}

const NODE_TAG = /^(\s*)<([a-z][a-z-]*)\s+id="([^"]+)"/;

/**
 * The follow-up calls of a sparse answer: one get_design_context call for each direct child of the node in the outline (the
 * outline is indented two spaces per level). Each is saved as <name>--<node id>.txt and remembers its parent file and depth.
 * `taken` holds the file names already in use. Returns [] when the outline has no child to ask for.
 */
export function childCalls(text, call, taken = new Set()) {
  return childPlan(text, call, taken).calls;
}

/**
 * The same as childCalls, with what was left out: a component instance that has no parts of its own (a self-closing
 * `<instance ... />`) and is named like one already asked for stands for its twins. The rows of a table, the pills of a tab bar
 * and the dots of a score are the same component repeated: the first one gives the structure and the values of the component,
 * and the pictures give the text. Asking for each costs a call each (a table of 12 rows once used up the limit of the whole
 * design). Returns { calls, skipped: [{ nodeId, name }] }, and the skipped are recorded in the index.
 */
export function childPlan(text, call, taken = new Set()) {
  const raw = String(text ?? '').split(/\r?\n/);
  const lines = raw.map((line) => NODE_TAG.exec(line));
  const root = lines.find(Boolean);
  if (!root) return { calls: [], skipped: [] };
  const base = call.file.replace(/\.txt$/, '');
  const calls = [];
  const skipped = [];
  const seen = new Set();
  lines.forEach((match, at) => {
    if (!match || match[1].length !== root[1].length + 2) return;
    const nodeId = match[3];
    const file = `${base}--${nodeId.replace(/[^\w]+/g, '-')}.txt`;
    if (taken.has(file) || calls.some((other) => other.file === file)) return;
    const name = /\bname="([^"]*)"/.exec(raw[at])?.[1];
    if (match[2] === 'instance' && /\/>\s*$/.test(raw[at]) && name !== undefined) {
      if (seen.has(name)) {
        skipped.push({ nodeId, name });
        return;
      }
      seen.add(name);
    }
    calls.push({ tool: call.tool, args: { ...call.args, nodeId }, file, parent: call.file, depth: (call.depth ?? 0) + 1 });
  });
  return { calls, skipped };
}

/**
 * The icon names a saved design uses, from the raw results under design/sources/<name>/: a layer called `icon/check-thin`
 * (`name="icon/check-thin"` in an outline, `data-name="icon/check-thin"` in code) gives `check-thin`. Sorted, no repeats.
 */
export function iconsInSources(root) {
  const base = join(root, SAVED_DIR);
  const names = new Set();
  if (!existsSync(base)) return [];
  for (const source of readdirSync(base)) {
    let files = [];
    try {
      files = readdirSync(join(base, source));
    } catch {
      continue; // A file, not a source folder.
    }
    for (const file of files.filter((name) => name.endsWith('.txt'))) {
      for (const match of readFileSync(join(base, source, file), 'utf8').matchAll(/\bname="icon\/([\w-]+)"/g)) names.add(match[1].toLowerCase());
    }
  }
  return [...names].sort();
}

/** Of `names`, those the plan text does not mention as a word (a name like check-thin is one word; `check` does not cover it). */
export function iconsMissingFromPlan(names, planText) {
  const words = new Set(String(planText ?? '').toLowerCase().match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? []);
  return names.filter((name) => !words.has(name));
}

const sha = (text) => createHash('sha256').update(text).digest('hex');

/** Keeps one captured result in the ignored run folder until every call of every source is done. */
export function writeCapture(root, sourceName, call, text) {
  const path = join(root, CAPTURE_DIR, sourceName, call.file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return { file: call.file, chars: text.length, sha256: sha(text) };
}

/**
 * The Figma file version the captures were made against, for the index: `figma` = { fileKey, version, lastModified }, only when
 * the REST answer gave a version and every call of the source asks for that file. Nothing else proves a copy is still the file.
 */
const figmaStamp = (source, figma) => (figma?.version && figma.fileKey && source.calls.length && source.calls.every((call) => call.args?.fileKey === figma.fileKey)
  ? { figma: { fileKey: figma.fileKey, version: figma.version, ...(figma.lastModified ? { lastModified: figma.lastModified } : {}) } }
  : {});

/** The other worktrees of the repository `root` is in (not `root` itself); empty outside a repository. */
function otherWorktrees(root) {
  const listed = spawnSync('git', ['worktree', 'list', '--porcelain'], { cwd: root, encoding: 'utf8' });
  if (listed.status !== 0) return [];
  let here;
  try {
    here = realpathSync.native(root);
  } catch {
    return [];
  }
  return String(listed.stdout).split(/\r?\n/).filter((line) => line.startsWith('worktree ')).map((line) => resolve(line.slice('worktree '.length))).filter((path) => {
    try {
      return existsSync(path) && realpathSync.native(path) !== here;
    } catch {
      return false;
    }
  });
}

const sameCall = (entry, call) => entry.tool === call.tool && entry.file === call.file && JSON.stringify(entry.args ?? {}) === JSON.stringify(call.args ?? {});

/** Why the saved sources of `other` cannot be used for `sources` at this Figma version, or null when they can. */
function whyNotReusable(other, sources, { fileKey, version }) {
  for (const source of sources) {
    const dir = join(other, SAVED_DIR, source.name);
    let index;
    try {
      index = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'));
    } catch {
      return `no readable ${join(SAVED_DIR, source.name, 'index.json')}`;
    }
    if (!index.figma?.version) return `its saved ${source.name} sources carry no Figma version`;
    if (index.figma.fileKey !== fileKey || index.figma.version !== version) return `its saved ${source.name} sources are of Figma version ${index.figma.version}, the file is at ${version}`;
    const entries = Array.isArray(index.calls) ? index.calls : [];
    const missing = source.calls.find((call) => !entries.some((entry) => sameCall(entry, call)));
    if (missing) return `its saved ${source.name} sources do not hold the call ${missing.tool} (${missing.file}) this project declares`;
    for (const entry of entries) {
      const file = join(dir, String(entry.file));
      if (!/^[\w.-]+$/.test(String(entry.file)) || !existsSync(file)) return `${entry.file} is missing in its saved ${source.name} sources`;
      if (createHash('sha256').update(readFileSync(file)).digest('hex') !== entry.sha256) return `${entry.file} in its saved ${source.name} sources does not match its recorded sha256`;
    }
  }
  return null;
}

/**
 * A fresh worktree of the same repository does not need to ask the design server again for a file that has not changed: the saved
 * sources of another worktree are copied when the Figma file version (from the REST answer, so a token is needed) is the one they
 * were captured at, every declared call is in them, and every file still matches its recorded sha256. Without a version nothing
 * proves the file is unchanged, so nothing is reused. Returns { reused: true, from, dirs, outlines } or { reused: false, reason }.
 */
export function reuseSources(root, sources, { fileKey, version }) {
  // `quiet`: reuse was never possible here (the usual first run), so the caller has nothing worth saying.
  if (!version) return { reused: false, quiet: true, reason: 'the Figma answer carried no version (no FIGMA_TOKEN, so nothing proves a saved copy is still the file)' };
  if (!sources.length) return { reused: false, quiet: true, reason: 'no source is declared' };
  const others = otherWorktrees(root);
  if (!others.length) return { reused: false, quiet: true, reason: 'there is no other worktree of this repository' };
  const reasons = [];
  for (const other of others) {
    const why = whyNotReusable(other, sources, { fileKey, version });
    if (why) {
      reasons.push(`${other}: ${why}`);
      continue;
    }
    const dirs = [];
    const outlines = [];
    for (const source of sources) {
      cpSync(join(other, SAVED_DIR, source.name), join(root, SAVED_DIR, source.name), { recursive: true });
      dirs.push(join(SAVED_DIR, source.name));
      const index = JSON.parse(readFileSync(join(root, SAVED_DIR, source.name, 'index.json'), 'utf8'));
      for (const entry of index.calls) if (entry.sparse && !entry.ownValuesSaved) outlines.push(entry.file);
    }
    return { reused: true, from: other, dirs, outlines };
  }
  return { reused: false, reason: reasons[0] ?? 'no other worktree holds saved sources' };
}

/** Moves the finished captures into the project (tracked) with an index of what was asked and what came back. */
export function publishCaptures(root, sources, records, { workerTool = 'unknown', at = new Date().toISOString(), figma = null } = {}) {
  const written = [];
  for (const source of sources) {
    const dir = join(root, SAVED_DIR, source.name);
    mkdirSync(dir, { recursive: true });
    // A result of a call that is no longer declared would still be searched by the workers and scanned for icons.
    const declaredFiles = new Set(source.calls.map((call) => call.file));
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.txt') && !declaredFiles.has(entry.name)) rmSync(join(dir, entry.name));
    }
    const entries = source.calls.map((call) => {
      const record = records[`${source.name}:${call.file}`];
      copyFileSync(join(root, CAPTURE_DIR, source.name, call.file), join(dir, call.file));
      // A sparse answer is kept as the server returned it and marked; the values of its children are in the files it lists.
      // The own fill, padding and radius of such a node are not in any file: the server only returns them with the whole node.
      // Unless the Figma REST spec holds the node (sourcesVia "rest"): then they are in `ownValuesFrom`, and ownValuesSaved is true.
      return {
        tool: call.tool, args: call.args, file: call.file, chars: record.chars, sha256: record.sha256,
        ...(call.parent ? { parent: call.parent } : {}),
        ...(record.sparse ? { sparse: true, children: record.children ?? [], ownValuesSaved: record.ownValuesSaved === true, ...(record.ownValuesSaved === true && record.ownValuesFrom ? { ownValuesFrom: record.ownValuesFrom } : {}) } : {}),
        ...(record.skipped?.length ? { skippedParts: record.skipped } : {}),
      };
    });
    writeFileSync(join(dir, 'index.json'), `${JSON.stringify({ source: source.name, url: source.url, capturedAt: at, capturedBy: workerTool, ...figmaStamp(source, figma), note: 'Raw results exactly as the MCP server returned them. Do not edit.', calls: entries }, null, 2)}\n`);
    written.push(join(SAVED_DIR, source.name));
  }
  return written;
}

const EXCLUDE_COMMENT = '# Design inputs of a factory run (saved by scripts/factory-run.mjs): build inputs read by the workers, not part of the product';

/**
 * Keeps the saved design values out of git: adds the patterns to the repository's .git/info/exclude (local to this clone, shared by
 * its worktrees), so nothing tracked changes, no commit is needed and `git add` leaves the files alone. The raw results of a design
 * server are inputs of a run (every worker searches the same files), and in a product repository they are noise: 75 files and most of
 * a megabyte once ended up in the main branch. Returns the patterns it added ([] when they were there, or outside a repository).
 */
export function ensureExcluded(root, patterns) {
  const found = spawnSync('git', ['rev-parse', '--git-path', 'info/exclude'], { cwd: root, encoding: 'utf8' });
  if (found.status !== 0 || !found.stdout.trim()) return [];
  const path = resolve(root, found.stdout.trim());
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const bare = (line) => line.trim().replace(/^\//, '').replace(/\/$/, '');
  const have = new Set(text.split(/\r?\n/).map(bare));
  const add = patterns.filter((pattern) => !have.has(bare(pattern)));
  if (!add.length) return [];
  mkdirSync(dirname(path), { recursive: true });
  const lead = text && !text.endsWith('\n') ? eol : '';
  const comment = text.includes(EXCLUDE_COMMENT) ? [] : [EXCLUDE_COMMENT];
  writeFileSync(path, `${text}${lead}${[...comment, ...add].join(eol)}${eol}`);
  return add;
}

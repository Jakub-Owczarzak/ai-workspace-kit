// What the factory's supervisor may change is checked after its call, not only asked for in its prompt: files outside the
// run's own folders are put back, and PLAN.md may differ only in a few technical lines that the plan itself settles.

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const OWN = ['.claude/factory/', 'e2e-out/'];

function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr}`);
  return result.stdout;
}
const paths = (output) => output.split('\0').filter(Boolean);
const dirty = (root) => paths(git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'])).map((entry) => entry.slice(3));
const isFile = (path) => { try { return !lstatSync(path).isDirectory(); } catch { return false; } };
const content = (root, path) => (isFile(join(root, path)) ? readFileSync(join(root, path)) : null);
const same = (a, b) => (a === null || b === null ? a === b : a.equals(b));

/** The commit, the index and the content of every file that differs from them, taken before the call. */
export function snapshotTree(root) {
  return {
    head: git(root, ['rev-parse', 'HEAD']).trim(),
    index: git(root, ['write-tree']).trim(),
    files: new Map(dirty(root).map((path) => [path, content(root, path)])),
  };
}

// The test server is tooling, not the product: a repair may write it and point e2e:serve at it. Nothing else of
// package.json may differ (the e2e command itself could skip tests), and what runs before the server stays.
const SERVER_FILE = /^scripts\/e2e-serve[\w-]*\.mjs$/;

function onlyServerLine(before, after) {
  try {
    const [was, is] = [before, after].map((text) => JSON.parse(String(text)));
    const [from, to] = [was, is].map((pkg) => pkg.scripts['e2e:serve']);
    const lead = (command) => command.split('&&').slice(0, -1).join('&&').trim();
    if (lead(from) !== lead(to) || !/^\s*node scripts\/e2e-serve[\w-]*\.mjs\b[^&|;]*$/.test(to.split('&&').at(-1))) return false;
    is.scripts['e2e:serve'] = from;
    return JSON.stringify(was) === JSON.stringify(is);
  } catch {
    return false;
  }
}

/**
 * Puts back every file the call changed outside the run's own folders, and the index; what the call had written is copied to
 * `keepDir`. PLAN.md is left for `planPatch`. A moved HEAD is only reported: history is the owner's to repair. With
 * `testServer`, a repaired test server stays in the working tree and is named in the result.
 */
export function restoreOutside(root, snapshot, { keepDir, testServer = false }) {
  const headMoved = git(root, ['rev-parse', 'HEAD']).trim() !== snapshot.head;
  if (headMoved) return { reverted: [], headMoved };
  const staged = paths(git(root, ['diff', '--cached', '--name-only', '-z', '--no-renames', snapshot.index]));
  const candidates = new Set([...snapshot.files.keys(), ...dirty(root), ...staged]);
  const reverted = [];
  const kept = [];
  for (const path of candidates) {
    if (path === 'PLAN.md' || OWN.some((folder) => path.startsWith(folder))) continue;
    const now = content(root, path);
    const wasDirty = snapshot.files.has(path);
    const inIndex = !wasDirty && spawnSync('git', ['cat-file', '-e', `${snapshot.index}:${path}`], { cwd: root }).status === 0;
    const changed = wasDirty ? !same(now, snapshot.files.get(path))
      : inIndex ? spawnSync('git', ['diff', '--quiet', snapshot.index, '--', path], { cwd: root }).status !== 0 || now === null
        : now !== null;
    if (!changed) continue;
    if (testServer && now !== null) {
      const was = wasDirty ? snapshot.files.get(path) : inIndex ? git(root, ['cat-file', 'blob', `${snapshot.index}:${path}`]) : null;
      if (SERVER_FILE.test(path) || (path === 'package.json' && was !== null && onlyServerLine(was, now))) {
        kept.push(path);
        continue;
      }
    }
    if (now !== null) {
      mkdirSync(dirname(join(keepDir, path)), { recursive: true });
      copyFileSync(join(root, path), join(keepDir, path));
    }
    if (inIndex) git(root, ['checkout', snapshot.index, '--', path]);
    else if (wasDirty && snapshot.files.get(path) !== null) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), snapshot.files.get(path));
    } else if (existsSync(join(root, path))) rmSync(join(root, path), { force: true });
    reverted.push(path);
  }
  if (git(root, ['write-tree']).trim() !== snapshot.index) git(root, ['read-tree', snapshot.index]);
  return { reverted, headMoved, ...(kept.length ? { testServer: kept.sort() } : {}) };
}

const PATCHABLE = /^\s*(?:[-*]\s*)?(Screenshots|Design images|Design nodes|Design|E2E|Sources):/i;
const BLOCK = /^(?:#{2,4}\s+|\*\*)Bucket\s+([\w.-]+)/i;
const flat = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();

/** The plan in its parts: the header and each bucket block, each with its patchable lines and the rest. */
function parts(plan) {
  const list = [{ where: 'the header', lines: [] }];
  for (const line of plan.split(/\r?\n/)) {
    const bucket = line.trim().match(BLOCK);
    if (bucket) list.push({ where: `bucket ${bucket[1]}`, lines: [] });
    list.at(-1).lines.push(line);
  }
  return list.map(({ where, lines }) => ({ where, technical: lines.filter((line) => PATCHABLE.test(line)), rest: lines.filter((line) => !PATCHABLE.test(line)) }));
}

const only = (lines, others) => {
  const left = [...others];
  return lines.filter((line) => {
    const at = left.indexOf(line);
    if (at === -1) return true;
    left.splice(at, 1);
    return false;
  });
};
const keyCounts = (lines) => lines.reduce((counts, line) => {
  const key = line.match(PATCHABLE)[1].toLowerCase();
  return counts.set(key, (counts.get(key) ?? 0) + 1);
}, new Map());
const testsOn = (lines) => lines.some((line) => /E2E:\s*yes\b/i.test(line));

/**
 * Whether the supervisor's change of PLAN.md is allowed: only `Screenshots:`, `Design:`, `Design images:`, `Design nodes:`,
 * `Sources:` and `E2E:` lines, no such line removed, tests only switched on, and `rule` a sentence of the plan that settles it.
 */
export function planPatch(before, after, rule) {
  if (before === after) return { changed: false, problems: [], patches: [] };
  const old = parts(String(before));
  const made = parts(String(after));
  const skeleton = (list) => list.map((part) => part.rest.join('\n').trimEnd()).join('\n\u0000\n');
  if (skeleton(old) !== skeleton(made)) {
    return { changed: true, problems: ['it changed lines other than Screenshots, Design, Design images, Design nodes, E2E and Sources'], patches: [] };
  }
  const problems = [];
  const patches = [];
  old.forEach((part, index) => {
    const next = made[index];
    const removed = only(part.technical, next.technical);
    const added = only(next.technical, part.technical);
    if (!removed.length && !added.length) return;
    const counts = keyCounts(next.technical);
    for (const [key, count] of keyCounts(part.technical)) if ((counts.get(key) ?? 0) < count) problems.push(`it removed a ${key} line in ${part.where}`);
    if ((testsOn(part.technical) && !testsOn(next.technical)) || added.some((line) => /E2E:/i.test(line) && !/E2E:\s*yes\b/i.test(line))) problems.push(`it switched end-to-end tests off in ${part.where}`);
    patches.push({ where: part.where, before: removed, after: added });
  });
  const sentence = flat(rule);
  const quotable = sentence.length >= 12 && !PATCHABLE.test(sentence) && flat(old.map((part) => part.rest.join('\n')).join('\n')).includes(sentence);
  if (!quotable) problems.push('it did not quote a sentence of the plan that settles the change (a line `Plan rule: "..."`)');
  return { changed: true, problems, patches };
}

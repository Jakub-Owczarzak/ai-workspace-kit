#!/usr/bin/env node
// Design guard: makes sure a bucket that implements a design is checked against ALL of that design.
//
//   node scripts/design-guard.mjs pairs  --shots <dir> --refs <dir> [--docs <file,file>] [--only <prefix*,prefix*>] [--json]
//   node scripts/design-guard.mjs verify --review <file> --shots <dir> --refs <dir> [--docs <file,file>] [--only ...] [--json]
//
// Screenshots (the e2e output) and design references are matched by their variant: the viewport and the theme in the
// file name, `<anything>-<web|desktop|phone|mobile|tablet>-<width>-<light|dark>.png`, for example `home-web-1440-light.png`
// against `web-1440-light.png`. A screenshot variant with no reference, a reference variant with no screenshot, a
// written rule that contradicts the references ("always dark" while light references exist) and a review that did not
// compare every variant, or claims a reference does not exist when it does, are all problems.
// Exit 0: nothing to fix; 1: a problem (`verify`) or a variant without a pair (`pairs`).
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const IMAGE = /\.(?:png|jpe?g|webp)$/i;
const VARIANT = /(?:^|[-_.])(web|desktop|phone|mobile|tablet)[-_]?(\d{3,4})[-_](light|dark)\.(?:png|jpe?g|webp)$/i;
const IMAGE_NAME = /[\w.\-\\/]+\.(?:png|jpe?g|webp)/gi;
// The file name of a path written either way: a review may quote a Windows path (C:\p\e2e-out\home.png), and on Linux and macOS
// node's basename does not treat a backslash as a separator.
const base = (file) => basename(String(file).replaceAll('\\', '/'));
// A line that says an image was not looked at (or could not be judged) does not count as a comparison.
const NEGATED = /\b(?:not|never|unopened|unverified|skipped|couldn't|cannot|can't|didn't)\b|n't\b/i;

/** The viewport and theme named in an image file name, or null: `home-web-1440-dark.png` is { viewport: 'web-1440', theme: 'dark' }. */
export function parseVariant(file) {
  const match = base(file).match(VARIANT);
  return match ? { viewport: `${match[1].toLowerCase()}-${match[2]}`, theme: match[3].toLowerCase() } : null;
}

/**
 * One picture saved under the names of two viewports: screens of different widths cannot give the same bytes, so one of them
 * was copied, not taken (round 5). Returns one line for each such group among the `files` of `dir`.
 */
export function copiedScreenshots(dir, files) {
  const groups = new Map();
  for (const file of [...files].sort()) {
    if (!parseVariant(file)) continue;
    const hash = createHash('sha256').update(readFileSync(join(dir, file))).digest('hex');
    groups.set(hash, [...(groups.get(hash) ?? []), file]);
  }
  return [...groups.values()]
    .filter((group) => new Set(group.map((file) => parseVariant(file).viewport)).size > 1)
    .map((group) => `${group.join(', ')} are the same picture under different viewport names. Set each viewport in the e2e test and take its own screenshot; do not copy a file.`);
}

/**
 * A picture saved as light and also as dark: usually the test did not switch the theme (a local run's theme-switch test saved
 * the dark screen under a light name). Said only when the same run does change with the theme elsewhere, so an app without a
 * dark theme is not nagged. Returns one line for each such picture.
 */
export function sameInBothThemes(dir, files) {
  const groups = new Map();
  const pairs = new Map(); // name without the theme -> { light, dark } hashes
  for (const file of [...files].sort()) {
    const variant = parseVariant(file);
    if (!variant) continue;
    const hash = createHash('sha256').update(readFileSync(join(dir, file))).digest('hex');
    groups.set(hash, [...(groups.get(hash) ?? []), file]);
    const subject = file.replace(/[-_](?:light|dark)(?=\.\w+$)/i, '').toLowerCase();
    pairs.set(subject, { ...pairs.get(subject), [variant.theme]: hash });
  }
  if (![...pairs.values()].some((pair) => pair.light && pair.dark && pair.light !== pair.dark)) return [];
  return [...groups.values()]
    .filter((group) => new Set(group.map((file) => parseVariant(file).theme)).size > 1)
    .map((group) => `${group.join(', ')} are the same picture, saved as light and as dark.`);
}

/** The content of one screenshot as a hash: two files with the same one show the same picture. */
export const shotHash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

/**
 * Which of a bucket's screenshots are worth keeping. The whole end-to-end suite runs for every bucket, so most pictures were
 * already taken (a local run kept 294 for a bucket that changed 6). Each picture is kept once:
 *  - `unchanged`: the same picture was already taken by an earlier bucket (`taken` maps a file name to { hash, where });
 *  - `repeated`: the same picture is in this bucket under another name;
 *  - a file named like a design reference (`references`) is always kept, and every reference variant keeps a screenshot even
 *    when it did not change, so the design can still be compared.
 * Returns { keep: [file], unchanged: [{ file, where }], repeated: [{ file, as }] }, file names sorted.
 */
export function dedupeShots({ dir, files, taken = {}, references = [] }) {
  const named = new Set(references.map((file) => base(file).toLowerCase().replace(IMAGE, '')));
  const isReference = (file) => named.has(file.toLowerCase().replace(IMAGE, ''));
  const before = new Map(Object.values(taken).map((item) => [item.hash, item.where]));
  const hashes = new Map(files.map((file) => [file, shotHash(join(dir, file))]));
  const kept = new Map(); // hash -> the first file kept with that picture
  const keep = [];
  const unchanged = [];
  const repeated = [];
  const sorted = [...files].sort((a, b) => Number(isReference(b)) - Number(isReference(a)) || a.localeCompare(b));
  for (const file of sorted) {
    const hash = hashes.get(file);
    if (isReference(file)) {
      keep.push(file);
      if (!kept.has(hash)) kept.set(hash, file);
    } else if (before.has(hash)) unchanged.push({ file, where: before.get(hash) });
    else if (kept.has(hash)) repeated.push({ file, as: kept.get(hash) });
    else {
      keep.push(file);
      kept.set(hash, file);
    }
  }
  const variantOf = (file) => {
    const variant = parseVariant(file);
    return variant && `${pairingViewport(variant.viewport)}|${variant.theme}`;
  };
  const wanted = new Set(references.map(variantOf).filter(Boolean));
  const covered = new Set(keep.map(variantOf).filter(Boolean));
  const restored = unchanged.filter((item) => wanted.has(variantOf(item.file)) && !covered.has(variantOf(item.file)));
  for (const item of restored) {
    if (kept.has(hashes.get(item.file))) continue;
    keep.push(item.file);
    kept.set(hashes.get(item.file), item.file);
  }
  return {
    keep: keep.sort(),
    unchanged: unchanged.filter((item) => !keep.includes(item.file)).sort((a, b) => a.file.localeCompare(b.file)),
    repeated: repeated.sort((a, b) => a.file.localeCompare(b.file)),
  };
}

/** The image files directly inside a folder (sorted full paths); a missing folder has none. */
export function listImages(dir) {
  if (!dir || !existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => IMAGE.test(name)).sort().map((name) => join(dir, name));
}

/** `home-*,hero-*` as a test on a file name (prefix patterns with `*`); no patterns means every file. */
export function onlyFilter(patterns) {
  const list = (Array.isArray(patterns) ? patterns : String(patterns ?? '').split(',')).map((item) => item.trim()).filter(Boolean);
  if (!list.length) return () => true;
  const tests = list.map((item) => new RegExp(`^${item.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}`, 'i'));
  return (file) => tests.some((test) => test.test(base(file)));
}

/**
 * The `Design:` line of a bucket block: `- Design: design/home (screenshots: home-*, hero-*)` gives { dir, dirs, only }.
 * Several folders are separated by commas (a bucket that checks the screens of earlier ones); `dir` is the first, the one
 * exported images go into.
 */
export function parseDesignLine(blockText) {
  const line = String(blockText ?? '').split(/\r?\n/).find((item) => /^\s*-\s*Design:/i.test(item));
  if (!line) return null;
  const body = line.replace(/^\s*-\s*Design:\s*/i, '').trim();
  const only = body.match(/\(\s*screenshots?:\s*([^)]*)\)/i);
  const dirs = body.replace(/\(.*$/, '').split(/[,;]/).map((item) => item.replace(/[`*]/g, '').trim().replace(/[.]+$/, '')).filter(Boolean);
  return dirs.length ? { dir: dirs[0], dirs, only: only ? only[1].split(',').map((item) => item.trim()).filter(Boolean) : [] } : null;
}

/** The `- Screenshots: a-*, b-*` line of a bucket block: the screenshot name prefixes the bucket owns; `[]` when the line is absent. */
export function parseScreenshotsLine(blockText) {
  const line = String(blockText ?? '').split(/\r?\n/).find((item) => /^\s*-\s*Screenshots?:/i.test(item));
  if (!line) return [];
  return line
    .replace(/^\s*-\s*Screenshots?:\s*/i, '')
    .replace(/`/g, '')
    .split(/[,;]/)
    .map((item) => item.trim().replace(/[.]+$/, ''))
    .filter(Boolean);
}

// `mobile-360` (the name of an e2e project) and `phone-360` (the name a reference image is given) are the same viewport when pairing.
const PAIRING_DEVICE = { mobile: 'phone' };
const pairingViewport = (viewport) => viewport.replace(/^[a-z]+/, (device) => PAIRING_DEVICE[device] ?? device);

/**
 * Groups screenshots and references by variant. `compare` has both, `uncovered` has screenshots only, `unchecked` has references only.
 * `outOfScope` has screenshots of a viewport that has no reference in any theme while the bucket's design folder does have references
 * for another viewport (a phone bucket whose e2e test also runs at web width): those are left out of `uncovered`.
 */
export function designPairs({ shots = [], refs = [] } = {}) {
  const byVariant = new Map();
  const add = (kind, file) => {
    const parsed = parseVariant(file);
    if (!parsed) return false;
    const variant = { ...parsed, viewport: pairingViewport(parsed.viewport) };
    const key = `${variant.viewport}-${variant.theme}`;
    if (!byVariant.has(key)) byVariant.set(key, { key, ...variant, shots: [], refs: [] });
    byVariant.get(key)[kind].push(file);
    return true;
  };
  const unnamedShots = shots.filter((file) => !add('shots', file));
  const unnamedRefs = refs.filter((file) => !add('refs', file));
  const variants = [...byVariant.values()].sort((a, b) => a.key.localeCompare(b.key));
  const referencedViewports = new Set(variants.filter((item) => item.refs.length).map((item) => item.viewport));
  const withoutRef = variants.filter((item) => item.shots.length && !item.refs.length);
  const outOfScope = referencedViewports.size ? withoutRef.filter((item) => !referencedViewports.has(item.viewport)) : [];
  return {
    variants,
    compare: variants.filter((item) => item.shots.length && item.refs.length),
    uncovered: withoutRef.filter((item) => !outOfScope.includes(item)),
    unchecked: variants.filter((item) => item.refs.length && !item.shots.length),
    outOfScope,
    unnamedShots,
    unnamedRefs,
  };
}

/** Written rules that claim one theme "always" while references of the other theme exist (a text that may contradict the images). */
export function designWarnings({ docs = [], refs = [] } = {}) {
  const themes = new Set(refs.map((file) => parseVariant(file)?.theme).filter(Boolean));
  const warnings = [];
  for (const { file, text } of docs) {
    String(text ?? '').split(/\r?\n/).forEach((line, index) => {
      const claim = line.match(/\b(?:always|only|stays?|remains?)\b[^\n]{0,80}?\b(dark|light)\b/i);
      if (!claim) return;
      const theme = claim[1].toLowerCase();
      const other = theme === 'dark' ? 'light' : 'dark';
      if (!themes.has(other)) return;
      const names = refs.filter((ref) => parseVariant(ref)?.theme === other).map((ref) => basename(ref));
      warnings.push(`${file}:${index + 1}: "${line.trim().slice(0, 160)}" says ${theme} always, but ${other} references exist (${names.join(', ')}). Open the ${other} image before following this text; if the text and the image disagree, stop and ask.`);
    });
  }
  return warnings;
}

/** Lines of a review that claim there is no reference of a theme although references of that theme exist. */
export function falseReferenceClaims(reviewText, refs = []) {
  const themes = new Set(refs.map((file) => parseVariant(file)?.theme).filter(Boolean));
  const claims = [];
  for (const line of String(reviewText ?? '').split(/\r?\n/)) {
    const match = line.match(/\bno\s+(?:[\w-]+\s+){0,2}?(light|dark)(?:[- ](?:theme|mode))?\s+(?:reference|design|image|mockup)/i);
    if (match && themes.has(match[1].toLowerCase())) claims.push({ theme: match[1].toLowerCase(), line: line.trim().slice(0, 200) });
  }
  return claims;
}

/** The lines of the review that count as a comparison: a "Compared" block (any wording inside) or a line with no negation. */
function comparisonLines(reviewText) {
  const lines = String(reviewText ?? '').split(/\r?\n/);
  const found = [];
  let inBlock = false;
  for (const line of lines) {
    // A label that says what was NOT done (Not opened:, Not compared:, Skipped:) ends the block and never counts.
    if (/^\s*[-*>#\s]*\**(?:not (?:opened|compared|checked|viewed)|skipped|unverified)\b/i.test(line)) {
      inBlock = false;
      continue;
    }
    if (/^\s*[-*>#\s]*\**compared\b/i.test(line)) inBlock = true;
    else if (!line.trim() || /^\s*#/.test(line)) inBlock = false;
    if (inBlock || !NEGATED.test(line)) found.push(line);
  }
  return found;
}

/** The variants of `pairs.compare` that the review did not compare: no usable line names a screenshot AND a reference of that variant. */
export function missingComparisons(reviewText, pairs) {
  const lines = comparisonLines(reviewText).map((line) => (line.match(IMAGE_NAME) ?? []).map((name) => base(name).toLowerCase()));
  return pairs.compare.filter((item) => {
    const shots = item.shots.map((file) => base(file).toLowerCase());
    const refs = item.refs.map((file) => base(file).toLowerCase());
    return !lines.some((names) => names.some((name) => shots.includes(name)) && names.some((name) => refs.includes(name)));
  });
}

/**
 * The files a worker really opened, read from its raw event log (one JSON event per line): Claude Code's `Read` tool
 * (`message.content[].input.file_path`) and OpenCode's `read` tool (`part.state.input.path`). Returns the paths, or
 * null when the log holds no tool events at all (then nothing can be said about what was opened).
 */
export function filesRead(rawLog) {
  const paths = [];
  let sawTool = false;
  for (const line of String(rawLog ?? '').split(/\r?\n/)) {
    if (!line.startsWith('{')) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    for (const block of Array.isArray(event?.message?.content) ? event.message.content : []) {
      if (block?.type !== 'tool_use') continue;
      sawTool = true;
      const path = block.name === 'Read' ? block.input?.file_path ?? block.input?.path : null;
      if (path) paths.push(String(path));
    }
    if (event?.type === 'tool_use' && event.part?.type === 'tool') {
      sawTool = true;
      const path = String(event.part.tool).toLowerCase() === 'read' ? event.part.state?.input?.path ?? event.part.state?.input?.filePath : null;
      if (path) paths.push(String(path));
    }
  }
  return sawTool ? paths : null;
}

/** The variants of `pairs.compare` for which the worker never opened a screenshot or never opened a reference (`reads` from filesRead). */
export function unreadVariants(reads, pairs) {
  if (!Array.isArray(reads)) return [];
  const opened = new Set(reads.map((file) => basename(String(file).replaceAll('\\', '/')).toLowerCase()));
  const has = (files) => files.some((file) => opened.has(basename(file).toLowerCase()));
  return pairs.compare.filter((item) => !has(item.shots) || !has(item.refs)).map((item) => ({ ...item, shotRead: has(item.shots), refRead: has(item.refs) }));
}

/**
 * Everything the guard checks for one bucket's review: { ok, problems, warnings, pairs }. `reads` (optional, from
 * filesRead) adds the check that the reviewer really opened a screenshot and a reference of each variant.
 */
export function verifyReview({ reviewText, shots = [], refs = [], docs = [], reads = null, part = null } = {}) {
  const pairs = designPairs({ shots, refs });
  // `part` ({ keys, first }): one call of a review split over several is held to its own pairs; the problems that belong to no pair
  // (a screenshot without a reference, a reference without a screenshot) are counted once, with the first part.
  const asked = part ? { ...pairs, compare: pairs.compare.filter((item) => part.keys.includes(item.key)) } : pairs;
  const rest = !part || part.first;
  const problems = [];
  for (const item of unreadVariants(reads, asked))problems.push(`The reviewer never opened ${[!item.shotRead ? `a ${item.viewport} ${item.theme} screenshot (${item.shots.map((file) => basename(file)).join(', ')})` : '', !item.refRead ? `the ${item.theme} reference (${item.refs.map((file) => basename(file)).join(', ')})` : ''].filter(Boolean).join(' or ')}, whatever its text says. Open both and compare them.`);
  for (const item of rest ? pairs.uncovered : []) problems.push(`No ${item.theme} reference for ${item.viewport}: the screenshots ${item.shots.map((file) => basename(file)).join(', ')} have nothing to be compared with. Add the reference image, or take the screenshot out of this check.`);
  for (const item of rest ? pairs.unchecked : []) problems.push(`No ${item.theme} screenshot for ${item.viewport}: the reference ${item.refs.map((file) => basename(file)).join(', ')} was never checked against the build.`);
  for (const item of missingComparisons(reviewText, asked))problems.push(`The review did not compare ${item.viewport} ${item.theme}: it names no line with a screenshot (${item.shots.map((file) => basename(file)).join(', ')}) and a reference (${item.refs.map((file) => basename(file)).join(', ')}) together. Compare them and list the pair under "Compared:".`);
  for (const claim of falseReferenceClaims(reviewText, refs)) problems.push(`The review says there is no ${claim.theme} reference ("${claim.line}"), but ${claim.theme} references exist: ${refs.filter((ref) => parseVariant(ref)?.theme === claim.theme).map((ref) => basename(ref)).join(', ')}.`);
  return { ok: problems.length === 0, problems, warnings: designWarnings({ docs, refs }), pairs };
}

function parseArgs(argv) {
  const args = { command: argv[0], json: false, docs: [], only: [] };
  for (let index = 1; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--shots') args.shots = resolve(argv[(index += 1)]);
    else if (flag === '--refs') args.refs = argv[(index += 1)].split(',').map((item) => item.trim()).filter(Boolean).map((item) => resolve(item));
    else if (flag === '--review') args.review = argv[(index += 1)] === '-' ? '-' : resolve(argv[index]);
    else if (flag === '--docs') args.docs = argv[(index += 1)].split(',').map((item) => resolve(item.trim())).filter(Boolean);
    else if (flag === '--only') args.only = argv[(index += 1)].split(',').map((item) => item.trim()).filter(Boolean);
    else if (flag === '--json') args.json = true;
  }
  return args;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  if (!['pairs', 'verify'].includes(args.command) || !args.shots || !args.refs?.length || (args.command === 'verify' && !args.review)) {
    console.error('usage: design-guard.mjs pairs --shots <dir> --refs <dir> [--docs <files>] [--only <prefixes>] [--json] | verify --review <file> --shots <dir> --refs <dir> ...');
    process.exit(2);
  }
  const keep = onlyFilter(args.only);
  const shots = listImages(args.shots).filter(keep);
  const refs = args.refs.flatMap((dir) => listImages(dir));
  const docs = args.docs.filter((file) => existsSync(file)).map((file) => ({ file: basename(file), text: readFileSync(file, 'utf8') }));
  const reviewText = args.command === 'verify' ? readFileSync(args.review === '-' ? 0 : args.review, 'utf8') : '';
  const result = args.command === 'verify' ? verifyReview({ reviewText, shots, refs, docs }) : { pairs: designPairs({ shots, refs }), warnings: designWarnings({ docs, refs }), problems: [] };
  if (args.command === 'pairs') {
    const { uncovered, unchecked } = result.pairs;
    result.problems = [...uncovered.map((item) => `no ${item.theme} reference for ${item.viewport}`), ...unchecked.map((item) => `no ${item.theme} screenshot for ${item.viewport}`)];
    result.ok = result.problems.length === 0;
  }
  if (args.json) console.log(JSON.stringify(result, null, 2));
  else {
    for (const item of result.pairs.compare) console.log(`compare ${item.viewport} ${item.theme}: ${item.shots.map((file) => basename(file)).join(', ')}  <->  ${item.refs.map((file) => basename(file)).join(', ')}`);
    for (const warning of result.warnings) console.log(`warning: ${warning}`);
    for (const problem of result.problems) console.log(`problem: ${problem}`);
    if (result.ok) console.log('Every design variant has a pair' + (args.command === 'verify' ? ' and the review compared each one.' : '.'));
  }
  process.exit(result.ok ? 0 : 1);
}

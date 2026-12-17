#!/usr/bin/env node
// Exact design values from Figma, saved as a file the workers read instead of prose.
//
// Why this exists: numbers that pass through a person or a model on the way from Figma into text drift.
// A letter spacing that Figma stores as a percent was read as pixels, and a column width was read as the
// width of the phone inside it. This reads the values from the Figma REST API with no model in the loop and
// keeps the unit and the node id next to every number, so a builder never has to guess either.
//
// The plan opts in with one header line:   - Sources: figma <fileKey> nodes 89:23016, 0:1
// A plan without that line is untouched.
//
// Usage: node scripts/figma-spec.mjs [project root]     (needs the FIGMA_TOKEN environment variable)
//        node scripts/figma-spec.mjs design-images --bucket <id> [--root <dir>]   export the `Design images:` of a bucket
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDesignLine } from './design-guard.mjs';
import { EXPORTED_IMAGES, canonicalRoot, planCompleter, planExcerpt } from './factory-guard.mjs';
import { ensureExcluded } from './mcp-capture.mjs';

export const SPEC_FILE = join('design', 'figma-spec.json');
export const RAW_FILE = join('.claude', 'factory', 'figma-raw.json');
export const TOKEN_ENV = 'FIGMA_TOKEN';
const API = 'https://api.figma.com/v1';
const NODE_ID = /^\d+[:-]\d+$/;

const round = (value, places = 3) => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return value;
  const scale = 10 ** places;
  return Math.round(value * scale) / scale;
};

// A link to a frame as Figma's "Copy link" gives it: figma.com/design/<file key>/<name>?node-id=28-11.
const FIGMA_LINK = /figma\.com\/(?:design|file)\/([0-9A-Za-z]{22,128})[^\s)>\]]*?[?&]node-id=(\d+(?:-|:|%3A)\d+)/gi;

/** Every Figma frame the text links to, as `[{ fileKey, node }]`. */
export function figmaLinks(text) {
  return [...String(text ?? '').matchAll(FIGMA_LINK)].map(([, fileKey, node]) => ({ fileKey, node: node.replace(/%3A|-/i, ':') }));
}

/**
 * Where the design is: the plan's `- Sources: figma <fileKey> nodes <id>, <id>` line, or else the Figma links anywhere in
 * the plan (the frames of the first file linked). Null when the plan has neither.
 */
export function parseSourcesLine(planText) {
  const line = String(planText ?? '').split(/\r?\n/).find((text) => /^\s*-\s*Sources:\s*figma\b/i.test(text));
  if (!line) {
    const links = figmaLinks(planText);
    if (!links.length) return null;
    const nodes = links.filter((link) => link.fileKey === links[0].fileKey).map((link) => link.node);
    return { fileKey: links[0].fileKey, nodes: [...new Set(nodes)], line: 'the Figma links of the plan' };
  }
  const found = line.match(/figma\s+([0-9A-Za-z]{22,128})(?:\s+nodes?\s+(.+))?\s*$/i);
  if (!found) return { fileKey: '', nodes: [], line: line.trim() };
  const nodes = (found[2] ?? '')
    .split(/[\s,]+/)
    .filter((id) => NODE_ID.test(id))
    .map((id) => id.replace('-', ':'));
  return { fileKey: found[1], nodes: [...new Set(nodes)], line: line.trim() };
}

const hex = (color, opacity = 1) => {
  const part = (channel) => Math.round(channel * 255).toString(16).padStart(2, '0');
  const alpha = opacity < 1 ? part(opacity) : '';
  return `#${part(color.r)}${part(color.g)}${part(color.b)}${alpha}`;
};

/** First visible solid fill as a hex colour (with alpha when it is not opaque), or undefined. */
const solidFill = (node) => {
  const fill = (node.fills ?? []).find((item) => item.type === 'SOLID' && item.visible !== false);
  if (!fill?.color) return undefined;
  return hex(fill.color, (fill.opacity ?? 1) * (fill.color.a ?? 1));
};

const textOf = (node) => {
  const style = node.style ?? {};
  return {
    characters: node.characters ?? '',
    fontFamily: style.fontFamily,
    fontWeight: style.fontWeight,
    fontSize: round(style.fontSize),
    lineHeightPx: round(style.lineHeightPx),
    lineHeightRatio: style.fontSize && style.lineHeightPx ? round(style.lineHeightPx / style.fontSize, 4) : undefined,
    letterSpacingPx: round(style.letterSpacing ?? 0),
    textCase: style.textCase,
  };
};

const drop = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));

/**
 * Whether a saved spec (design/figma-spec.json, parsed) holds the node with this id, with its whole subtree: the REST answer
 * for a node always carries every descendant, so a node found in the spec has all its own values saved. The id may use a dash.
 */
export function specCovers(spec, nodeId, fileKey) {
  return whyNotCovered(spec, nodeId, fileKey) === null;
}

/**
 * Null when the spec holds the node (and, when `fileKey` is given, is the spec of that file); otherwise a short reason a person
 * can read: the same node id in another Figma file is not the same node.
 */
export function whyNotCovered(spec, nodeId, fileKey) {
  const wanted = String(nodeId ?? '').replace('-', ':');
  if (!wanted) return 'the call names no node id';
  if (!Array.isArray(spec?.frames) || !spec.frames.length) return 'the saved spec holds no nodes';
  if (fileKey && spec.source?.fileKey && spec.source.fileKey !== fileKey) return `the saved spec is of another Figma file (${spec.source.fileKey}, the call asks for ${fileKey})`;
  const seen = (node) => node.id === wanted || (node.children ?? []).some(seen);
  return spec.frames.some(seen) ? null : `node ${wanted} is not in the saved spec (add it to the Sources line of the plan)`;
}

/**
 * The `- Design nodes: 72:18550, 72:19001` line of a bucket block: the node ids of the design this bucket uses (ids of the Sources
 * line of the plan, or below them). Null when the block has no such line, or says `all`: the bucket then gets the whole design.
 */
export function parseNodesLine(blockText) {
  const line = String(blockText ?? '').split(/\r?\n/).find((item) => /^\s*-\s*Design nodes:/i.test(item));
  if (!line) return null;
  const body = line.replace(/^\s*-\s*Design nodes:\s*/i, '');
  if (/^\W*all\b/i.test(body)) return null;
  const ids = [...body.matchAll(/\d+[:-]\d+/g)].map((found) => found[0].replace('-', ':'));
  return ids.length ? [...new Set(ids)] : null;
}

const styleKey = (text) => [text.fontFamily, text.fontWeight, text.fontSize, text.lineHeightPx, text.letterSpacingPx, text.textCase ?? ''].join('|');
const findNode = (nodes, id) => {
  for (const node of nodes ?? []) {
    if (node.id === id) return node;
    const inner = findNode(node.children, id);
    if (inner) return inner;
  }
  return null;
};
const idsUnder = (node, into) => {
  into.add(node.id);
  for (const child of node.children ?? []) idsUnder(child, into);
  return into;
};

/**
 * The saved spec (parsed) cut down to the nodes `wanted` (each with everything below it): the text styles are those used inside
 * them, counted inside them. Returns { spec, ids, found, missing }: `ids` is every node id inside the cut, `missing` the wanted
 * ids the spec does not hold. The file on disk is not touched.
 */
export function scopeSpec(spec, wanted) {
  const found = [];
  const missing = [];
  for (const id of wanted) {
    const node = findNode(spec?.frames, id);
    if (node) found.push(node);
    else missing.push(id);
  }
  const ids = new Set();
  const used = new Map();
  const walk = (node) => {
    if (node.text) {
      const entry = used.get(styleKey(node.text)) ?? { uses: 0, nodes: [] };
      entry.uses += 1;
      if (entry.nodes.length < 5) entry.nodes.push(node.id);
      used.set(styleKey(node.text), entry);
    }
    for (const child of node.children ?? []) walk(child);
  };
  for (const node of found) {
    idsUnder(node, ids);
    walk(node);
  }
  const textStyles = (spec?.textStyles ?? []).filter((style) => used.has(styleKey(style))).map((style) => ({ ...style, ...used.get(styleKey(style)) })).sort((a, b) => b.uses - a.uses);
  return { spec: { ...spec, frames: found, textStyles }, ids, found: found.map((node) => node.id), missing };
}

const visibleOnly = (list) => (list ?? []).filter((item) => item.visible !== false);

/** The first visible fill that is not a plain colour: a gradient with its stops, or an image (only that it is one), else undefined. */
const otherFill = (node) => {
  const fill = visibleOnly(node.fills)[0];
  if (!fill || fill.type === 'SOLID') return undefined;
  if (String(fill.type).startsWith('GRADIENT')) {
    return { type: fill.type, stops: (fill.gradientStops ?? []).map((stop) => ({ position: round(stop.position, 4), color: hex(stop.color, (fill.opacity ?? 1) * (stop.color.a ?? 1)) })) };
  }
  return { type: fill.type };
};

/** The visible solid border: colour, weight, where it sits (INSIDE, CENTER, OUTSIDE), and per-side weights when they differ. */
const strokeOf = (node) => {
  const stroke = visibleOnly(node.strokes).find((item) => item.type === 'SOLID' && item.color);
  if (!stroke) return undefined;
  const sides = ['Top', 'Right', 'Bottom', 'Left'].map((side) => node.individualStrokeWeights?.[side.toLowerCase()]);
  const uneven = sides.every((value) => typeof value === 'number') && new Set(sides).size > 1;
  return drop({
    color: hex(stroke.color, (stroke.opacity ?? 1) * (stroke.color.a ?? 1)),
    weight: round(node.strokeWeight),
    align: node.strokeAlign,
    weights: uneven ? { top: round(sides[0]), right: round(sides[1]), bottom: round(sides[2]), left: round(sides[3]) } : undefined,
  });
};

/** Shadows and blurs, visible ones only, in the order Figma paints them. */
const effectsOf = (node) => visibleOnly(node.effects).map((effect) => {
  if (effect.type === 'DROP_SHADOW' || effect.type === 'INNER_SHADOW') {
    return drop({ type: effect.type, color: effect.color ? hex(effect.color, effect.color.a ?? 1) : undefined, x: round(effect.offset?.x ?? 0), y: round(effect.offset?.y ?? 0), blur: round(effect.radius ?? 0), spread: round(effect.spread ?? 0) });
  }
  return { type: effect.type, radius: round(effect.radius ?? 0) };
});

const convert = (node, parentBox, styles) => {
  const box = node.absoluteBoundingBox;
  const out = { id: node.id, name: node.name, type: node.type };
  if (node.visible === false) out.visible = false;
  if (box) {
    // Relative to the parent; the top node has none, so it keeps its canvas position.
    out.x = round(box.x - (parentBox?.x ?? 0));
    out.y = round(box.y - (parentBox?.y ?? 0));
    out.width = round(box.width);
    out.height = round(box.height);
  }
  if (node.type === 'TEXT') {
    out.text = drop(textOf(node));
    const key = [out.text.fontFamily, out.text.fontWeight, out.text.fontSize, out.text.lineHeightPx, out.text.letterSpacingPx, out.text.textCase ?? ''].join('|');
    const entry = styles.get(key) ?? { ...drop({ ...out.text, characters: undefined }), uses: 0, nodes: [] };
    entry.uses += 1;
    if (entry.nodes.length < 5) entry.nodes.push(node.id);
    styles.set(key, entry);
  }
  const fill = solidFill(node);
  if (fill && node.type !== 'TEXT') out.fill = fill;
  if (node.type === 'TEXT' && fill) out.text.color = fill;
  const gradientOrImage = otherFill(node);
  if (gradientOrImage) out.fillOther = gradientOrImage;
  const stroke = strokeOf(node);
  if (stroke) out.stroke = stroke;
  const effects = effectsOf(node);
  if (effects.length) out.effects = effects;
  if (typeof node.cornerRadius === 'number' && node.cornerRadius > 0) out.cornerRadius = round(node.cornerRadius);
  const corners = node.rectangleCornerRadii;
  if (Array.isArray(corners) && corners.length === 4 && new Set(corners).size > 1) out.cornerRadii = corners.map((value) => round(value));
  if (typeof node.opacity === 'number' && node.opacity < 1) out.opacity = round(node.opacity);
  if (node.layoutMode && node.layoutMode !== 'NONE') {
    out.layout = drop({
      mode: node.layoutMode,
      gap: round(node.itemSpacing),
      paddingTop: round(node.paddingTop),
      paddingRight: round(node.paddingRight),
      paddingBottom: round(node.paddingBottom),
      paddingLeft: round(node.paddingLeft),
    });
  }
  if (node.children?.length) out.children = node.children.map((child) => convert(child, box, styles));
  return out;
};

/**
 * The saved spec from the REST answer for the requested nodes.
 * `answer` is the body of GET /v1/files/:key/nodes: { name, nodes: { <id>: { document } } }.
 */
export function buildSpec({ fileKey, nodes, answer, fetchedAt = new Date().toISOString() }) {
  const styles = new Map();
  const frames = nodes.map((id) => convert(answer.nodes[id].document, null, styles));
  return {
    source: { tool: 'figma-rest-api', fileKey, fileName: answer.name, nodes, fetchedAt, ...drop({ version: answer.version, lastModified: answer.lastModified }) },
    units: {
      length: 'px',
      letterSpacing: 'px, as Figma renders it. The Figma UI and the variables API show letter spacing as a percent of the font size; this file holds the computed pixels.',
      lineHeight: 'lineHeightPx in px, lineHeightRatio is lineHeightPx / fontSize',
      position: 'x and y are relative to the parent node; the top nodes keep their canvas position',
    },
    textStyles: [...styles.values()].sort((a, b) => b.uses - a.uses),
    frames,
  };
}

const explain = (status, body) => {
  if (status === 403 || status === 401) return `Figma rejected the token (${status}): it is wrong, expired, or has no access to this file.`;
  if (status === 404) return 'Figma says the file or a node was not found (404): check the file key and node ids in the Sources line.';
  if (status === 429) return 'Figma rate limit (429): wait a minute and start the script again.';
  return `Figma answered ${status}${body ? `: ${String(body).slice(0, 200)}` : ''}.`;
};

// The rule of design-guard.mjs for the name of a reference image (device, width, theme): an image with another name is silently
// ignored there, so a name that does not fit is refused here.
const REFERENCE_NAME = /(?:^|[-_.])(web|desktop|phone|mobile|tablet)[-_]?(\d{3,4})[-_](light|dark)$/i;
const isPng = (bytes) => bytes.length > 8 && bytes.readUInt32BE(0) === 0x89504e47;

/**
 * The `- Design images: 28:11 = mobile-360-dark, 30:275 = mobile-360-light` line of a bucket block: the Figma node to export and the
 * name of the reference image it becomes in the bucket's `Design:` folder (`.png` is added). Null when the block has no such line.
 * Returns { images: [{ node, name }], problems }: a part that is not `<node id> = <name>`, a name the design guard would not
 * recognise, or a name used twice is a problem. `- Design images: none` says on purpose that the bucket exports nothing (it uses
 * the images other buckets exported): `{ images: [], problems: [], none: true }`, so a planner never needs a sentence there.
 */
export function parseImagesLine(blockText) {
  const line = String(blockText ?? '').split(/\r?\n/).find((item) => /^\s*-\s*Design images:/i.test(item));
  if (!line) return null;
  const images = [];
  const problems = [];
  const text = line.replace(/^\s*-\s*Design images:\s*/i, '');
  if (/^(?:none|n\/a)\.?\s*$/i.test(text)) return { images, problems, none: true };
  for (const part of text.split(/[;,]/).map((item) => item.trim()).filter(Boolean)) {
    const found = part.match(/^(\d+[:-]\d+)\s*(?:=>|->|=)\s*([\w.-]+?)(?:\.png)?$/i);
    if (!found) problems.push(`"${part}" is not "<node id> = <image name>"`);
    else if (!REFERENCE_NAME.test(found[2])) problems.push(`"${found[2]}" does not end in <device>-<width>-<theme> (device: web, desktop, phone, mobile or tablet; theme: light or dark), so the design guard would ignore it`);
    else if (images.some((item) => item.name.toLowerCase() === found[2].toLowerCase())) problems.push(`"${found[2]}" is used for two nodes`);
    else images.push({ node: found[1].replace('-', ':'), name: found[2] });
  }
  if (!images.length && !problems.length) problems.push('the line names no image');
  return { images, problems };
}

/**
 * Exports the nodes as PNGs at scale 1 (the size of the frame) with GET /v1/images/:key, and downloads them. No model is involved.
 * Returns { files: [{ node, name, bytes }], failed: [{ node, reason }] }. Throws an Error whose message names the cause, like
 * fetchNodes. The download link is Figma's storage: the token is not sent to it.
 */
export async function fetchReferenceImages({ fileKey, images, token, fetchImpl = globalThis.fetch, apiBase = API }) {
  if (typeof fetchImpl !== 'function') throw new Error('This Node.js has no fetch: use Node 18 or newer.');
  const url = `${apiBase}/images/${encodeURIComponent(fileKey)}?ids=${images.map((item) => encodeURIComponent(item.node)).join(',')}&format=png&scale=1`;
  let response;
  try {
    response = await fetchImpl(url, { headers: { 'X-Figma-Token': token } });
  } catch (error) {
    throw new Error(`Could not reach Figma (${error.message}).`);
  }
  if (!response.ok) throw new Error(explain(response.status, await response.text().catch(() => '')));
  const answer = await response.json();
  if (answer.err) throw new Error(`Figma could not export the images: ${answer.err}.`);
  const files = [];
  const failed = [];
  for (const item of images) {
    const link = answer.images?.[item.node];
    if (!link) {
      failed.push({ node: item.node, reason: 'Figma could not render this node (is the id right, and is the node visible?)' });
      continue;
    }
    try {
      const got = await fetchImpl(link);
      if (!got.ok) {
        failed.push({ node: item.node, reason: `the download answered ${got.status}` });
        continue;
      }
      const bytes = Buffer.from(await got.arrayBuffer());
      if (isPng(bytes)) files.push({ ...item, bytes });
      else failed.push({ node: item.node, reason: 'the download is not a PNG' });
    } catch (error) {
      failed.push({ node: item.node, reason: `the download failed (${error.message})` });
    }
  }
  return { files, failed };
}

// An exported image is a build input, like design/sources/: left visible to git it is committed with its bucket and stays on the
// main branch for good. Only the exported files are excluded, so an image the owner puts in the same folder is still theirs to commit.
function keepExportsOutOfGit(root, paths) {
  if (!paths.length) return;
  try {
    if (JSON.parse(readFileSync(join(root, '.claude', 'orchestrator.json'), 'utf8')).commitDesignSources) return;
  } catch {
    // No orchestrator file, or one that does not parse: the default applies.
  }
  ensureExcluded(root, paths);
  // The run deletes these when it is finished; the list is how it tells them from images the owner put in the folder.
  mkdirSync(dirname(join(root, EXPORTED_IMAGES)), { recursive: true });
  appendFileSync(join(root, EXPORTED_IMAGES), paths.map((path) => `${path}\n`).join(''));
}

/**
 * Creates the reference images of a bucket that are not in its `Design:` folder yet, from its `Design images:` line, so a plan that
 * starts from a Figma link needs no hand-made design pack. An image that is there is never overwritten. A bucket without the
 * line is untouched. Returns { ok: true, created: [names] } or { ok: false, reason, next }; when some nodes fail, the ones that
 * worked are still saved (the next start asks only for the missing ones).
 */
export async function exportDesignReferences({ root, dir, dirs = [], blockText, fileKey, env = process.env, fetchImpl, apiBase }) {
  const parsed = parseImagesLine(blockText);
  if (!parsed || parsed.none) return { ok: true, created: [] };
  if (parsed.problems.length) return { ok: false, reason: `Design images: ${parsed.problems[0]}.`, next: 'Fix the "Design images:" line of the bucket (<node id> = <device>-<width>-<theme>, for example 28:11 = mobile-360-dark), then start the script again.' };
  if (!dir) return { ok: false, reason: 'Design images: the bucket has a "Design images:" line but no "Design:" line to say which folder they go in.', next: 'Add a "Design: <folder>" line to the bucket, then start the script again.' };
  const base = resolve(root);
  const folder = resolve(base, dir);
  if (folder !== base && !folder.startsWith(base + sep)) return { ok: false, reason: `Design images: the folder ${dir} is outside the project.`, next: 'Use a folder inside the project, then start the script again.' };
  // With several folders on the Design line, an image any of them holds is there; a missing one goes into the first.
  const others = dirs.map((item) => resolve(base, item)).filter((item) => item === base || item.startsWith(base + sep));
  const missing = parsed.images.filter((item) => ![folder, ...others].some((place) => existsSync(join(place, `${item.name}.png`))));
  if (!missing.length) return { ok: true, created: [] };
  if (!fileKey) return { ok: false, reason: 'Design images: no Figma file is named.', next: 'Add a "- Sources: figma <fileKey> nodes <id>, <id>" line to the plan, or put the images in the folder yourself, then start the script again.' };
  const token = env[TOKEN_ENV];
  if (!token) return { ok: false, reason: `Design images: the bucket needs ${missing.length} reference image(s) from Figma, but the ${TOKEN_ENV} environment variable is not set.`, next: `Set ${TOKEN_ENV} (a Figma personal access token, scope file_content:read) for this terminal, or put the images in ${dir} yourself, then start the script again. The factory never prints or stores the token.` };
  let result;
  try {
    result = await fetchReferenceImages({ fileKey, images: missing, token, fetchImpl, apiBase });
  } catch (error) {
    return { ok: false, reason: `Design images: ${error.message}`, next: 'Check the token and the file key, then start the script again. Images already in the folder are kept.' };
  }
  mkdirSync(folder, { recursive: true });
  for (const file of result.files) writeFileSync(join(folder, `${file.name}.png`), file.bytes);
  keepExportsOutOfGit(base, result.files.map((file) => relative(base, join(folder, `${file.name}.png`)).split(sep).join('/')));
  if (result.failed.length) return { ok: false, reason: `Design images: ${result.failed.map((item) => `${item.node}: ${item.reason}`).join('; ')}.`, next: 'Fix the node ids of the "Design images:" line (the ones that worked are saved), then start the script again.' };
  return { ok: true, created: result.files.map((file) => `${file.name}.png`) };
}

/** GET /v1/files/:key/nodes for the given ids. Throws an Error whose message names the cause. */
export async function fetchNodes({ fileKey, nodes, token, fetchImpl = globalThis.fetch, apiBase = API }) {
  if (typeof fetchImpl !== 'function') throw new Error('This Node.js has no fetch: use Node 18 or newer.');
  const url = `${apiBase}/files/${encodeURIComponent(fileKey)}/nodes?ids=${nodes.map(encodeURIComponent).join(',')}`;
  let response;
  try {
    response = await fetchImpl(url, { headers: { 'X-Figma-Token': token } });
  } catch (error) {
    throw new Error(`Could not reach Figma (${error.message}).`);
  }
  if (!response.ok) throw new Error(explain(response.status, await response.text().catch(() => '')));
  const answer = await response.json();
  const missing = nodes.filter((id) => !answer.nodes?.[id]?.document);
  if (missing.length) throw new Error(`Figma has no node ${missing.join(', ')} in this file: check the Sources line and the "Design nodes" lines.`);
  return answer;
}

/**
 * Connect to the design source named in the plan and read the exact values.
 * Returns { skipped: true } when the plan names no source, { ok: true, spec, raw } on success, or
 * { ok: false, reason, next } when the run cannot start without a person (a missing or rejected token).
 */
export async function connectSources({ planText, env = process.env, fetchImpl, apiBase, now, extraNodes = [] } = {}) {
  const sources = parseSourcesLine(planText);
  if (!sources) return { skipped: true };
  // The nodes a bucket names under "Design nodes" or "Design images" that the Sources line does not cover (and that are not inside a
  // frame it covers) are read with it: one saved design for the whole plan, so a bucket never works without its own values.
  const extras = [...new Set(extraNodes.map((id) => String(id).replace('-', ':')).filter((id) => NODE_ID.test(id)))].filter((id) => !sources.nodes.includes(id));
  if (!sources.fileKey || !sources.nodes.length) {
    return {
      ok: false,
      reason: `Sources: the line "${sources.line}" needs a Figma file key and at least one node id.`,
      next: 'Write it as "- Sources: figma <fileKey> nodes 89:23016, 0:1" in the plan header, then start the script again.',
    };
  }
  const token = env[TOKEN_ENV];
  if (!token) {
    return {
      ok: false,
      reason: `Sources: the plan names a Figma file, but the ${TOKEN_ENV} environment variable is not set.`,
      next: `Create a Figma personal access token that can read the file (Figma, Settings, Security, Personal access tokens, scope file_content:read), set it as the environment variable ${TOKEN_ENV} for this terminal, then start the script again. The factory never prints or stores the token.`,
    };
  }
  try {
    const nodes = [...sources.nodes, ...extras];
    const raw = await fetchNodes({ fileKey: sources.fileKey, nodes, token, fetchImpl, apiBase });
    const spec = buildSpec({ fileKey: sources.fileKey, nodes, answer: raw, fetchedAt: now });
    return { ok: true, spec, raw, extraNodes: extras };
  } catch (error) {
    return {
      ok: false,
      reason: `Sources: ${error.message}`,
      next: `Fix the cause named above (the token is read from ${TOKEN_ENV}), then start the script again.`,
    };
  }
}

/**
 * Every design node the plan names anywhere: the ids of each bucket's "Design nodes:" line and the node ids of each "Design images:"
 * line (`57:15730 = free-phone-360-dark`). A "Design nodes: all" line names none. Colon form, in order, without repeats.
 */
export function planDesignNodes(planText) {
  // A frame linked in a bucket is needed too, in the file the plan reads its design from.
  const fileKey = parseSourcesLine(planText)?.fileKey;
  const ids = figmaLinks(planText).filter((link) => link.fileKey === fileKey).map((link) => link.node);
  for (const line of String(planText ?? '').split(/\r?\n/)) {
    if (/^\s*-\s*Design nodes:/i.test(line)) {
      if (/^\W*all\b/i.test(line.replace(/^\s*-\s*Design nodes:/i, ''))) continue;
      for (const id of line.replace(/^\s*-\s*Design nodes:/i, '').match(/\d+[:-]\d+/g) ?? []) ids.push(id.replace('-', ':'));
    } else if (/^\s*-\s*Design images:/i.test(line)) {
      for (const match of line.matchAll(/(\d+[:-]\d+)\s*=/g)) ids.push(match[1].replace('-', ':'));
    }
  }
  return [...new Set(ids)];
}

/**
 * The design nodes of the plan that the saved spec does not have (a node inside a saved frame counts as saved). With no saved spec
 * every node of the plan is missing.
 */
export function missingDesignNodes(planText, spec) {
  const wanted = planDesignNodes(planText);
  if (!wanted.length) return [];
  if (!spec) return wanted;
  return scopeSpec(spec, wanted).missing;
}

/**
 * The extra nodes for connectSources: the nodes the saved spec was read with before (so a refresh never drops one) and the nodes
 * of the plan it does not have yet. connectSources leaves out the ones the Sources line already names.
 */
export function extraNodesFor(planText, spec) {
  return [...new Set([...(spec?.source?.nodes ?? []), ...missingDesignNodes(planText, spec)])];
}

/** The saved spec of a project, or null when there is none or it cannot be read. */
export function readSavedSpec(root) {
  try {
    return JSON.parse(readFileSync(join(root, SPEC_FILE), 'utf8'));
  } catch {
    return null;
  }
}

/** Writes the spec into the project (tracked, so later work can reuse it) and the raw answer beside the run state. */
export function saveSpec(root, { spec, raw }) {
  for (const [file, data] of [[SPEC_FILE, spec], [RAW_FILE, raw]]) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
  }
  return { spec: SPEC_FILE, raw: RAW_FILE };
}

/** The text of the saved spec for a worker prompt: every text style, with the node ids that use it. */
export function specSummary(spec) {
  const lines = [`Design values read from Figma file ${spec.source.fileKey} on ${spec.source.fetchedAt}. Use these exact numbers, never numbers from prose.`];
  for (const style of spec.textStyles) {
    lines.push(`- ${style.fontFamily} ${style.fontWeight}, size ${style.fontSize}, line height ${style.lineHeightPx} px, letter spacing ${style.letterSpacingPx} px${style.textCase ? `, ${style.textCase}` : ''} (${style.uses} uses, e.g. node ${style.nodes[0]})`);
  }
  return lines.join('\n');
}

/**
 * `node scripts/figma-spec.mjs design-images --bucket <id> [--root <dir>]`: the export of the `Design images:` line of one bucket
 * (exportDesignReferences), for a manager that does not run the driver's bucket loop. Exit 0: the images are there (or the bucket
 * asks for none); 1: they could not be exported (the reason and the fix are printed); 2: no bucket given.
 */
export async function designImagesCommand(argv, env = process.env) {
  const value = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  const root = canonicalRoot(value('--root') ?? '.');
  const bucket = value('--bucket');
  if (!bucket) {
    console.error('design-images needs --bucket <id>');
    return 2;
  }
  let planText;
  try {
    planText = readFileSync(join(root, 'PLAN.md'), 'utf8');
  } catch {
    console.error(`There is no PLAN.md in ${root}.`);
    return 1;
  }
  // A plain plan has no `Design images:` line of its own: it is filled in, as for `plan-excerpt` and the driver.
  const block = planExcerpt((await planCompleter(root)).complete(planText), bucket);
  let fileKey = parseSourcesLine(planText)?.fileKey;
  try {
    fileKey = JSON.parse(readFileSync(join(root, '.claude', 'factory', 'driver-state.json'), 'utf8')).sources?.fileKey ?? fileKey;
  } catch {
    // No run state yet: the plan's Sources line names the file.
  }
  const design = parseDesignLine(block);
  const dir = design?.dir;
  const result = await exportDesignReferences({ root, dir, dirs: design?.dirs, blockText: block, fileKey, env, apiBase: env.FIGMA_API_BASE });
  if (!result.ok) {
    console.error(`${result.reason}\nWhat to do next: ${result.next}`);
    return 1;
  }
  console.log(result.created.length ? `Exported ${result.created.length} reference image(s) from Figma into ${dir}: ${result.created.join(', ')}.` : 'Nothing to export: the bucket has no "Design images:" line, or its images are already in the folder.');
  return 0;
}

async function main() {
  if (process.argv[2] === 'design-images') {
    process.exitCode = await designImagesCommand(process.argv.slice(3));
    return;
  }
  const root = resolve(process.argv[2] ?? '.');
  const planText = readFileSync(join(root, 'PLAN.md'), 'utf8');
  const result = await connectSources({ planText, extraNodes: extraNodesFor(planText, readSavedSpec(root)) });
  if (result.skipped) return console.log('The plan has no "- Sources: figma ..." line: nothing to read.');
  if (!result.ok) {
    console.error(`${result.reason}\n${result.next}`);
    process.exitCode = 1;
    return;
  }
  const saved = saveSpec(root, result);
  console.log(`Saved ${saved.spec} (${result.spec.textStyles.length} text styles) and ${saved.raw}.`);
}

/** True when started directly, also through a symlink or a short Windows path (see the other shipped scripts). */
function startedDirectly() {
  try {
    return realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (process.argv[1] && startedDirectly()) main();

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
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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

/** The plan's `- Sources: figma <fileKey> nodes <id>, <id>` line, or null when the plan has none. */
export function parseSourcesLine(planText) {
  const line = String(planText ?? '').split(/\r?\n/).find((text) => /^\s*-\s*Sources:\s*figma\b/i.test(text));
  if (!line) return null;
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
  if (status === 403) return 'Figma rejected the token (403): it is wrong, expired, or has no access to this file.';
  if (status === 404) return 'Figma says the file or a node was not found (404): check the file key and node ids in the Sources line.';
  if (status === 429) return 'Figma rate limit (429): wait a minute and start the script again.';
  return `Figma answered ${status}${body ? `: ${String(body).slice(0, 200)}` : ''}.`;
};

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
  if (missing.length) throw new Error(`Figma has no node ${missing.join(', ')} in this file: check the Sources line.`);
  return answer;
}

/**
 * Connect to the design source named in the plan and read the exact values.
 * Returns { skipped: true } when the plan names no source, { ok: true, spec, raw } on success, or
 * { ok: false, reason, next } when the run cannot start without a person (a missing or rejected token).
 */
export async function connectSources({ planText, env = process.env, fetchImpl, apiBase, now } = {}) {
  const sources = parseSourcesLine(planText);
  if (!sources) return { skipped: true };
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
    const raw = await fetchNodes({ fileKey: sources.fileKey, nodes: sources.nodes, token, fetchImpl, apiBase });
    const spec = buildSpec({ fileKey: sources.fileKey, nodes: sources.nodes, answer: raw, fetchedAt: now });
    return { ok: true, spec, raw };
  } catch (error) {
    return {
      ok: false,
      reason: `Sources: ${error.message}`,
      next: `Fix the cause named above (the token is read from ${TOKEN_ENV}), then start the script again.`,
    };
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

async function main() {
  const root = resolve(process.argv[2] ?? '.');
  const planText = readFileSync(join(root, 'PLAN.md'), 'utf8');
  const result = await connectSources({ planText });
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

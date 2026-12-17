#!/usr/bin/env node
// The plan audit: reads PLAN.md and the saved design values (design/figma-spec.json) and warns, before the first
// bucket, about what the plan leaves open or gets wrong. It never stops a run and never calls Figma.
//
//   node scripts/plan-audit.mjs [--root <dir>]     writes .claude/factory/plan-audit.md and prints the warnings

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bucketText, parseBucketMap } from './factory-guard.mjs';
import { parseDesignLine } from './design-guard.mjs';
import { parseSourcesLine, readSavedSpec } from './figma-spec.mjs';

export const REPORT_FILE = join('.claude', 'factory', 'plan-audit.md');

const CONTAINERS = new Set(['DOCUMENT', 'CANVAS', 'SECTION']);
const SCREENS = new Set(['FRAME', 'COMPONENT', 'COMPONENT_SET', 'INSTANCE']);
const MIN_WIDTH = 320;
const MAX_WIDTH = 3840;
const MAX_LABEL_WORDS = 5;

// "at 1920", "at 360 and 834", "1440 wide", "Mobile 360", and the width inside a reference name ("web-1920-dark").
const WIDTH_PHRASES = [
  /\b(?:at|widths?|viewports?|desktop|tablet|mobile|phone)\s+(\d{3,4}(?:\s*(?:,|and|or|&|\/)\s*\d{3,4})*)(?![\w.])/gi,
  /\b(\d{3,4})\s*(?:px\s+)?wide\b/gi,
  /\b(?:web|desktop|phone|mobile|tablet)[-_](\d{3,4})[-_](?:light|dark)\b/gi,
];
const REFERENCE = /(\d+[:-]\d+)\s*=\s*[\w.-]*?(?:web|desktop|phone|mobile|tablet)[-_]?(\d{3,4})[-_](?:light|dark)\b/gi;

const normal = (value) => String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
const nodeIds = (value) => [...String(value).matchAll(/(?<![\d.])(\d+:\d+)(?![\d])/g)].map((match) => match[1]);
const listed = (values) => [...values].sort((a, b) => a - b).join(', ');

/** The screens the saved values hold: the frames themselves, and those inside sections and pages. */
function screens(spec) {
  const found = new Map();
  const walk = (node, ancestors, inside) => {
    if (node.visible === false) return;
    if (CONTAINERS.has(node.type)) {
      for (const child of node.children ?? []) walk(child, [...ancestors, node.id], true);
      return;
    }
    if (inside && !SCREENS.has(node.type)) return;
    if (!found.has(node.id)) found.set(node.id, { id: node.id, name: node.name, width: Math.round(node.width ?? 0), ancestors });
  };
  for (const node of spec?.frames ?? []) walk(node, [], false);
  return [...found.values()];
}

function drawnTexts(spec) {
  const texts = [];
  const walk = (node) => {
    texts.push(normal(node.name));
    if (node.text) texts.push(normal(node.text.characters));
    for (const child of node.children ?? []) walk(child);
  };
  for (const node of spec?.frames ?? []) walk(node);
  return texts.join('\n');
}

/** Node ids a plan text names. A Figma link, a `Design nodes:` line and a `Design images:` line write them with a dash. */
function namedNodes(value) {
  const ids = new Set(nodeIds(value));
  for (const match of String(value).matchAll(/[?&]node-id=(\d+)-(\d+)/g)) ids.add(`${match[1]}:${match[2]}`);
  for (const line of String(value).split('\n')) {
    if (!/^\s*-\s*Design (?:nodes|images):/i.test(line)) continue;
    for (const match of line.matchAll(/(?<![\w.])(\d+)-(\d+)(?=\s*(?:,|=|$))/g)) ids.add(`${match[1]}:${match[2]}`);
  }
  return ids;
}

/** The lines that put something out of scope, and the list under an "Out of scope" heading or label. */
function outOfScopeText(planText) {
  const kept = [];
  let under = false;
  for (const line of String(planText).split(/\r?\n/)) {
    const label = /^\s*(?:#{2,4}\s+|\*\*)\s*Out of scope\b/i.test(line);
    if (label) under = true;
    else if (/^\s*(?:#{1,4}\s|\*\*)/.test(line)) under = false;
    if (under || /\bout of scope\b/i.test(line)) kept.push(line);
  }
  return kept.join('\n');
}

function widthsPhrased(line) {
  const widths = [];
  for (const phrase of WIDTH_PHRASES) {
    for (const match of line.matchAll(phrase)) {
      for (const value of match[1].match(/\d+/g)) {
        const width = Number(value);
        if (width >= MIN_WIDTH && width <= MAX_WIDTH) widths.push(width);
      }
    }
  }
  return widths;
}

// Any mention counts when asking whether a bucket's text names a width the design has.
const widthsSaid = (block, drawn) => {
  const prose = block.split('\n').filter((line) => !/^\s*-\s*Design (?:nodes|images):/i.test(line)).join('\n');
  return new Set([...drawn].filter((width) => new RegExp(`(?<!\\d|\\d:|\\.)${width}(?!\\d|:\\d)`).test(prose)));
};

const QUOTED = /"([^"\n]+)"|“([^”\n]+)”/g;
const quoted = (line) => [...line.matchAll(QUOTED)].map((match) => ({ label: (match[1] ?? match[2]).trim(), before: line.slice(0, match.index) }));

/** Text a journey types in is the user's, not the design's. */
const typedTexts = (planText) => new Set(planText.split(/\r?\n/).flatMap((line) =>
  quoted(line).filter(({ before }) => /\b(?:search(?: for)?|type|enter)\s*$/i.test(before)).map(({ label }) => normal(label))));

/** Quoted strings short enough to be a label on a screen, except one the plan says must be gone ("no …"). */
function quotedLabels(line) {
  const labels = [];
  for (const { label, before } of quoted(line)) {
    if (/\bno\s*$/i.test(before)) continue;
    if (label.length < 2 || !/\p{L}/u.test(label) || /…|\.\.\./.test(label)) continue;
    if (label.split(/\s+/).length > MAX_LABEL_WORDS || /^[A-Z] /.test(label)) continue;
    labels.push(label);
  }
  return labels;
}

function intentAnchor(planText) {
  return String(planText).match(/^##\s+Intent Anchor\s*$([\s\S]*?)(?=^##\s|(?![\s\S]))/im)?.[1] ?? '';
}

const saysStartPage = (anchor) => anchor.split('\n').some((line) =>
  /(?<![\w/.])`?\/`?(?=[\s,.;:)]|$)/.test(line) && (line.replace(/\*\*Entry point\*\*|entry point|`[^`]*`/gi, '').match(/\p{L}{2,}/gu) ?? []).length >= 2);

// How many items something has. Only the navigation and tabs: their design nodes are named so, and their items hold text.
const NUMBERS = ['two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
const COUNT = `(\\d{1,2}|${NUMBERS.join('|')})`;
const COUNTED = [
  { noun: 'nav items', node: /\b(?:nav|navigation|navbar|menu)\b/i, phrases: [`${COUNT}\\s+(?:main\\s+)?(?:nav|navigation|menu)\\s+(?:items|links|entries)`, `\\b(?:nav|navigation|navbar|menu)(?:\\s+bar)?\\s+(?:with|has|of)\\s+${COUNT}\\s+(?:items|links|entries)`] },
  { noun: 'tabs', node: /\btabs\b|\btab ?bar\b/i, phrases: [`${COUNT}\\s+tabs\\b`] },
];
// "the first two tabs" counts a part, not all of them.
const PART = /\b(?:first|last|other|next|remaining)\s*$/i;

function counted(line, { phrases }) {
  const found = [];
  for (const phrase of phrases) {
    for (const match of line.matchAll(new RegExp(`(?<![\\w.])${phrase}`, 'gi'))) {
      if (PART.test(line.slice(0, match.index))) continue;
      const word = NUMBERS.indexOf(match[1].toLowerCase());
      found.push(word === -1 ? Number(match[1]) : word + 2);
    }
  }
  return found;
}

const holdsText = (node) => node.visible !== false && (Boolean(node.text) || (node.children ?? []).some(holdsText));

/** The items of a container: its visible children that hold text, looking through wrappers with only one such child. */
function itemCount(node) {
  const items = (node.children ?? []).filter(holdsText);
  return items.length === 1 ? itemCount(items[0]) : items.length;
}

/** The outermost drawn nodes whose name matches, with at least two items. */
function containers(nodes, name) {
  const found = [];
  const walk = (node) => {
    if (node.visible === false) return;
    const count = name.test(node.name ?? '') ? itemCount(node) : 0;
    if (count >= 2) found.push({ name: node.name, count });
    else for (const child of node.children ?? []) walk(child);
  };
  for (const node of nodes) walk(node);
  return found;
}

function nodesById(spec) {
  const found = new Map();
  const walk = (node) => {
    found.set(node.id, node);
    for (const child of node.children ?? []) walk(child);
  };
  for (const node of spec?.frames ?? []) walk(node);
  return found;
}

export function auditPlan({ planText, spec }) {
  const plan = String(planText ?? '');
  const warnings = [];
  const warn = (type, text) => warnings.push({ type, text });
  const buckets = parseBucketMap(plan).map((bucket) => ({ ...bucket, text: bucketText(plan, bucket.id) }));
  const anchor = intentAnchor(plan);
  const showsScreens = buckets.some((bucket) => parseDesignLine(bucket.text) || /^\s*-\s*E2E:\s*yes\b/im.test(bucket.text));

  if (showsScreens && !saysStartPage(anchor)) {
    warn('entry-point-route', 'The Intent Anchor does not say in one sentence what the start page shows, for example: "**Entry point**: `/` shows the main table."');
  }
  if (!spec && plan.split(/\r?\n/).some((line) => /^\s*-\s*Sources:/i.test(line) && parseSourcesLine(line))) {
    warn('no-design-values', 'The plan has a Sources line but the design values were never read, so frames, widths and labels were not compared (run the driver with --sources-only).');
  }

  const outside = namedNodes(outOfScopeText(plan));
  const named = buckets.map((bucket) => ({ id: bucket.id, ids: namedNodes(bucket.text) }));
  const frames = screens(spec).map(({ id, name, width, ancestors }) => {
    const chain = [id, ...ancestors];
    return {
      id, name, width,
      buckets: named.filter((bucket) => chain.some((node) => bucket.ids.has(node))).map((bucket) => bucket.id),
      outOfScope: chain.some((node) => outside.has(node)),
    };
  });
  for (const frame of frames) {
    if (!frame.buckets.length && !frame.outOfScope) warn('frame-uncovered', `Frame ${frame.id} (${frame.name}) is in no bucket and on no "Out of scope" line.`);
  }
  if (!frames.length) return { frames, warnings };

  const drawn = new Set(frames.map((frame) => frame.width).filter((width) => width >= MIN_WIDTH));
  const texts = drawnTexts(spec);
  const typed = typedTexts(plan);
  const pending = buckets.filter((bucket) => bucket.pending);
  const undrawnWidths = new Map();
  const undrawnLabels = new Map();
  const note = (map, key, where) => map.set(key, (map.get(key) ?? new Set()).add(where));
  for (const [where, part] of [['the Intent Anchor', anchor], ...pending.map((bucket) => [`bucket ${bucket.id}`, bucket.text])]) {
    for (const line of part.split('\n')) {
      if (/\bout of scope\b|\bnot compared\b|\bknown gap\b/i.test(line)) continue;
      for (const width of widthsPhrased(line)) if (!drawn.has(width)) note(undrawnWidths, width, where);
      for (const label of quotedLabels(line)) if (!typed.has(normal(label)) && !texts.includes(normal(label))) note(undrawnLabels, label, where);
    }
  }
  for (const [width, where] of undrawnWidths) warn('width-not-drawn', `No frame is ${width} wide (the design has ${listed(drawn)}); named in ${[...where].join(', ')}.`);
  for (const [label, where] of undrawnLabels) warn('label-not-drawn', `No frame holds the text "${label}"; quoted in ${[...where].join(', ')}.`);

  // A count is compared with the containers in the bucket's own frames, or in every frame when it names none.
  const nodes = nodesById(spec);
  for (const [where, part, id] of [['the Intent Anchor', anchor, null], ...pending.map((bucket) => [`bucket ${bucket.id}`, bucket.text, bucket.id])]) {
    const own = frames.filter((frame) => frame.buckets.includes(id)).map((frame) => nodes.get(frame.id));
    const roots = own.length ? own : spec.frames;
    const said = new Set();
    for (const line of part.split('\n')) {
      if (/\bout of scope\b|\bnot compared\b|\bknown gap\b/i.test(line)) continue;
      for (const kind of COUNTED) {
        for (const number of counted(line, kind)) {
          const drawnOnes = containers(roots, kind.node);
          if (!drawnOnes.length || drawnOnes.some((one) => one.count === number) || said.has(`${kind.noun} ${number}`)) continue;
          said.add(`${kind.noun} ${number}`);
          const shown = [...new Set(drawnOnes.map((one) => `"${one.name}" with ${one.count}`))].join(', ');
          warn('count-differs', `The plan says ${number} ${kind.noun}, and the design draws ${shown}; named in ${where}.`);
        }
      }
    }
  }

  for (const bucket of pending) {
    const said = widthsSaid(bucket.text, drawn);
    if (parseDesignLine(bucket.text)) {
      const own = frames.filter((frame) => frame.buckets.includes(bucket.id)).map((frame) => frame.width).filter((width) => drawn.has(width));
      const references = [...bucket.text.matchAll(REFERENCE)].map((match) => Number(match[2]));
      const unsaid = new Set(references.filter((width) => !widthsSaid(bucket.text, [width]).size));
      if (unsaid.size) warn('widths-not-said', `In bucket ${bucket.id} the text never names a width it has reference images for: ${listed(unsaid)}.`);
      else if (!references.length && !said.size && own.length) warn('widths-not-said', `The design bucket ${bucket.id} does not say which widths to compare; its frames are ${listed(new Set(own))} wide.`);
    }
    // Only a bucket that has something drawn: a backend bucket that says "shared handler guard" has no widths to compare
    // (run 14, auth-package: the warning fired on a server-handlers bucket).
    const drawnHere = Boolean(parseDesignLine(bucket.text)) || said.size > 0 || frames.some((frame) => frame.buckets.includes(bucket.id));
    if (drawnHere && /\bshared\b/i.test(bucket.text)) {
      const missing = [...drawn].filter((width) => !said.has(width));
      if (missing.length) warn('shared-widths', `The shared component in bucket ${bucket.id} is not named at every drawn width: add ${listed(missing)}, or say "not compared" for it.`);
    }
  }
  return { frames, warnings };
}

export function formatAudit({ frames, warnings }) {
  const cell = (value) => String(value).replace(/\|/g, '\\|');
  const lines = ['# Plan audit', '', '## Warnings', ''];
  lines.push(...(warnings.length ? warnings.map((warning) => `- ${warning.text}`) : ['None.']), '', '## Frames and buckets', '');
  if (!frames.length) lines.push('No saved design frames.');
  else {
    lines.push('| Frame | Name | Width | Buckets |', '|---|---|---|---|');
    for (const frame of frames) {
      const covered = frame.buckets.join(', ') || (frame.outOfScope ? 'out of scope' : '**none**');
      lines.push(`| ${frame.id} | ${cell(frame.name)} | ${frame.width} | ${covered} |`);
    }
  }
  return `${lines.join('\n')}\n`;
}

/** Audits the project's own plan and writes the report beside the run's other files. Null without a PLAN.md. */
export function runPlanAudit(root) {
  const planFile = join(root, 'PLAN.md');
  if (!existsSync(planFile)) return null;
  const result = auditPlan({ planText: readFileSync(planFile, 'utf8'), spec: readSavedSpec(root) });
  mkdirSync(dirname(join(root, REPORT_FILE)), { recursive: true });
  writeFileSync(join(root, REPORT_FILE), formatAudit(result));
  return result;
}

function main(argv) {
  const at = argv.indexOf('--root');
  const root = resolve(at === -1 ? process.cwd() : argv[at + 1]);
  const result = runPlanAudit(root);
  if (!result) {
    console.error(`No PLAN.md in ${root}.`);
    return 1;
  }
  for (const warning of result.warnings) console.log(`warning: ${warning.text}`);
  console.log(`${result.frames.length} frame(s), ${result.warnings.length} warning(s). Report: ${REPORT_FILE}`);
  return 0;
}

const invoked = () => {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
};
if (process.argv[1] && invoked()) process.exitCode = main(process.argv.slice(2));

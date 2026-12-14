// The technical lines of a bucket, filled in by the factory so the planner does not have to write them. A plan says what to
// build and links its design; whether that needs e2e screenshots, where the reference images go and what they are called
// is worked out here. It changes the text the run reads, never PLAN.md. A line the plan does have wins.
import { figmaLinks, parseImagesLine } from './figma-spec.mjs';

const BLOCK_HEADER = /^(?:#{2,4}\s+|\*\*)Bucket\s+\S/i;
const DESIGN_LINE = /^\s*-\s*Design:\s*(.*)$/i;
const IMAGES_LINE = /^\s*-\s*Design images:/i;
const E2E_LINE = /^\s*-\s*E2E:\s*(\w+)/i;
// Wider than any screen: a section or page that holds several screens.
const WIDEST_SCREEN = 2000;
const NARROWEST_SCREEN = 320;

const slug = (text) => String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'screen';
const isScreen = (node) => node.width >= NARROWEST_SCREEN && node.width <= WIDEST_SCREEN;

function findNode(nodes, id) {
  for (const node of nodes ?? []) {
    if (node.id === id) return node;
    const below = findNode(node.children, id);
    if (below) return below;
  }
  return null;
}

/**
 * The reference images to export for the linked frames, as `[{ node, name }]` with names like `mobile-360-dark`: the width
 * gives the device, and a frame (or its section) with "dark" in its name is the dark theme.
 */
export function referenceImages(spec, nodeIds) {
  const images = [];
  const taken = new Set();
  for (const id of nodeIds) {
    const linked = findNode(spec?.frames, id);
    if (!linked) continue;
    const screens = isScreen(linked) ? [linked] : (linked.children ?? []).filter(isScreen);
    for (const screen of screens) {
      const width = Math.round(screen.width);
      const device = width < 600 ? 'mobile' : width < 1200 ? 'tablet' : 'web';
      const theme = /dark/i.test(`${linked.name} ${screen.name}`) ? 'dark' : 'light';
      const base = `${device}-${width}-${theme}`;
      let name = base;
      for (let number = 1; taken.has(name); number += 1) name = `${slug(screen.name)}${number > 1 ? `-${number}` : ''}-${base}`;
      taken.add(name);
      images.push({ node: screen.id, name });
    }
  }
  return images;
}

function completeBlock(block, { spec, canCompare, hasImages }, notes) {
  const header = block[0].trim().match(/Bucket\s+([^\s:*]+)\s*:?\s*([^*]*)/i);
  const [id, name] = [header[1], header[2].trim()];
  const say = (text) => notes.push(`Bucket ${id}: ${text}`);
  // "Design:" names a folder; a link written there is a Figma link like any other.
  let lines = block.map((line) => (DESIGN_LINE.test(line) && /figma\.com\//i.test(line) ? line.replace(/Design:/i, 'Figma:') : line));
  const without = (...patterns) => lines.filter((line) => !patterns.some((pattern) => pattern.test(line)));

  const written = parseImagesLine(lines.join('\n'));
  if (written?.problems.length) {
    say(`part of its "Design images:" line is not "<node id> = <image name>" and is left out: ${written.problems[0]}.`);
    const good = written.images.map((image) => `${image.node} = ${image.name}`).join(', ');
    lines = lines.flatMap((line) => (!IMAGES_LINE.test(line) ? [line] : good ? [`- Design images: ${good}`] : []));
  }

  const design = lines.map((line) => line.match(DESIGN_LINE)).find(Boolean);
  const links = figmaLinks(lines.join('\n'));
  const images = parseImagesLine(lines.join('\n'))?.images ?? [];
  if (!design && !images.length && !links.length) {
    if (/[\w./\\-]*design[\w./\\-]*\.(?:png|jpe?g|webp)/i.test(lines.join('\n'))) say('it names design images but no "Design: <folder>" line or Figma link, so its screens are not compared with them.');
    return lines;
  }

  const e2e = lines.map((line) => line.match(E2E_LINE)).find(Boolean)?.[1].toLowerCase();
  if (e2e === 'no') {
    if (design) say('it is marked "E2E: no", so its screens are not compared with the design.');
    return without(DESIGN_LINE, IMAGES_LINE);
  }
  if (!canCompare) {
    // An explicit "E2E: yes" is left for the preflight, which says what is missing.
    if (e2e === 'yes') return lines;
    say('it has a design, but end-to-end tests are off or AGENTS.md has no "# e2e" command, so its screens are not compared with it.');
    return without(DESIGN_LINE, IMAGES_LINE);
  }

  const exported = images.length ? [] : referenceImages(spec, links.map((link) => link.node));
  // The line that was to bring the pictures is unusable and none are there: build without the comparison.
  const folders = design ? design[1].replace(/\(.*$/, '').split(/[,;]/).map((item) => item.replace(/[`*]/g, '').trim()).filter(Boolean) : [];
  if (written?.problems.length && !images.length && !exported.length && !folders.some(hasImages)) {
    say('no reference image can be made for it, so its screens are not compared with a design.');
    return without(DESIGN_LINE);
  }
  const added = [];
  if (!design && (images.length || exported.length)) added.push(`- Design: design/${slug(name || `bucket-${id}`)}`);
  if (exported.length) added.push(`- Design images: ${exported.map((image) => `${image.node} = ${image.name}`).join(', ')}`);
  if (!design && !added.length) {
    // Before the design is read (the preflight of a first start) its screens are still wanted; the images are named later.
    if (!spec) {
      say('the design is not saved yet, so its reference images are not named ("node scripts/factory-run.mjs --sources-only" saves it).');
      return e2e ? lines : [lines[0], '- E2E: yes', ...lines.slice(1)];
    }
    say('its Figma link points at nothing the size of a screen, so no reference image is made; the builder still gets the design values.');
    return lines;
  }
  if (!e2e) added.push('- E2E: yes');
  return [lines[0], ...added, ...lines.slice(1)];
}

/**
 * PLAN.md with the technical lines of every bucket block filled in, and a note for each thing that was left out.
 * `canCompare`: end-to-end tests are on and have a command. `hasImages(folder)`: the folder already holds reference images.
 */
export function completePlan(planText, { spec = null, canCompare = false, hasImages = () => false } = {}) {
  const lines = String(planText ?? '').split(/\r?\n/);
  const notes = [];
  const starts = lines.flatMap((line, index) => (BLOCK_HEADER.test(line.trim()) ? [index] : []));
  // From the last block up, so the earlier positions stay right.
  for (const start of starts.reverse()) {
    let end = start + 1;
    while (end < lines.length && !BLOCK_HEADER.test(lines[end].trim()) && !/^##\s/.test(lines[end])) end += 1;
    const blockNotes = [];
    lines.splice(start, end - start, ...completeBlock(lines.slice(start, end), { spec, canCompare, hasImages }, blockNotes));
    notes.unshift(...blockNotes);
  }
  return { planText: lines.join('\n'), notes };
}

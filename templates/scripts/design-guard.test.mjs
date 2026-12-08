import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dedupeShots, designPairs, designWarnings, falseReferenceClaims, filesRead, listImages, missingComparisons, onlyFilter, parseDesignLine, parseVariant, sameInBothThemes, shotHash, unreadVariants, verifyReview } from './design-guard.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'design-guard.mjs');
const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

/** A folder with the named files (empty: only the names matter to the guard). */
function folder(files) {
  const root = mkdtempSync(join(tmpdir(), 'design-guard-'));
  roots.push(root);
  for (const [name, text] of Object.entries(Array.isArray(files) ? Object.fromEntries(files.map((file) => [file, ''])) : files)) writeFileSync(join(root, name), text);
  return root;
}

// The design pack of the valuation experiment: whole-page references per theme and viewport, plus one dark-only crop.
const REFS = ['web-1440-dark.png', 'web-1440-light.png', 'phone-360-dark.png', 'phone-360-light.png', 'hero-mockup.png'].map((name) => `design/home/${name}`);
const SHOTS = ['home-web-1440-dark', 'home-web-1440-light', 'hero-web-1440-dark', 'hero-web-1440-light', 'home-phone-360-dark', 'home-phone-360-light', 'hero-phone-360-dark', 'hero-phone-360-light'].map((name) => `e2e-out/${name}.png`);

// The two rules of the experiment's README that were wrong, and the review sentences that let them through.
const README = ['# Home hero', '', 'Icons are in `icons/` as SVG, exported from Figma (dark-theme colors baked in; the mockup is always dark).', '', '## Themes', '', 'The page follows the app theme. The two phones and the card always use the dark palette, in the light theme too.'].join('\n');

describe('parseVariant', () => {
  it('reads the viewport and the theme from a file name, whatever comes before them', () => {
    assert.deepEqual(parseVariant('web-1440-dark.png'), { viewport: 'web-1440', theme: 'dark' });
    assert.deepEqual(parseVariant('e2e-out/home-web-1440-light.png'), { viewport: 'web-1440', theme: 'light' });
    assert.deepEqual(parseVariant('C:\\x\\hero-composition-web-1440-dark.png'), { viewport: 'web-1440', theme: 'dark' });
    assert.deepEqual(parseVariant('front-phone-phone-360-light.png'), { viewport: 'phone-360', theme: 'light' });
    assert.deepEqual(parseVariant('Mobile_390_Dark.PNG'), { viewport: 'mobile-390', theme: 'dark' });
    assert.deepEqual(parseVariant('tablet-768-light.webp'), { viewport: 'tablet-768', theme: 'light' });
  });
  it('gives null for a name with no viewport and theme', () => {
    assert.equal(parseVariant('hero-mockup.png'), null);
    assert.equal(parseVariant('web-dark.png'), null);
    assert.equal(parseVariant('web-1440.png'), null);
    assert.equal(parseVariant('notes.txt'), null);
  });
});

describe('dedupeShots', () => {
  const files = { 'a-web-1440-light.png': 'home', 'b-web-1440-light.png': 'home', 'c-web-1440-light.png': 'dialog', 'old-web-1440-dark.png': 'table' };
  const names = Object.keys(files);

  it('keeps each picture once and leaves out the ones an earlier bucket already took', () => {
    const dir = folder(files);
    const taken = { 'table-web-1440-dark.png': { hash: shotHash(join(dir, 'old-web-1440-dark.png')), where: 'factory/1-alpha' } };
    const result = dedupeShots({ dir, files: names, taken });
    assert.deepEqual(result.keep, ['a-web-1440-light.png', 'c-web-1440-light.png']);
    assert.deepEqual(result.repeated, [{ file: 'b-web-1440-light.png', as: 'a-web-1440-light.png' }]);
    assert.deepEqual(result.unchanged, [{ file: 'old-web-1440-dark.png', where: 'factory/1-alpha' }]);
  });

  it('always keeps a screenshot named like a design reference, and one for every reference variant', () => {
    const dir = folder(files);
    const taken = Object.fromEntries(names.map((name) => [name, { hash: shotHash(join(dir, name)), where: 'factory/1-alpha' }]));
    const named = dedupeShots({ dir, files: names, taken, references: ['design/x/c-web-1440-light.png'] });
    assert.deepEqual(named.keep, ['c-web-1440-light.png']);
    const variant = dedupeShots({ dir, files: names, taken, references: ['design/x/web-1440-dark.png'] });
    assert.deepEqual(variant.keep, ['old-web-1440-dark.png'], 'the unchanged screen is the only one of the reference variant');
    assert.ok(!variant.unchanged.some((item) => item.file === 'old-web-1440-dark.png'));
  });
});

describe('sameInBothThemes', () => {
  it('names a picture saved as light and as dark when other screens do change with the theme', () => {
    const files = { 'home-web-1440-light.png': 'white', 'home-web-1440-dark.png': 'black', 'switched-web-1440-light.png': 'black' };
    assert.deepEqual(sameInBothThemes(folder(files), Object.keys(files)), ['home-web-1440-dark.png, switched-web-1440-light.png are the same picture, saved as light and as dark.']);
  });
  it('says nothing for an app whose screens never change with the theme', () => {
    const files = { 'home-web-1440-light.png': 'one', 'home-web-1440-dark.png': 'one' };
    assert.deepEqual(sameInBothThemes(folder(files), Object.keys(files)), []);
  });
});

describe('a Design line with several folders', () => {
  it('gives every folder, with the first one as the place exported images go', () => {
    assert.deepEqual(parseDesignLine('- Design: design/a, `design/b`; design/c (screenshots: x-*, y-*)'), { dir: 'design/a', dirs: ['design/a', 'design/b', 'design/c'], only: ['x-*', 'y-*'] });
    assert.deepEqual(parseDesignLine('- Design: design/home.').dirs, ['design/home']);
  });
  it('pairs on the command line with the references of every folder', () => {
    const shots = folder(['home-web-1440-light.png', 'home-web-1440-dark.png']);
    const light = folder(['web-1440-light.png']);
    const dark = folder(['web-1440-dark.png']);
    const result = spawnSync('node', [SCRIPT, 'pairs', '--shots', shots, '--refs', `${light},${dark}`], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });
});

describe('designPairs', () => {
  it('pairs every screenshot variant with the reference of the same viewport and theme', () => {
    const pairs = designPairs({ shots: SHOTS, refs: REFS });
    assert.deepEqual(pairs.compare.map((item) => item.key), ['phone-360-dark', 'phone-360-light', 'web-1440-dark', 'web-1440-light']);
    assert.deepEqual(pairs.uncovered, []);
    assert.deepEqual(pairs.unchecked, []);
    assert.deepEqual(pairs.unnamedRefs, ['design/home/hero-mockup.png']);
    const light = pairs.compare.find((item) => item.key === 'web-1440-light');
    assert.deepEqual(light.shots, ['e2e-out/home-web-1440-light.png', 'e2e-out/hero-web-1440-light.png']);
    assert.deepEqual(light.refs, ['design/home/web-1440-light.png']);
  });
  it('lists a screenshot variant that has no reference (a light screenshot, dark references only)', () => {
    const pairs = designPairs({ shots: SHOTS, refs: REFS.filter((file) => !file.includes('light')) });
    assert.deepEqual(pairs.uncovered.map((item) => item.key), ['phone-360-light', 'web-1440-light']);
    assert.deepEqual(pairs.compare.map((item) => item.key), ['phone-360-dark', 'web-1440-dark']);
  });
  it('lists a reference variant that has no screenshot (the build never produced that theme)', () => {
    const pairs = designPairs({ shots: SHOTS.filter((file) => !file.includes('phone-360')), refs: REFS });
    assert.deepEqual(pairs.unchecked.map((item) => item.key), ['phone-360-dark', 'phone-360-light']);
  });
  it('has nothing to compare without references, and nothing to report without either', () => {
    assert.deepEqual(designPairs({ shots: SHOTS, refs: [] }).compare, []);
    assert.equal(designPairs({ shots: SHOTS, refs: [] }).uncovered.length, 4);
    assert.deepEqual(designPairs(), { variants: [], compare: [], uncovered: [], unchecked: [], outOfScope: [], unnamedShots: [], unnamedRefs: [] });
  });
  it('pairs a mobile-360 screenshot (an e2e project name) with a phone-360 reference (round 5, arm 2, bucket 4)', () => {
    const pairs = designPairs({ shots: ['e2e-out/final-mobile-360-dark.png', 'e2e-out/final-mobile-360-light.png'], refs: ['design/final-phone/phone-360-dark.png', 'design/final-phone/phone-360-light.png'] });
    assert.deepEqual(pairs.compare.map((item) => item.key), ['phone-360-dark', 'phone-360-light']);
    assert.deepEqual(pairs.uncovered, []);
    assert.deepEqual(pairs.unchecked, []);
  });
  it('leaves out the shots of a viewport that has no reference at all while another viewport has them', () => {
    const phoneRefs = ['design/final-phone/phone-360-dark.png', 'design/final-phone/phone-360-light.png'];
    const shots = ['e2e-out/final-mobile-360-dark.png', 'e2e-out/final-mobile-360-light.png', 'e2e-out/final-web-1440-dark.png', 'e2e-out/final-web-1440-light.png'];
    const pairs = designPairs({ shots, refs: phoneRefs });
    assert.deepEqual(pairs.outOfScope.map((item) => item.key), ['web-1440-dark', 'web-1440-light']);
    assert.deepEqual(pairs.uncovered, []);
    assert.deepEqual(pairs.compare.map((item) => item.key), ['phone-360-dark', 'phone-360-light']);
  });
  it('still reports a missing theme in a viewport that has references', () => {
    const pairs = designPairs({ shots: ['e2e-out/final-mobile-360-dark.png', 'e2e-out/final-mobile-360-light.png'], refs: ['design/final-phone/phone-360-dark.png'] });
    assert.deepEqual(pairs.uncovered.map((item) => item.key), ['phone-360-light']);
    assert.deepEqual(pairs.outOfScope, []);
  });
});

describe('designWarnings: a written rule against the references', () => {
  it('flags the README lines of the experiment: "always dark" while light references exist', () => {
    const warnings = designWarnings({ docs: [{ file: 'README.md', text: README }], refs: REFS });
    assert.equal(warnings.length, 2);
    assert.match(warnings[0], /^README\.md:3: .*mockup is always dark.* says dark always, but light references exist \(web-1440-light\.png, phone-360-light\.png\)/);
    assert.match(warnings[1], /^README\.md:7: .*always use the dark palette.*Open the light image before following this text/);
  });
  it('is quiet when no reference of the other theme exists', () => {
    assert.deepEqual(designWarnings({ docs: [{ file: 'README.md', text: README }], refs: REFS.filter((file) => !file.includes('light')) }), []);
  });
  it('works the other way round, and for plan text', () => {
    const text = 'Done when: the sidebar is always light, in every theme.';
    assert.equal(designWarnings({ docs: [{ file: 'PLAN.md', text }], refs: REFS }).length, 1);
    assert.deepEqual(designWarnings({ docs: [{ file: 'PLAN.md', text }], refs: REFS.filter((file) => !file.includes('dark')) }), []);
  });
  it('ignores lines that do not claim a theme always', () => {
    assert.deepEqual(designWarnings({ docs: [{ file: 'README.md', text: 'The page follows the app theme, dark or light.\nColors are the tokens in src/theme.' }], refs: REFS }), []);
  });
});

describe('falseReferenceClaims: "there is no light reference" while there is one', () => {
  const SENTENCE = 'In the light screenshot the dimmed phone turns a flat grey. The README says the phones are always dark, and there is no light reference image, so I cannot tell whether this is intended.';
  it('catches the sentence of the arm 2 review, and its variants', () => {
    assert.equal(falseReferenceClaims(SENTENCE, REFS).length, 1);
    assert.equal(falseReferenceClaims(SENTENCE, REFS)[0].theme, 'light');
    assert.equal(falseReferenceClaims('There is no light-theme design to compare with.', REFS).length, 1);
    assert.equal(falseReferenceClaims('no dark reference image was given', REFS).length, 1);
  });
  it('lets a true claim through', () => {
    assert.deepEqual(falseReferenceClaims(SENTENCE, REFS.filter((file) => !file.includes('light'))), []);
    assert.deepEqual(falseReferenceClaims('No difference from the light reference.', REFS), []);
  });
});

describe('missingComparisons: the review must name a screenshot and a reference of each variant', () => {
  const pairs = designPairs({ shots: SHOTS, refs: REFS });
  const names = (review) => missingComparisons(review, pairs).map((item) => item.key);
  const ALL = ['Compared:', '- home-web-1440-dark.png <-> web-1440-dark.png: matches', '- hero-web-1440-light.png <-> web-1440-light.png: phones are white', '- home-phone-360-dark.png <-> phone-360-dark.png: one phone', '- hero-phone-360-light.png <-> phone-360-light.png: same'].join('\n');
  it('is satisfied by a Compared block with a pair for every variant', () => {
    assert.deepEqual(names(ALL), []);
  });
  it('misses the light variant when the light shot was compared with a dark reference (the bucket 7 instruction)', () => {
    const review = 'I compared hero-web-1440-dark.png and hero-web-1440-light.png against hero-mockup.png and the hero of web-1440-dark.png.\nhome-phone-360-dark.png against phone-360-dark.png, home-phone-360-light.png against phone-360-light.png.';
    assert.deepEqual(names(review), ['web-1440-light']);
  });
  it('misses every variant of a review that names no pair', () => {
    assert.deepEqual(names('Looks good. Blocking: 0'), ['phone-360-dark', 'phone-360-light', 'web-1440-dark', 'web-1440-light']);
  });
  it('does not count a line that says the image was not opened', () => {
    const review = `${ALL}\nNot opened: web-1440-light.png and hero-web-1440-light.png.`;
    assert.deepEqual(names(review.replace('- hero-web-1440-light.png <-> web-1440-light.png: phones are white\n', '')), ['web-1440-light']);
  });
  it('counts a pair inside a Compared block even when the finding says "not different"', () => {
    const review = ['Compared:', '- home-web-1440-dark.png <-> web-1440-dark.png: not different', '- hero-web-1440-light.png <-> web-1440-light.png: colours are not off', '- home-phone-360-dark.png <-> phone-360-dark.png: ok', '- home-phone-360-light.png <-> phone-360-light.png: ok'].join('\n');
    assert.deepEqual(names(review), []);
  });
  it('needs the screenshot and the reference of the same variant on one line', () => {
    const review = ['home-web-1440-dark.png looks right.', 'phone-360-dark.png was opened.', 'hero-web-1440-light.png is fine.', 'web-1440-light.png is the reference.', 'home-phone-360-light.png ... phone-360-light.png'].join('\n');
    assert.deepEqual(names(review), ['phone-360-dark', 'web-1440-dark', 'web-1440-light']);
  });
  it('reads names with folders and Windows paths', () => {
    const review = 'Compared C:\\p\\e2e-out\\home-web-1440-dark.png with C:\\p\\design\\home\\web-1440-dark.png.\nCompared e2e-out/home-web-1440-light.png with design/home/web-1440-light.png.\nCompared e2e-out/home-phone-360-dark.png with design/home/phone-360-dark.png.\nCompared e2e-out/home-phone-360-light.png with design/home/phone-360-light.png.';
    assert.deepEqual(names(review), []);
  });
});

describe('filesRead and unreadVariants: what the worker really opened', () => {
  const claudeRead = (path) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: path } }] } });
  const opencodeRead = (path) => JSON.stringify({ type: 'tool_use', part: { type: 'tool', tool: 'read', state: { status: 'completed', input: { path } } } });
  it('reads Claude Code and OpenCode event logs', () => {
    assert.deepEqual(filesRead([claudeRead('C:\\p\\design\\home\\web-1440-light.png'), 'not json', '{broken', claudeRead('e2e-out/home-web-1440-light.png')].join('\n')), ['C:\\p\\design\\home\\web-1440-light.png', 'e2e-out/home-web-1440-light.png']);
    assert.deepEqual(filesRead([opencodeRead('C:\\p\\design\\home\\phone-360-dark.png'), JSON.stringify({ type: 'text', part: { text: 'hello' } })].join('\n')), ['C:\\p\\design\\home\\phone-360-dark.png']);
  });
  it('ignores other tools, and says nothing when the log has no tool events', () => {
    const bash = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } });
    assert.deepEqual(filesRead(bash), []);
    assert.equal(filesRead('plain text\nBlocking: 0'), null);
    assert.equal(filesRead(''), null);
  });
  it('reports the variants whose screenshot or reference was never opened', () => {
    const pairs = designPairs({ shots: SHOTS, refs: REFS });
    const reads = ['e2e-out/home-web-1440-dark.png', 'design/home/web-1440-dark.png', 'e2e-out/hero-web-1440-light.png', 'e2e-out/home-phone-360-dark.png', 'design/home/phone-360-dark.png', 'e2e-out/home-phone-360-light.png'];
    const unread = unreadVariants(reads, pairs);
    assert.deepEqual(unread.map((item) => [item.key, item.shotRead, item.refRead]), [['phone-360-light', true, false], ['web-1440-light', true, false]]);
    assert.deepEqual(unreadVariants(null, pairs), []);
  });
});

describe('verifyReview: the whole check', () => {
  const COMPLETE = ['Compared:', '- home-web-1440-dark.png <-> web-1440-dark.png', '- hero-web-1440-light.png <-> web-1440-light.png', '- home-phone-360-dark.png <-> phone-360-dark.png', '- hero-phone-360-light.png <-> phone-360-light.png'].join('\n');
  it('passes a review that compared every variant, and warns about the README', () => {
    const result = verifyReview({ reviewText: COMPLETE, shots: SHOTS, refs: REFS, docs: [{ file: 'README.md', text: README }] });
    assert.equal(result.ok, true, result.problems.join('\n'));
    assert.equal(result.warnings.length, 2);
  });
  it('fails the arm 2 bucket 7 review: the light shot against a dark mockup, plus "no light reference image"', () => {
    const review = ['Visual check: I compared hero-web-1440-dark.png and hero-web-1440-light.png with hero-mockup.png.', 'In the light screenshot the dimmed phone turns a flat grey. The README says the phones are always dark, and there is no light reference image, so I cannot tell.'].join('\n');
    const result = verifyReview({ reviewText: review, shots: SHOTS, refs: REFS });
    assert.equal(result.ok, false);
    assert.match(result.problems.join('\n'), /did not compare web-1440 light/);
    assert.match(result.problems.join('\n'), /says there is no light reference/);
  });
  it('fails when the build has a light screenshot and the design only dark references', () => {
    const result = verifyReview({ reviewText: COMPLETE, shots: SHOTS, refs: REFS.filter((file) => !file.includes('light')) });
    assert.equal(result.ok, false);
    assert.match(result.problems.join('\n'), /No light reference for web-1440/);
  });
  it('fails when a reference has no screenshot', () => {
    const result = verifyReview({ reviewText: COMPLETE, shots: SHOTS.filter((file) => !file.includes('phone-360-light')), refs: REFS });
    assert.match(result.problems.join('\n'), /No light screenshot for phone-360/);
  });
  it('fails a review whose text lists every pair but whose log shows the reference was never opened', () => {
    const reads = ['e2e-out/home-web-1440-dark.png', 'design/home/web-1440-dark.png', 'e2e-out/hero-web-1440-light.png', 'e2e-out/home-phone-360-dark.png', 'design/home/phone-360-dark.png', 'e2e-out/hero-phone-360-light.png', 'design/home/phone-360-light.png'];
    const result = verifyReview({ reviewText: COMPLETE, shots: SHOTS, refs: REFS, reads });
    assert.equal(result.ok, false);
    assert.match(result.problems.join('\n'), /never opened the light reference \(web-1440-light\.png\)/);
    assert.equal(verifyReview({ reviewText: COMPLETE, shots: SHOTS, refs: REFS, reads: [...reads, 'design/home/web-1440-light.png'] }).ok, true);
  });
  it('has nothing to say when there is no design at all', () => {
    assert.equal(verifyReview({ reviewText: 'Blocking: 0', shots: [], refs: [] }).ok, true);
  });
});

describe('the Design line of a bucket and the screenshot filter', () => {
  it('reads the folder and the screenshot prefixes', () => {
    assert.deepEqual(parseDesignLine('### Bucket 5: x\n- Goal: y\n- Design: design/home (screenshots: home-*, hero-*)\n- E2E: yes'), { dir: 'design/home', dirs: ['design/home'], only: ['home-*', 'hero-*'] });
    assert.deepEqual(parseDesignLine('- Design: `design/home`'), { dir: 'design/home', dirs: ['design/home'], only: [] });
    assert.deepEqual(parseDesignLine('- Design: design/home.'), { dir: 'design/home', dirs: ['design/home'], only: [] });
    assert.equal(parseDesignLine('- Goal: nothing'), null);
    assert.equal(parseDesignLine(undefined), null);
  });
  it('keeps only the screenshots of the named prefixes', () => {
    const keep = onlyFilter(['home-*', 'hero-*']);
    assert.deepEqual(SHOTS.concat('e2e-out/components-phone-360-light.png').filter(keep).length, 8);
    assert.equal(onlyFilter('').call(null, 'anything.png'), true);
    const pairs = designPairs({ shots: ['e2e-out/components-phone-360-light.png'].filter(onlyFilter(['home-*'])), refs: REFS });
    assert.deepEqual(pairs.compare, []);
  });
});

describe('the command line', () => {
  const run = (args, input) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', input });
  it('pairs: lists the pairs and exits 1 for a screenshot variant without a reference', () => {
    const shots = folder(SHOTS.map((file) => file.replace('e2e-out/', '')));
    const refsAll = folder(REFS.map((file) => file.replace('design/home/', '')));
    const ok = run(['pairs', '--shots', shots, '--refs', refsAll]);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /compare web-1440 light: .*home-web-1440-light\.png.*<->.*web-1440-light\.png/);
    const refsDark = folder(REFS.filter((file) => !file.includes('light')).map((file) => file.replace('design/home/', '')));
    const bad = run(['pairs', '--shots', shots, '--refs', refsDark]);
    assert.equal(bad.status, 1);
    assert.match(bad.stdout, /problem: no light reference for web-1440/);
  });
  it('pairs: prints a warning for the README and --only narrows the screenshots', () => {
    const shots = folder(SHOTS.map((file) => file.replace('e2e-out/', '')).concat('components-phone-360-light.png'));
    const refs = folder(REFS.map((file) => file.replace('design/home/', '')));
    const docs = folder({ 'README.md': README });
    const result = run(['pairs', '--shots', shots, '--refs', refs, '--docs', join(docs, 'README.md'), '--only', 'home-*,hero-*', '--json']);
    const json = JSON.parse(result.stdout);
    assert.equal(json.warnings.length, 2);
    assert.equal(json.pairs.variants.every((item) => item.shots.every((file) => !file.includes('components-'))), true);
  });
  it('verify: reads the review from a file or from standard input; exit 0 when it compared everything, 1 when it did not', () => {
    const shots = folder(SHOTS.map((file) => file.replace('e2e-out/', '')));
    const refs = folder(REFS.map((file) => file.replace('design/home/', '')));
    const good = ['Compared:', '- home-web-1440-dark.png <-> web-1440-dark.png', '- hero-web-1440-light.png <-> web-1440-light.png', '- home-phone-360-dark.png <-> phone-360-dark.png', '- hero-phone-360-light.png <-> phone-360-light.png'].join('\n');
    const file = folder({ 'review.md': good });
    assert.equal(run(['verify', '--review', join(file, 'review.md'), '--shots', shots, '--refs', refs]).status, 0);
    assert.equal(run(['verify', '--review', '-', '--shots', shots, '--refs', refs], good).status, 0);
    const bad = run(['verify', '--review', '-', '--shots', shots, '--refs', refs], 'Looks good.\nBlocking: 0');
    assert.equal(bad.status, 1);
    assert.match(bad.stdout, /problem: The review did not compare phone-360 dark/);
  });
  it('listImages sees only images, and a missing folder has none; a wrong command prints the usage and exits 2', () => {
    assert.deepEqual(listImages(join(tmpdir(), 'no-such-folder-xyz')), []);
    assert.deepEqual(listImages(folder(['a-web-1440-dark.png', 'notes.md', 'b.JPG'])).map((file) => file.split(/[\\/]/).pop()), ['a-web-1440-dark.png', 'b.JPG']);
    const result = run(['nonsense']);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /usage: design-guard\.mjs/);
    assert.equal(typeof mkdirSync, 'function');
  });
});

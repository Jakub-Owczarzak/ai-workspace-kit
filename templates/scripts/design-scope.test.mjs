import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseNodesLine, scopeSpec } from './figma-spec.mjs';
import { savedSourcesText } from './factory-run.mjs';

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

const style = (family, size) => ({ fontFamily: family, fontWeight: 700, fontSize: size, lineHeightPx: size * 1.2, lineHeightRatio: 1.2, letterSpacingPx: 0 });
const textNode = (id, family, size) => ({ id, name: `t${id}`, type: 'TEXT', text: { characters: 'x', ...style(family, size) } });
const entry = (family, size, uses, nodes) => ({ ...style(family, size), uses, nodes });

// A page of two sections: Hero (1:1, with a part 1:2) and Pricing (2:1). Both use Manrope 16; only Hero has Display 64 and only
// Pricing has Serif 28.
const SPEC = {
  source: { fileKey: 'FILE', fetchedAt: 'T' },
  textStyles: [entry('Manrope', 16, 3, ['1:3', '1:4', '2:2']), entry('Display', 64, 1, ['1:3']), entry('Serif', 28, 1, ['2:3'])],
  frames: [
    { id: '1:1', name: 'Hero', type: 'FRAME', children: [{ id: '1:2', name: 'Phone', type: 'FRAME', children: [textNode('1:3', 'Display', 64), textNode('1:4', 'Manrope', 16)] }] },
    { id: '2:1', name: 'Pricing', type: 'FRAME', children: [textNode('2:2', 'Manrope', 16), textNode('2:3', 'Serif', 28)] },
  ],
};
const call = (file, nodeId, extra = {}) => ({ tool: 'get_design_context', args: nodeId ? { fileKey: 'FILE', nodeId } : { fileKey: 'FILE' }, file, chars: 10, ...extra });
const INDEX = { source: 'figma', calls: [call('hero.txt', '1:1', { sparse: true, children: ['hero--1-2.txt'], ownValuesSaved: false }), call('hero--1-2.txt', '1:2', { parent: 'hero.txt' }), call('pricing.txt', '2:1'), { ...call('variables.txt', null), tool: 'get_variable_defs' }] };

function project() {
  const root = mkdtempSync(join(tmpdir(), 'design-scope-'));
  roots.push(root);
  mkdirSync(join(root, 'design', 'sources', 'figma'), { recursive: true });
  writeFileSync(join(root, 'design', 'figma-spec.json'), JSON.stringify(SPEC));
  writeFileSync(join(root, 'design', 'sources', 'figma', 'index.json'), JSON.stringify(INDEX));
  return root;
}
const listed = (text) => [...text.matchAll(/^\s+- ([\w.-]+\.txt) \(/gm)].map((found) => found[1]);

describe('parseNodesLine', () => {
  it('reads the ids of the line, with a dash or a colon, once each', () => {
    assert.deepEqual(parseNodesLine('- Goal: x\n- Design nodes: 72:18550, 72-19001; 72:18550\n- Done when: y'), ['72:18550', '72:19001']);
  });
  it('is null without the line, for "all", and for a line with no id', () => {
    assert.equal(parseNodesLine('- Design: design/home\n- Goal: x'), null);
    assert.equal(parseNodesLine('- Design nodes: all'), null);
    assert.equal(parseNodesLine('- Design nodes: <ids>'), null);
    assert.equal(parseNodesLine(undefined), null);
  });
  it('does not mistake the Design line (the folder of images) for it', () => {
    assert.equal(parseNodesLine('- Design: design/home (screenshots: hero-*)'), null);
  });
});

describe('scopeSpec', () => {
  it('keeps the nodes asked for with everything below them, and counts the text styles inside them', () => {
    const scoped = scopeSpec(SPEC, ['2:1']);
    assert.deepEqual(scoped.found, ['2:1']);
    assert.deepEqual(scoped.spec.textStyles.map((item) => [item.fontFamily, item.uses]), [['Manrope', 1], ['Serif', 1]]);
    assert.deepEqual([...scoped.ids].sort(), ['2:1', '2:2', '2:3']);
    assert.deepEqual(scoped.missing, []);
  });
  it('finds a nested node and names an id the spec does not hold', () => {
    const scoped = scopeSpec(SPEC, ['1:2', '9:9']);
    assert.deepEqual(scoped.found, ['1:2']);
    assert.deepEqual(scoped.missing, ['9:9']);
    assert.deepEqual(scoped.spec.textStyles.map((item) => item.fontFamily).sort(), ['Display', 'Manrope']);
  });
  it('does not change the spec it is given', () => {
    const before = JSON.stringify(SPEC);
    scopeSpec(SPEC, ['1:1']);
    assert.equal(JSON.stringify(SPEC), before);
  });
});

describe('savedSourcesText for a bucket that lists its design nodes', () => {
  it('lists everything when the bucket lists no nodes, as before', () => {
    const text = savedSourcesText(project());
    assert.deepEqual(listed(text), ['hero.txt', 'hero--1-2.txt', 'pricing.txt', 'variables.txt']);
    for (const family of ['Manrope', 'Display', 'Serif']) assert.match(text, new RegExp(family));
    assert.doesNotMatch(text, /not listed because/);
  });
  it('gives the pricing bucket the pricing design only, and says what was left out and where it is', () => {
    const text = savedSourcesText(project(), { nodes: ['2:1'] });
    assert.deepEqual(listed(text), ['pricing.txt', 'variables.txt'], 'a call that names no node (variables) is shared');
    assert.match(text, /Serif/);
    assert.doesNotMatch(text, /Display/);
    assert.match(text, /2 saved file\(s\) are not listed because they belong to other nodes of the design than this bucket's \(hero\.txt, hero--1-2\.txt\)/);
    assert.match(text, /lists only the text styles used under the nodes of this bucket \(2:1\); the file holds the whole design/);
    assert.match(text, /Manrope 700, size 16.*\(1 uses, e\.g\. node 2:2\)/, 'the use count is the one inside the bucket');
  });
  it('keeps the parts of a listed outline through their parent', () => {
    const text = savedSourcesText(project(), { nodes: ['1:1'] });
    assert.deepEqual(listed(text), ['hero.txt', 'hero--1-2.txt', 'variables.txt']);
    assert.match(text, /Display/);
    assert.doesNotMatch(text, /Serif/);
  });
  it('lists the buckets of two sections without each other', () => {
    const root = project();
    assert.doesNotMatch(savedSourcesText(root, { nodes: ['1:1'] }), /pricing\.txt \(/);
    assert.doesNotMatch(savedSourcesText(root, { nodes: ['2:1'] }), /hero\.txt \(/);
  });
  it('reports a listed id that is not saved, and goes on with the ones that are', () => {
    const said = [];
    const text = savedSourcesText(project(), { nodes: ['2:1', '9:9'], note: (line) => said.push(line) });
    assert.deepEqual(listed(text), ['pricing.txt', 'variables.txt']);
    assert.ok(said.some((line) => /9:9, which is not in the saved design/.test(line)));
  });
  it('gives the whole design, and says so, when none of the listed ids is saved', () => {
    const said = [];
    const text = savedSourcesText(project(), { nodes: ['9:9'], note: (line) => said.push(line) });
    assert.deepEqual(listed(text), ['hero.txt', 'hero--1-2.txt', 'pricing.txt', 'variables.txt']);
    assert.ok(said.some((line) => /none of them is in the saved design: this bucket gets all the saved values/.test(line)));
  });
  it('scopes the calls alone when there is no spec', () => {
    const root = project();
    rmSync(join(root, 'design', 'figma-spec.json'));
    assert.deepEqual(listed(savedSourcesText(root, { nodes: ['2:1'] })), ['pricing.txt', 'variables.txt']);
  });
});

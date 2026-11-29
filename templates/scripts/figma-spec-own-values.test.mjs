import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildSpec, specCovers, whyNotCovered } from './figma-spec.mjs';

const box = (x, y, width, height) => ({ x, y, width, height });
const blue = { r: 36 / 255, g: 80 / 255, b: 208 / 255, a: 1 };
const black = { r: 0, g: 0, b: 0, a: 0.25 };

// A card with a border, a shadow, a blur, uneven corners and a gradient background, and one with an image fill.
const answer = {
  name: 'Fixture',
  nodes: {
    '1:1': {
      document: {
        id: '1:1', name: 'Page', type: 'FRAME', absoluteBoundingBox: box(0, 0, 400, 300),
        children: [
          {
            id: '1:2', name: 'Card', type: 'FRAME', absoluteBoundingBox: box(10, 20, 200, 100),
            fills: [{ type: 'SOLID', color: blue }],
            strokes: [{ type: 'SOLID', color: blue, opacity: 0.5 }], strokeWeight: 2, strokeAlign: 'INSIDE',
            effects: [
              { type: 'DROP_SHADOW', color: black, offset: { x: 0, y: 4 }, radius: 12, spread: 1 },
              { type: 'INNER_SHADOW', visible: false, color: black, offset: { x: 1, y: 1 }, radius: 2 },
              { type: 'LAYER_BLUR', radius: 6 },
            ],
            cornerRadius: 'mixed', rectangleCornerRadii: [8, 8, 0, 0],
          },
          {
            id: '1:3', name: 'Hero', type: 'RECTANGLE', absoluteBoundingBox: box(0, 150, 400, 100),
            fills: [{ type: 'GRADIENT_LINEAR', opacity: 1, gradientStops: [{ position: 0, color: blue }, { position: 1, color: { r: 1, g: 1, b: 1, a: 1 } }] }],
          },
          { id: '1:4', name: 'Photo', type: 'RECTANGLE', absoluteBoundingBox: box(0, 260, 40, 40), fills: [{ type: 'IMAGE', imageRef: 'x' }] },
          {
            id: '1:5', name: 'Sides', type: 'FRAME', absoluteBoundingBox: box(0, 0, 10, 10),
            strokes: [{ type: 'SOLID', color: blue }], strokeWeight: 1, individualStrokeWeights: { top: 0, right: 0, bottom: 2, left: 0 },
          },
          { id: '1:6', name: 'Plain', type: 'FRAME', absoluteBoundingBox: box(0, 0, 10, 10), strokes: [], effects: [], rectangleCornerRadii: [4, 4, 4, 4], cornerRadius: 4 },
        ],
      },
    },
  },
};
const spec = buildSpec({ fileKey: 'K', nodes: ['1:1'], answer, fetchedAt: '2026-11-29T00:00:00.000Z' });
const find = (id, node = spec.frames[0]) => (node.id === id ? node : (node.children ?? []).map((child) => find(id, child)).find(Boolean));

describe('the version of the file in the spec source', () => {
  it('keeps version and lastModified from the REST answer, and leaves them out when the answer has none', () => {
    const withVersion = buildSpec({ fileKey: 'K', nodes: ['1:1'], answer: { ...answer, version: '4242', lastModified: '2026-11-28T10:00:00Z' }, fetchedAt: 'T' });
    assert.equal(withVersion.source.version, '4242');
    assert.equal(withVersion.source.lastModified, '2026-11-28T10:00:00Z');
    assert.equal('version' in spec.source, false);
    assert.equal('lastModified' in spec.source, false);
  });
});

describe('specCovers', () => {
  it('finds the top node, a nested node and a node written with a dash, and nothing else', () => {
    assert.equal(specCovers(spec, '1:1'), true);
    assert.equal(specCovers(spec, '1:6'), true);
    assert.equal(specCovers(spec, '1-3'), true);
    assert.equal(specCovers(spec, '9:9'), false);
    assert.equal(specCovers(spec, undefined), false);
    assert.equal(specCovers(null, '1:1'), false);
    assert.equal(specCovers({}, '1:1'), false);
  });
  it('compares the file key when the call gives one, and names the reason', () => {
    assert.equal(specCovers(spec, '1:2', 'K'), true);
    assert.equal(specCovers(spec, '1:2', 'OTHER'), false);
    assert.match(whyNotCovered(spec, '1:2', 'OTHER'), /another Figma file \(K, the call asks for OTHER\)/);
    assert.match(whyNotCovered(spec, '9:9', 'K'), /node 9:9 is not in the saved spec/);
    assert.match(whyNotCovered(spec, undefined, 'K'), /names no node id/);
    assert.match(whyNotCovered({ frames: [] }, '1:1'), /holds no nodes/);
    assert.equal(whyNotCovered(spec, '1:2'), null, 'no file key in the call: only the node id is compared');
  });
});

describe('own values of a node in the REST spec', () => {
  it('keeps the border: colour with its alpha, weight and where it sits', () => {
    assert.deepEqual(find('1:2').stroke, { color: '#2450d080', weight: 2, align: 'INSIDE' });
  });
  it('keeps per-side border weights only when they differ', () => {
    assert.deepEqual(find('1:5').stroke.weights, { top: 0, right: 0, bottom: 2, left: 0 });
    assert.equal(find('1:2').stroke.weights, undefined);
  });
  it('keeps visible shadows and blurs in order and leaves hidden ones out', () => {
    assert.deepEqual(find('1:2').effects, [
      { type: 'DROP_SHADOW', color: '#00000040', x: 0, y: 4, blur: 12, spread: 1 },
      { type: 'LAYER_BLUR', radius: 6 },
    ]);
  });
  it('keeps uneven corner radii, and none when all four are equal', () => {
    assert.deepEqual(find('1:2').cornerRadii, [8, 8, 0, 0]);
    assert.equal(find('1:6').cornerRadii, undefined);
    assert.equal(find('1:6').cornerRadius, 4);
  });
  it('keeps a gradient with its stops and says an image fill is an image', () => {
    assert.deepEqual(find('1:3').fillOther, { type: 'GRADIENT_LINEAR', stops: [{ position: 0, color: '#2450d0' }, { position: 1, color: '#ffffff' }] });
    assert.equal(find('1:3').fill, undefined);
    assert.deepEqual(find('1:4').fillOther, { type: 'IMAGE' });
  });
  it('keeps the solid fill of every node as before and adds nothing to a node without borders or effects', () => {
    assert.equal(find('1:2').fill, '#2450d0');
    assert.equal(find('1:2').fillOther, undefined);
    const plain = find('1:6');
    assert.equal(plain.stroke, undefined);
    assert.equal(plain.effects, undefined);
    assert.equal(plain.fillOther, undefined);
  });
});

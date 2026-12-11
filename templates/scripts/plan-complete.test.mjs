// Run: node --test plan-complete.test.mjs
// A plan that says what to build and links its design: the factory fills in the technical lines.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bucketE2e, bucketPlanProblems, planProblems } from './factory-guard.mjs';
import { parseDesignLine } from './design-guard.mjs';
import { figmaLinks, parseImagesLine, parseSourcesLine, planDesignNodes } from './figma-spec.mjs';
import { completePlan, referenceImages } from './plan-complete.mjs';

const KEY = 'n5iABADfx4c0Ju4OW6KcmE';
const link = (node) => `https://www.figma.com/design/${KEY}/App?node-id=${node}&t=abc`;
const plan = (lines) => `# Plan: app

## Intent Anchor

- Goal: people can sign in.

## Bucket map

| # | Bucket | Output | Status |
|---|---|---|---|
| 1 | Sign in | a sign-in screen | todo |

## Current bucket

**Bucket 1: Sign in**
- Done when: a person can sign in.
${lines}
`;
const SPEC = {
  frames: [
    { id: '28:11', name: 'Sign in / dark', width: 360, children: [] },
    { id: '30:5', name: 'Sign in', width: 1440, children: [] },
    { id: '40:1', name: 'Dark section', width: 4000, children: [{ id: '40:2', name: 'Phone', width: 360 }, { id: '40:3', name: 'icon', width: 24 }] },
  ],
};

describe('Figma links in a plan', () => {
  it('are read as the design source, without a Sources line', () => {
    const text = plan(`- Figma: ${link('28-11')} and ${link('30%3A5')}`);
    assert.deepEqual(figmaLinks(text).map((item) => item.node), ['28:11', '30:5']);
    assert.deepEqual(parseSourcesLine(text), { fileKey: KEY, nodes: ['28:11', '30:5'], line: 'the Figma links of the plan' });
    assert.deepEqual(planDesignNodes(text), ['28:11', '30:5']);
  });

  it('a Sources line still wins', () => {
    assert.deepEqual(parseSourcesLine(`- Sources: figma ${KEY} nodes 1:2\n${link('28-11')}`).nodes, ['1:2']);
  });
});

describe('referenceImages', () => {
  it('names each screen by its width and theme, and takes the screens inside a section', () => {
    assert.deepEqual(referenceImages(SPEC, ['28:11', '30:5', '40:1']), [
      { node: '28:11', name: 'mobile-360-dark' },
      { node: '30:5', name: 'web-1440-light' },
      { node: '40:2', name: 'phone-mobile-360-dark' },
    ]);
  });
});

describe('completePlan', () => {
  it('turns a Figma link into a design folder, reference images and e2e', () => {
    const { planText, notes } = completePlan(plan(`- Figma: ${link('28-11')}`), { spec: SPEC, canCompare: true });
    assert.equal(parseDesignLine(planText).dir, 'design/sign-in');
    assert.deepEqual(parseImagesLine(planText).images, [{ node: '28:11', name: 'mobile-360-dark' }]);
    assert.equal(bucketE2e(planText, '1'), true);
    assert.deepEqual([...planProblems(planText), ...bucketPlanProblems(planText)], []);
    assert.deepEqual(notes, []);
  });

  it('reads a link written on a "Design:" line as a link, not as a folder', () => {
    const { planText } = completePlan(plan(`- Design: ${link('28-11')}`), { spec: SPEC, canCompare: true });
    assert.equal(parseDesignLine(planText).dir, 'design/sign-in');
  });

  it('leaves a plan without a design alone', () => {
    const text = plan('- Steps: 1. build the form.');
    assert.deepEqual(completePlan(text, { spec: SPEC, canCompare: true }), { planText: text, notes: [] });
  });

  it('builds without the comparison, and says why, when the project has no e2e tests', () => {
    const { planText, notes } = completePlan(plan('- Design: design/home'), { canCompare: false });
    assert.equal(parseDesignLine(planText), null);
    assert.match(notes[0], /^Bucket 1: it has a design, but end-to-end tests are off/);
  });

  it('keeps the lines a plan does have', () => {
    const text = plan('- E2E: yes\n- Design: design/home\n- Design images: 1:1 = web-1440-light');
    assert.equal(completePlan(text, { spec: SPEC, canCompare: true }).planText, text);
  });
});

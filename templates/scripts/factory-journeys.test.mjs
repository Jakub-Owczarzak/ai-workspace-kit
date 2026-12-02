import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { conventionsNotes, journeyNotes, planNameNotes, sizeNotes } from './factory-guard.mjs';

const buckets = [{ id: '1', name: 'Table', e2e: true }, { id: '2', name: 'Docs', e2e: false }];

const plan = (anchor, block) => `## Intent Anchor\n\n**Goal:** x\n\n${anchor}\n\n## Bucket map\n\n## Current bucket\n\n**Bucket 1: Table**\n- Done when: x\n- E2E: yes\n${block}\n`;

describe('planNameNotes', () => {
  const known = { files: ['src/features/valuation/dcfCalc.ts', 'package.json'], mentions: (name) => name === 'grahamNumber' };
  const text = (steps) => `## Current bucket\n\n**Bucket 1: Table**\n- Steps: ${steps}\n- Done when: \`missingEverywhere()\` is not looked at here\n- TDD: no\n`;
  const pending = [{ id: '1', name: 'Table', pending: true }];

  it('names the files, folders and functions of the Steps that the code does not have', () => {
    const notes = planNameNotes(text('1. Fix `dcfEngine()` in `src/engine/dcf.ts`.\n  2. Move it to `src/engine/`.'), pending, known);
    assert.equal(notes.length, 1);
    assert.match(notes[0], /Bucket 1 \(Table\).*`dcfEngine\(\)`.*`src\/engine\/dcf\.ts`.*`src\/engine\/`.*new/);
  });

  it('is quiet about what exists, what a step marks as new, commands and prose', () => {
    assert.deepEqual(planNameNotes(text('1. Change `grahamNumber()` in `dcfCalc.ts` and `src/features/`, run `npm test`, keep `dark` mode.\n  2. Add a new `src/engine/dcf.ts`.\n  3. Call `src/engine/dcf.ts` from the table.'), pending, known), []);
  });
});

describe('sizeNotes', () => {
  const block = (id, steps, frames = '') => `**Bucket ${id}: B${id}**\n- Steps:\n${Array.from({ length: steps }, (_, index) => `  ${index + 1}. step`).join('\n')}\n- Design nodes: ${frames}\n- Done when: x\n`;
  const text = (blocks) => `## Current bucket\n\n${blocks.join('\n')}`;
  const list = [{ id: '1', name: 'B1', pending: false }, { id: '2', name: 'B2', pending: true }];

  it('warns when a pending bucket is much larger than the largest finished one', () => {
    const notes = sizeNotes(text([block('1', 4, '36:1160'), block('2', 8, '51:12096, 51:10920')]), list);
    assert.equal(notes.length, 1);
    assert.match(notes[0], /Bucket 2 \(B2\).*10.*5.*split/);
  });

  it('is quiet for a bucket of about the same size, and when nothing is finished yet', () => {
    assert.deepEqual(sizeNotes(text([block('1', 6), block('2', 7)]), list), []);
    assert.deepEqual(sizeNotes(text([block('2', 20)]), [list[1]]), []);
  });
});

describe('conventionsNotes', () => {
  it('notes an Intent Anchor without a Conventions line, also when a bucket mentions one', () => {
    const notes = conventionsNotes(plan('', '- Conventions: in the bucket only'));
    assert.equal(notes.length, 1);
    assert.match(notes[0], /Conventions/);
  });

  it('notes a line that is still the placeholder of the template', () => {
    assert.equal(conventionsNotes(plan('**Conventions:** <where new files go>', '')).length, 1);
  });

  it('is quiet when the Intent Anchor has the line, written either way', () => {
    assert.deepEqual(conventionsNotes(plan('**Conventions:** one folder per component', '')), []);
    assert.deepEqual(conventionsNotes(plan('- Conventions: one folder per component', '')), []);
  });
});

describe('journeyNotes', () => {
  it('is quiet when the plan has an entry point and the E2E bucket has journeys', () => {
    const text = plan('**Entry point**\n- `/` is home', '- Journeys: open / -> tap Table');
    assert.deepEqual(journeyNotes(text, buckets), []);
  });

  it('notes a missing entry point', () => {
    const notes = journeyNotes(plan('', '- Journeys: open / -> tap Table'), buckets);
    assert.equal(notes.length, 1);
    assert.match(notes[0], /Entry point/);
  });

  it('notes an E2E bucket without journeys, and ignores buckets without E2E', () => {
    const notes = journeyNotes(plan('**Entry point**\n- /', ''), buckets);
    assert.equal(notes.length, 1);
    assert.match(notes[0], /Bucket 1 .*Journeys/);
  });

  it('says nothing when no bucket runs E2E', () => {
    assert.deepEqual(journeyNotes(plan('', ''), [{ id: '2', name: 'Docs', e2e: false }]), []);
  });
});

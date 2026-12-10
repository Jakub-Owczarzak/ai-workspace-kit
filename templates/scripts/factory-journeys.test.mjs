import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { copiedScreenshots } from './design-guard.mjs';
import { bucketSizeLimit, conventionsNotes, e2eBucketNote, journeyNotes, planNameNotes, sizeNotes, sizeProblems, verifyBucket } from './factory-guard.mjs';

describe('a copied screenshot', () => {
  const shots = (files) => {
    const root = mkdtempSync(join(tmpdir(), 'factory-shots-'));
    mkdirSync(join(root, 'e2e-out'));
    for (const [name, content] of Object.entries(files)) writeFileSync(join(root, 'e2e-out', name), content);
    return root;
  };

  it('is one picture saved under the names of two viewports', () => {
    const root = shots({ 'home-phone-360-light.png': 'same', 'home-tablet-834-light.png': 'same', 'home-phone-360-dark.png': 'other' });
    const problems = copiedScreenshots(join(root, 'e2e-out'), ['home-phone-360-light.png', 'home-tablet-834-light.png', 'home-phone-360-dark.png']);
    rmSync(root, { recursive: true, force: true });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /home-phone-360-light\.png, home-tablet-834-light\.png.*same picture/);
  });

  it('is not two pictures of one viewport, nor a file name without a viewport', () => {
    const files = { 'a-phone-360-light.png': 'same', 'b-phone-360-light.png': 'same', 'plain.png': 'same' };
    const root = shots(files);
    const problems = copiedScreenshots(join(root, 'e2e-out'), Object.keys(files));
    rmSync(root, { recursive: true, force: true });
    assert.deepEqual(problems, []);
  });

  it('makes verify fail', () => {
    const root = mkdtempSync(join(tmpdir(), 'factory-verify-'));
    writeFileSync(join(root, 'AGENTS.md'), '**Commands**\n```\nnpm run e2e   # e2e\n```\n');
    const run = () => {
      mkdirSync(join(root, 'e2e-out'), { recursive: true });
      writeFileSync(join(root, 'e2e-out', 'home-phone-360-light.png'), 'same');
      writeFileSync(join(root, 'e2e-out', 'home-web-1440-light.png'), 'same');
      return { status: 0, stdout: '' };
    };
    const result = verifyBucket(root, '1', { e2e: true, run });
    rmSync(root, { recursive: true, force: true });
    const failed = result.results.find((item) => item.name === 'screenshots');
    assert.equal(failed?.exit, 1);
    assert.match(failed.tail, /same picture/);
  });
});

describe('e2eBucketNote', () => {
  const text = (row, e2e = 'yes') => `## Bucket map\n\n| # | Bucket | Output | Status |\n|---|---|---|---|\n| 1 | Table | x | ${row} |\n| 2 | Docs | y | pending |\n\n## Current bucket\n\n**Bucket 1: Table**\n- E2E: ${e2e}\n\n**Bucket 2: Docs**\n- E2E: no\n`;
  const project = (state) => {
    const root = mkdtempSync(join(tmpdir(), 'factory-e2e-'));
    if (state) {
      mkdirSync(join(root, '.claude', 'factory'), { recursive: true });
      writeFileSync(join(root, '.claude', 'factory', 'driver-state.json'), JSON.stringify(state));
    }
    return root;
  };
  const toBuild = [{ id: '2', name: 'Docs', e2e: false }];
  const noteFor = (planText, state) => {
    const root = project(state);
    try {
      return e2eBucketNote(root, planText, toBuild);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  it('counts a bucket that is still being built although its row already says done', () => {
    const { wanted } = noteFor(text('done: built by the driver, 3 files'), { buckets: { 1: { step: 'build' } } });
    assert.deepEqual(wanted.map((bucket) => bucket.id), ['1']);
  });

  it('names the finished buckets that are marked, when nothing left to build is', () => {
    const { wanted, none } = noteFor(text('done: PR 4'), { buckets: { 1: { step: 'done' } } });
    assert.deepEqual(wanted, []);
    assert.match(none, /no bucket that is still to build is marked E2E: yes.*done: 1\b/);
  });

  it('says that no bucket is marked when none is', () => {
    assert.match(noteFor(text('done', 'no')).none, /but no bucket is marked E2E: yes/);
  });
});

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

  it('shows the first six missing names and counts the rest', () => {
    const steps = Array.from({ length: 9 }, (_, i) => `\`missing${i}Thing()\``).join(', ');
    const [note] = planNameNotes(text(`1. Fix ${steps}.`), pending, known);
    assert.match(note, /`missing5Thing\(\)` and 3 more\./);
    assert.doesNotMatch(note, /missing6Thing/);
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

  it('with a limit for the builder, warns about a bucket above it even when nothing is finished', () => {
    const notes = sizeNotes(text([block('2', 12)]), [list[1]], { maxSize: 8 });
    assert.equal(notes.length, 1);
    assert.match(notes[0], /Bucket 2 \(B2\) has 12 steps.*about 8.*maxBucketSteps/);
    assert.deepEqual(sizeNotes(text([block('2', 8)]), [list[1]], { maxSize: 8 }), []);
  });

  it('says it once when a bucket is above the limit and also far above the finished ones', () => {
    assert.equal(sizeNotes(text([block('1', 4), block('2', 12)]), list, { maxSize: 8 }).length, 1);
  });

  it('is a problem, not a note, when a bucket is more than twice what the builder holds (17 steps for a room of 8)', () => {
    const plan = text([block('1', 4), block('2', 17)]);
    const problems = sizeProblems(plan, list, { maxSize: 8 });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /Bucket 2 \(B2\) has 17 steps.*more than 2 times.*Split it.*maxBucketSteps/);
    assert.deepEqual(sizeNotes(plan, list, { maxSize: 8 }).filter((note) => /has 17 steps/.test(note)), [], 'not said twice');
    assert.deepEqual(sizeProblems(text([block('2', 16)]), [list[1]], { maxSize: 8 }), []);
    assert.deepEqual(sizeProblems(plan, list, {}), []);
  });
});

describe('bucketSizeLimit', () => {
  const projectWith = (config) => {
    const root = mkdtempSync(join(tmpdir(), 'size-limit-'));
    mkdirSync(join(root, '.claude'));
    if (config) writeFileSync(join(root, '.claude', 'orchestrator.json'), JSON.stringify(config));
    return root;
  };
  it('is 8 for a local builder, none for a paid one, and limits.maxBucketSteps wins', () => {
    assert.equal(bucketSizeLimit(projectWith({ workers: { builder: { side: 'local' } }, limits: {} })), 8);
    assert.equal(bucketSizeLimit(projectWith({ workers: { builder: { side: 'paid' } }, limits: {} })), null);
    assert.equal(bucketSizeLimit(projectWith({ workers: { builder: { side: 'local' } }, limits: { maxBucketSteps: 12 } })), 12);
    assert.equal(bucketSizeLimit(projectWith(null)), null);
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

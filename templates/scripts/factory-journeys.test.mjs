import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { journeyNotes } from './factory-guard.mjs';

const buckets = [{ id: '1', name: 'Table', e2e: true }, { id: '2', name: 'Docs', e2e: false }];

const plan = (anchor, block) => `## Intent Anchor\n\n**Goal:** x\n\n${anchor}\n\n## Bucket map\n\n## Current bucket\n\n**Bucket 1: Table**\n- Done when: x\n- E2E: yes\n${block}\n`;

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

// Run: node --test templates/scripts/factory-guard-needs.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bucketNeeds, needsNotes } from './factory-guard.mjs';

const plan = [
  '**Bucket 1: Local**',
  '- Goal: none',
  '',
  '**Bucket 2: Payments**',
  '- Needs: stripe, `KEY_A` in .env.test, KEY_B in .env.test, KEY_C',
].join('\n');

test('a Needs line is read as programs and keys', () => {
  assert.deepEqual(bucketNeeds(plan, '1'), []);
  assert.deepEqual(bucketNeeds(plan, '2'), [{ tool: 'stripe' }, { key: 'KEY_A', file: '.env.test' }, { key: 'KEY_B', file: '.env.test' }, { key: 'KEY_C', file: undefined }]);
});

test('only what is missing is reported, by name', () => {
  const root = mkdtempSync(join(tmpdir(), 'needs-'));
  try {
    writeFileSync(join(root, '.env.test'), 'KEY_A=secretvalue\nKEY_B=""\n');
    // The real platform: a Windows temp path cannot be split the way a Linux PATH is.
    writeFileSync(join(root, process.platform === 'win32' ? 'stripe.cmd' : 'stripe'), '');
    const notes = needsNotes(root, plan, [{ id: '1' }, { id: '2' }], { env: { PATH: root } });
    assert.equal(notes.length, 1);
    assert.match(notes[0], /Bucket 2 needs.*: KEY_B in \.env\.test, KEY_C\./);
    assert.doesNotMatch(notes[0], /secretvalue/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

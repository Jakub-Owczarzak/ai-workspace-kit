// Run: node --test lib/shipped.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fingerprint } from './manifest.mjs';
import { shippedKey } from './shipped.mjs';
import { currentShipped } from '../scripts/shipped-versions.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('a skill has one name whichever tool folder it is installed in', () => {
  assert.equal(shippedKey('.claude\\skills\\wk-e2e-tests\\SKILL.md'), 'skills/wk-e2e-tests/SKILL.md');
  assert.equal(shippedKey('.agents/skills/wk-e2e-tests/SKILL.md'), 'skills/wk-e2e-tests/SKILL.md');
  assert.equal(shippedKey('.claude/agents/factory-builder.md'), 'agents/factory-builder.md');
  assert.equal(shippedKey('scripts\\factory-guard.mjs'), 'scripts/factory-guard.mjs');
});

test('the current version of every file the kit writes is in the table', () => {
  const table = JSON.parse(readFileSync(join(root, 'lib', 'shipped-hashes.json'), 'utf8'));
  const missing = currentShipped(root).filter(({ key, content }) => !table[key]?.includes(fingerprint(content))).map(({ key }) => key);
  assert.deepEqual(missing, [], 'run: node scripts/build-shipped-hashes.mjs');
});

// The copy valuation_app had: installed from a commit no release tag holds (needs the full git history, as CI has).
test('a version from an untagged commit is in the table', () => {
  const table = JSON.parse(readFileSync(join(root, 'lib', 'shipped-hashes.json'), 'utf8'));
  const old = execFileSync('git', ['show', '32bdf1c:templates/scripts/factory-guard.mjs'], { cwd: root, maxBuffer: 16 * 1024 * 1024 });
  assert.ok(table['scripts/factory-guard.mjs'].includes(fingerprint(old)));
});

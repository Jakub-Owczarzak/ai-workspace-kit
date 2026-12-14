// A plain plan (buckets and Figma links) run without the driver: the guard's own commands fill in the technical lines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const GUARD = fileURLToPath(new URL('./factory-guard.mjs', import.meta.url));
const PLAN = '# Plan\n\n## Buckets\n\n### Bucket 1: Sign in\n- Goal: a sign in screen\n- Figma: https://www.figma.com/design/AbCdEf1234567890abcdef/App?node-id=28-11\n- Done when: it shows\n';

function project({ spec } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'wk-plain-'));
  writeFileSync(join(root, 'PLAN.md'), PLAN);
  writeFileSync(join(root, 'AGENTS.md'), '# Demo\n\n## Commands\n\n```\nnode e2e.mjs   # e2e\n```\n');
  if (spec) {
    mkdirSync(join(root, 'design'));
    writeFileSync(join(root, 'design', 'figma-spec.json'), JSON.stringify(spec));
  }
  return root;
}

const excerpt = (root, e2e = 'browser') => spawnSync(process.execPath, [GUARD, 'plan-excerpt', '--bucket', '1', '--root', root], { encoding: 'utf8', env: { ...process.env, TEST_E2E: e2e } });

test('the excerpt of a linked bucket names its design folder, images and e2e', () => {
  const run = excerpt(project({ spec: { frames: [{ id: '28:11', name: 'Sign in dark', width: 360 }] } }));
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /- Design: design\/sign-in\n- Design images: 28:11 = mobile-360-dark\n- E2E: yes/);
});

test('before the design is saved the bucket is already marked for e2e', () => {
  const run = excerpt(project());
  assert.match(run.stdout, /- E2E: yes/);
  assert.doesNotMatch(run.stdout, /- Design/);
});

test('with e2e off the plan stays as written', () => {
  const run = excerpt(project(), 'off');
  assert.doesNotMatch(run.stdout, /- E2E|- Design/);
});

// Run: node --test factory-browsers.test.mjs
// The browser tests of a bucket must not start half the machine's cores as browsers.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { capWorkers } from './factory-run.mjs';

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});
const project = (scripts) => {
  const root = mkdtempSync(join(tmpdir(), 'factory-workers-'));
  roots.push(root);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts }));
  return root;
};

describe('capWorkers', () => {
  const root = project({ e2e: 'playwright test', 'e2e:full': 'expo export && playwright test', unit: 'vitest', cypress: 'cypress run' });

  it('caps a package script that runs playwright, with each package manager\'s way of passing it on', () => {
    assert.equal(capWorkers('npm run e2e', root, 2), 'npm run e2e -- --workers=2');
    assert.equal(capWorkers('pnpm e2e', root, 2), 'pnpm e2e --workers=2');
    assert.equal(capWorkers('yarn run e2e:full', root, 3), 'yarn run e2e:full --workers=3');
  });

  it('caps a playwright command written out', () => {
    assert.equal(capWorkers('npx playwright test', root, 2), 'npx playwright test --workers=2');
  });

  it('leaves everything else alone', () => {
    assert.equal(capWorkers('npm run unit', root, 2), 'npm run unit');
    assert.equal(capWorkers('npm run cypress', root, 2), 'npm run cypress');
    assert.equal(capWorkers('npm run missing', root, 2), 'npm run missing');
    assert.equal(capWorkers('npm run e2e -- --workers=6', root, 2), 'npm run e2e -- --workers=6');
    assert.equal(capWorkers('npm run e2e', root, 0), 'npm run e2e');
  });
});

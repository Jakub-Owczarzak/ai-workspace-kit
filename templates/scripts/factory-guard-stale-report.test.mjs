// Run: node --test templates/scripts/factory-guard-stale-report.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const guard = fileURLToPath(new URL('./factory-guard.mjs', import.meta.url));

test('verifying again sets the earlier stop report aside', () => {
  const root = mkdtempSync(join(tmpdir(), 'stale-'));
  try {
    const factory = join(root, '.claude', 'factory');
    mkdirSync(factory, { recursive: true });
    writeFileSync(join(factory, 'report.md'), 'Factory stopped\n');
    spawnSync('node', [guard, 'verify', '--bucket', '1'], { cwd: root });
    assert.ok(!existsSync(join(factory, 'report.md')));
    assert.equal(readFileSync(join(factory, 'report.stale.md'), 'utf8'), 'Factory stopped\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

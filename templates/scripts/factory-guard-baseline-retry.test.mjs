// Run: node --test templates/scripts/factory-guard-baseline-retry.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordBaseline } from './factory-guard.mjs';

function baselineWith(statuses, output = 'boom') {
  const root = mkdtempSync(join(tmpdir(), 'baseline-'));
  try {
    writeFileSync(join(root, 'AGENTS.md'), '```\nnpm test   # tests\n```\n');
    let calls = 0;
    const state = recordBaseline(root, { run: () => ({ status: statuses[calls++], stdout: output, stderr: '' }) });
    return { result: state.commands.test, calls };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('a check that fails once and then passes is recorded as passing and flaky', () => {
  const { result, calls } = baselineWith([1, 0]);
  assert.deepEqual([result.exit, result.flaky, calls], [0, true, 2]);
});

test('a check that fails twice stays failing', () => {
  const { result, calls } = baselineWith([1, 1]);
  assert.deepEqual([result.exit, result.flaky, calls], [1, undefined, 2]);
});

test('a passing check and a missing command run once', () => {
  assert.equal(baselineWith([0]).calls, 1);
  assert.equal(baselineWith([127]).calls, 1);
});

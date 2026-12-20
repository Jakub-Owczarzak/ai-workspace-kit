import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { verifyBucket } from './factory-guard.mjs';

const AGENTS = ['# App', '', '**Commands**', '```', 'pnpm db:start   # services: start the local stack', 'pnpm test       # tests', '```', ''].join('\n');

function project() {
  const root = mkdtempSync(join(tmpdir(), 'verify-services-'));
  writeFileSync(join(root, 'AGENTS.md'), AGENTS);
  return root;
}

test('verify starts the services before the checks, as the script driver does', () => {
  const root = project();
  try {
    const ran = [];
    verifyBucket(root, '1', { run: (command) => (ran.push(command), { status: 0, stdout: '', stderr: '' }) });
    assert.deepEqual(ran, ['pnpm db:start', 'pnpm test']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('verify reports a stack that cannot start, and still runs the checks', () => {
  const root = project();
  try {
    const result = verifyBucket(root, '1', { run: (command) => (command === 'pnpm db:start' ? { status: 1, stdout: '', stderr: 'docker is not running' } : { status: 0, stdout: '', stderr: '' }) });
    const services = result.results.find((item) => item.name === 'services');
    assert.equal(services.exit, 1);
    assert.match(services.tail, /docker is not running/);
    assert.equal(result.ok, false);
    assert.ok(result.results.some((item) => item.command === 'pnpm test'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

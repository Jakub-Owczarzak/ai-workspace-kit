import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { logRun, preflight } from './factory-guard.mjs';

function project(agents) {
  const root = mkdtempSync(join(tmpdir(), 'lock-docker-'));
  execFileSync('git', ['init', '-q'], { cwd: root });
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(join(root, '.claude', 'workflow.json'), JSON.stringify({ profile: 'solo', overrides: { 'factory.mode': 'local' } }));
  if (agents) writeFileSync(join(root, 'AGENTS.md'), agents);
  return root;
}

const WITH_DB = ['# App', '**Commands**', '```', 'pnpm db:start   # services: the local stack', 'pnpm test       # tests', '```', ''].join('\n');
const fakeRunner = (dockerStatus) => (command) => (command === 'docker' ? { status: dockerStatus, stdout: '' } : { status: 0, stdout: '' });

test('preflight removes a run lock whose process is gone and says so', () => {
  const root = project();
  try {
    mkdirSync(join(root, '.claude', 'factory'), { recursive: true });
    writeFileSync(join(root, '.claude', 'factory', 'run.lock'), JSON.stringify({ pid: 2147483646 }));
    const result = preflight(root, { run: fakeRunner(0) });
    assert.ok(!existsSync(join(root, '.claude', 'factory', 'run.lock')));
    assert.ok(result.notes.some((note) => /stale run lock/.test(note)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('preflight keeps the lock of a live process', () => {
  const root = project();
  try {
    mkdirSync(join(root, '.claude', 'factory'), { recursive: true });
    writeFileSync(join(root, '.claude', 'factory', 'run.lock'), JSON.stringify({ pid: process.pid }));
    preflight(root, { run: fakeRunner(0) });
    assert.ok(existsSync(join(root, '.claude', 'factory', 'run.lock')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('preflight stops a project whose services need Docker when Docker is not running, and only then', () => {
  const needs = project(WITH_DB);
  const plain = project('# App\n**Commands**\n```\nnpm test   # tests\n```\n');
  try {
    assert.ok(preflight(needs, { run: fakeRunner(1) }).problems.some((problem) => /Docker is not running/.test(problem)));
    assert.ok(!preflight(needs, { run: fakeRunner(0) }).problems.some((problem) => /Docker/.test(problem)));
    assert.ok(!preflight(plain, { run: fakeRunner(1) }).problems.some((problem) => /Docker/.test(problem)));
  } finally {
    rmSync(needs, { recursive: true, force: true });
    rmSync(plain, { recursive: true, force: true });
  }
});

test('logRun appends driver-style lines to run-log.txt', () => {
  const root = project();
  try {
    logRun(root, 'Bucket 1: verify passed.');
    logRun(root, 'second');
    const lines = readFileSync(join(root, '.claude', 'factory', 'run-log.txt'), 'utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    assert.match(lines[0], /^\[\d\d:\d\d:\d\d\] Bucket 1: verify passed\.$/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

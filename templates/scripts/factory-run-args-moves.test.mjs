// Run: node --test templates/scripts/factory-run-args-moves.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { moveAllOrNone, unknownArguments } from './factory-run.mjs';

const driver = fileURLToPath(new URL('./factory-run.mjs', import.meta.url));

test('every documented flag is known, and a value is never read as a flag', () => {
  assert.deepEqual(unknownArguments(['--sources-only', '--local', '--all-local', '--require-local-workers', '--push-approved', '--detach', '--wait', '--keeper']), []);
  assert.deepEqual(unknownArguments(['--answer', 'a.md', '--answer', 'b.md', '--budget', '5', '--root', 'x']), []);
  assert.deepEqual(unknownArguments(['--help']), ['--help']);
});

test('--help and a mistyped flag start nothing', () => {
  const root = mkdtempSync(join(tmpdir(), 'args-'));
  try {
    assert.match(execFileSync('node', [driver, '--help'], { cwd: root, encoding: 'utf8' }), /--sources-only/);
    assert.throws(() => execFileSync('node', [driver, '--source-only'], { cwd: root, encoding: 'utf8', stdio: 'pipe' }), (error) => /nothing was started/.test(error.stdout));
    assert.ok(!existsSync(join(root, '.claude')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const locked = (code) => Object.assign(new Error(code), { code });

test('a move that is locked for a moment is tried again', () => {
  let calls = 0;
  moveAllOrNone([['a', 'b']], { pauseMs: 1, move: () => { calls += 1; if (calls < 3) throw locked('EPERM'); } });
  assert.equal(calls, 3);
});

test('a move that stays locked undoes the others and names the path', () => {
  const made = [];
  const move = (from, to) => {
    if (from === 'shots') throw locked('EPERM');
    made.push(`${from}>${to}`);
  };
  assert.throws(() => moveAllOrNone([['a', 'x/a'], ['b', 'x/b'], ['shots', 'x/shots']], { move, tries: 2, pauseMs: 1 }), /could not move shots \(EPERM\).*nothing was moved/);
  assert.deepEqual(made, ['a>x/a', 'b>x/b', 'x/b>b', 'x/a>a']);
});

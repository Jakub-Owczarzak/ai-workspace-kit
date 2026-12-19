import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { init, TARGET } from './init.mjs';

test('init counts a kit file that differs only in line endings as unchanged and leaves it alone', () => {
  const dir = mkdtempSync(join(tmpdir(), 'init-eol-'));
  try {
    init({ dir });
    const file = join(dir, TARGET, 'docs', 'concepts.md');
    const lf = readFileSync(file, 'utf8');
    const crlf = lf.replace(/\r?\n/g, '\r\n');
    writeFileSync(file, crlf);
    const second = init({ dir });
    assert.equal(second.blocked, false);
    assert.equal(second.skipped.length, 0);
    assert.equal(second.created.length, 0);
    assert.ok(second.unchanged.includes(join('docs', 'concepts.md')) || second.unchanged.some((path) => path.endsWith('concepts.md')));
    assert.equal(readFileSync(file, 'utf8'), crlf);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('init still reports a kit file whose text really differs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'init-eol-'));
  try {
    init({ dir });
    const file = join(dir, TARGET, 'docs', 'concepts.md');
    writeFileSync(file, `${readFileSync(file, 'utf8')}\nan edit\n`);
    const second = init({ dir });
    assert.equal(second.blocked, true);
    assert.ok(second.skipped.some((path) => path.endsWith('concepts.md')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

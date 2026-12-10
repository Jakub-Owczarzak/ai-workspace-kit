import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { commitNote } from './commit-note.mjs';

// Run 14: a kit update left 19 files uncommitted, and the next factory run was refused with nothing having warned.
const FILES = ['scripts/factory-guard.mjs', '.claude/skills/wk-run-factory/SKILL.md', '.claude/workspace-kit/manifest.json', '.claude/factory/state.json', 'src/app.js'];
const report = { created: [], updated: ['scripts\\factory-guard.mjs'], unchanged: ['.claude/skills/wk-run-factory/SKILL.md'] };

const write = (dir, path, text) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
};

function repository(run) {
  const dir = mkdtempSync(join(tmpdir(), 'wk-commit-note-'));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', ...args], { cwd: dir });
  try {
    git('init', '-q');
    for (const path of FILES) write(dir, path, 'one\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('says which changed kit files block a factory run, and gives the commands', () => {
  repository((dir) => {
    for (const path of FILES) write(dir, path, 'two\n');
    const note = commitNote({ dir, report });
    assert.match(note, /^3 changed kit file\(s\) are not committed/);
    assert.match(note, /git add -- .*"scripts\/factory-guard\.mjs"/);
    assert.match(note, /"\.claude\/workspace-kit\/manifest\.json"/);
    assert.match(note, /git commit -m/);
    assert.doesNotMatch(note, /src\/app\.js/, 'the user\'s own change is not the kit\'s to commit');
    assert.doesNotMatch(note, /\.claude\/factory\//, 'run state does not stop a run');
  });
});

test('is quiet when the kit files are committed, even with other changes', () => {
  repository((dir) => {
    write(dir, 'src/app.js', 'two\n');
    assert.equal(commitNote({ dir, report }), null);
  });
});

test('is quiet without the factory, and outside a git repository', () => {
  repository((dir) => {
    write(dir, '.claude/skills/wk-run-factory/SKILL.md', 'two\n');
    assert.equal(commitNote({ dir, report: { created: [], updated: [], unchanged: ['.claude/skills/wk-run-factory/SKILL.md'] } }), null);
  });
  const dir = mkdtempSync(join(tmpdir(), 'wk-no-git-'));
  try {
    assert.equal(commitNote({ dir, report }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

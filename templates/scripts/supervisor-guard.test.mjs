import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { planPatch, restoreOutside, snapshotTree } from './supervisor-guard.mjs';

const roots = [];
afterEach(() => { while (roots.length) rmSync(roots.pop(), { recursive: true, force: true }); });

const git = (root, ...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const put = (root, path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
const get = (root, path) => readFileSync(join(root, path), 'utf8');

function repo() {
  const root = mkdtempSync(join(tmpdir(), 'supervisor-guard-'));
  roots.push(root);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 'test@example.invalid');
  git(root, 'config', 'user.name', 'test');
  git(root, 'config', 'core.autocrlf', 'false');
  put(root, '.gitignore', '.claude/factory/\ne2e-out/\n');
  put(root, 'src/app.js', 'one\n');
  put(root, 'src/staged.js', 'start\n');
  put(root, 'PLAN.md', 'plan\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'start');
  // A bucket in progress: a staged change, with more work on top of it, and a new file.
  put(root, 'src/staged.js', 'built\n');
  git(root, 'add', 'src/staged.js');
  put(root, 'src/staged.js', 'built and fixed\n');
  put(root, 'src/new.js', 'new\n');
  return root;
}

describe('the tree after a supervisor call', () => {
  it('leaves the run\'s own folders and an untouched tree alone', () => {
    const root = repo();
    const before = snapshotTree(root);
    put(root, '.claude/factory/driver-state.json', '{}');
    put(root, 'e2e-out/shot.png', 'png');
    put(root, 'PLAN.md', 'plan patched\n');
    assert.deepEqual(restoreOutside(root, before, { keepDir: join(root, '.claude', 'factory', 'kept') }), { reverted: [], headMoved: false });
    assert.equal(get(root, 'PLAN.md'), 'plan patched\n', 'the plan is judged line by line, not here');
  });

  it('puts back changed, new, deleted and staged product files, and keeps a copy of what the supervisor wrote', () => {
    const root = repo();
    const index = git(root, 'write-tree');
    const before = snapshotTree(root);
    put(root, 'src/app.js', 'changed\n');
    put(root, 'src/staged.js', 'overwritten\n');
    put(root, 'src/extra.js', 'extra\n');
    rmSync(join(root, 'src', 'new.js'));
    git(root, 'add', '-A');
    const keepDir = join(root, '.claude', 'factory', 'kept');
    const result = restoreOutside(root, before, { keepDir });
    assert.deepEqual(result.reverted.sort(), ['src/app.js', 'src/extra.js', 'src/new.js', 'src/staged.js']);
    assert.equal(get(root, 'src/app.js'), 'one\n');
    assert.equal(get(root, 'src/staged.js'), 'built and fixed\n');
    assert.equal(get(root, 'src/new.js'), 'new\n');
    assert.equal(existsSync(join(root, 'src', 'extra.js')), false);
    assert.equal(git(root, 'write-tree'), index, 'the index is as it was');
    assert.equal(readFileSync(join(keepDir, 'src', 'extra.js'), 'utf8'), 'extra\n');
    assert.equal(readFileSync(join(keepDir, 'src', 'staged.js'), 'utf8'), 'overwritten\n');
  });

  it('says when the history moved, which it cannot put back', () => {
    const root = repo();
    const before = snapshotTree(root);
    git(root, 'commit', '-q', '-m', 'the supervisor committed');
    assert.equal(restoreOutside(root, before, { keepDir: join(root, '.claude', 'factory', 'kept') }).headMoved, true);
  });
});

describe('a plan patch by the supervisor', () => {
  const PLAN = [
    '# Plan', '', '## Intent Anchor', 'The design wins over the written spec.', '- Sources: figma abc nodes 1:1', '',
    '**Bucket 1: Table**', '- Goal: build the table.', '- Done when: it matches the phone-* shots.', '- E2E: no', '- Design: design/table (screenshots: web-*)', '',
    '**Bucket 2: Form**', '- Goal: build the form.', '- E2E: yes', '',
  ].join('\n');
  const RULE = 'Done when: it matches the phone-* shots.';
  const judge = (change, rule = RULE) => planPatch(PLAN, change(PLAN), rule);

  it('is nothing when the plan did not change', () => {
    assert.deepEqual(judge((plan) => plan, null), { changed: false, problems: [], patches: [] });
  });

  it('allows a technical line, a new one, and tests switched on, with a quoted plan sentence', () => {
    const result = judge((plan) => plan.replace('(screenshots: web-*)', '(screenshots: web-*, phone-*)').replace('- E2E: no', '- E2E: yes\n- Screenshots: phone-*').replace('nodes 1:1', 'nodes 1:1, 2:2'));
    assert.deepEqual(result.problems, []);
    assert.equal(result.changed, true);
    assert.deepEqual(result.patches.map((patch) => patch.where), ['the header', 'bucket 1']);
    assert.ok(result.patches[1].after.includes('- Screenshots: phone-*'));
  });

  it('refuses any other line, tests switched off, a removed line and a line moved to another bucket', () => {
    const refused = [
      (plan) => plan.replace('build the table', 'build a list'),
      (plan) => plan.replace('- E2E: yes', '- E2E: no'),
      (plan) => plan.replace('- E2E: yes\n', ''),
      (plan) => plan.replace('- Design: design/table (screenshots: web-*)\n', ''),
      (plan) => plan.replace('- Design: design/table (screenshots: web-*)\n', '').replace('- Goal: build the form.', '- Goal: build the form.\n- Design: design/table (screenshots: web-*)'),
    ];
    for (const change of refused) assert.ok(judge(change).problems.length, change(PLAN));
  });

  it('refuses a patch that quotes no sentence of the plan', () => {
    const change = (plan) => plan.replace('web-*)', 'phone-*)');
    for (const rule of [null, 'The owner said so yesterday.', 'plan', '- Design: design/table (screenshots: web-*)']) {
      assert.match(planPatch(PLAN, change(PLAN), rule).problems.join(' '), /quote/, String(rule));
    }
  });
});

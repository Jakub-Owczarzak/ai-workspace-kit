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

  const pkg = (scripts, more = {}) => `${JSON.stringify({ name: 'x', scripts, ...more }, null, 2)}\n`;
  const SERVE = 'expo export --platform web && serve dist -l 4175';
  const OWN_SERVE = 'expo export --platform web && node scripts/e2e-serve.mjs dist 4175';

  function withServer() {
    const root = repo();
    put(root, 'package.json', pkg({ e2e: 'playwright test', 'e2e:serve': SERVE }));
    git(root, 'add', 'package.json');
    git(root, 'commit', '-q', '-m', 'package');
    return root;
  }
  const restore = (root, before, testServer = true) => restoreOutside(root, before, { keepDir: join(root, '.claude', 'factory', 'kept'), testServer });

  it('keeps a repaired test server: a scripts/e2e-serve file and the e2e:serve line', () => {
    const root = withServer();
    const before = snapshotTree(root);
    put(root, 'scripts/e2e-serve.mjs', 'server\n');
    put(root, 'package.json', pkg({ e2e: 'playwright test', 'e2e:serve': OWN_SERVE }));
    assert.deepEqual(restore(root, before), { reverted: [], headMoved: false, testServer: ['package.json', 'scripts/e2e-serve.mjs'] });
    assert.equal(get(root, 'scripts/e2e-serve.mjs'), 'server\n');
  });

  it('puts the test server back too when the repair did not work', () => {
    const root = withServer();
    const before = snapshotTree(root);
    put(root, 'scripts/e2e-serve.mjs', 'server\n');
    put(root, 'package.json', pkg({ e2e: 'playwright test', 'e2e:serve': OWN_SERVE }));
    assert.deepEqual(restore(root, before, false).reverted.sort(), ['package.json', 'scripts/e2e-serve.mjs']);
    assert.equal(existsSync(join(root, 'scripts', 'e2e-serve.mjs')), false);
  });

  it('puts back any other change to package.json or to scripts', () => {
    for (const [name, after] of [
      ['the test command', pkg({ e2e: 'playwright test --grep nothing', 'e2e:serve': OWN_SERVE })],
      ['a new package', pkg({ e2e: 'playwright test', 'e2e:serve': OWN_SERVE }, { dependencies: { a: '1' } })],
      ['the build before the server', pkg({ e2e: 'playwright test', 'e2e:serve': 'node scripts/e2e-serve.mjs dist 4175' })],
      ['a server that is not ours', pkg({ e2e: 'playwright test', 'e2e:serve': 'expo export --platform web && true' })],
    ]) {
      const root = withServer();
      const before = snapshotTree(root);
      put(root, 'scripts/e2e-setup.mjs', 'a kit script\n');
      put(root, 'package.json', after);
      assert.deepEqual(restore(root, before).reverted.sort(), ['package.json', 'scripts/e2e-setup.mjs'], name);
    }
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

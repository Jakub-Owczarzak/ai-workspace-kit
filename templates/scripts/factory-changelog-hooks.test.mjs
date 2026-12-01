// Tests for R12: the changelog and the git hooks of a run. Round 5 wrote no changelog entry because the project's core.hooksPath named a
// folder (husky's `.husky/_`) that a fresh worktree never generated, so git skipped the pre-commit hook without a word.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { changelogMode, hooksStatus, repairHooks } from './factory-run.mjs';

const roots = [];
const project = (files = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'changelog-hooks-'));
  roots.push(root);
  spawnSync('git', ['init', '-q'], { cwd: root });
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(root, name, '..'), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return root;
};
const git = (root, args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' });
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const CHANGELOG = '# Changelog\n\n## Unreleased\n';
const SCRIPT = '// the kit changelog script\n';

describe('hooksStatus', () => {
  it('finds the default hooks folder of the repository, and whether it has a pre-commit hook', () => {
    const root = project();
    assert.equal(hooksStatus(root).hasHook, false);
    mkdirSync(join(root, '.git', 'hooks'), { recursive: true });
    writeFileSync(join(root, '.git', 'hooks', 'pre-commit'), 'exit 0\n');
    assert.equal(hooksStatus(root).hasHook, true);
    assert.equal(hooksStatus(root).configured, '');
  });

  it('follows core.hooksPath, and says the hook is missing when that folder does not exist (the husky case)', () => {
    const root = project({ '.husky/pre-commit': 'node scripts/changelog.mjs add\n' });
    git(root, ['config', 'core.hooksPath', '.husky/_']);
    const status = hooksStatus(root);
    assert.equal(status.configured, '.husky/_');
    assert.equal(status.hasHook, false, 'the shims of .husky/_ were never generated');
  });
});

describe('changelogMode', () => {
  it('is hook when git can run a pre-commit hook that mentions the changelog', () => {
    const root = project({ '.git/hooks/pre-commit': 'node scripts/changelog.mjs add\n' });
    assert.equal(changelogMode(root), 'hook');
  });

  it('is script when git cannot run the hook but the project has an Unreleased changelog and the changelog script', () => {
    const root = project({ 'CHANGELOG.md': CHANGELOG, 'scripts/changelog.mjs': SCRIPT, '.husky/pre-commit': 'node scripts/changelog.mjs add\n' });
    git(root, ['config', 'core.hooksPath', '.husky/_']);
    assert.equal(changelogMode(root), 'script');
  });

  it('is off without a changelog, without the script, or without an Unreleased section', () => {
    assert.equal(changelogMode(project()), 'off');
    assert.equal(changelogMode(project({ 'CHANGELOG.md': CHANGELOG })), 'off');
    assert.equal(changelogMode(project({ 'scripts/changelog.mjs': SCRIPT })), 'off');
    assert.equal(changelogMode(project({ 'CHANGELOG.md': '# Changelog\n', 'scripts/changelog.mjs': SCRIPT })), 'off');
  });

  it('is off for a hook that does not mention the changelog', () => {
    assert.equal(changelogMode(project({ '.git/hooks/pre-commit': 'npm test\n' })), 'off');
  });
});

describe('repairHooks', () => {
  const husky = (extra = {}) => {
    const root = project({ '.husky/pre-commit': 'node scripts/changelog.mjs add\n', ...extra });
    git(root, ['config', 'core.hooksPath', '.husky/_']);
    return root;
  };

  it('does nothing, and says nothing, when git already has a hook or no hooks folder is configured', () => {
    assert.deepEqual(repairHooks(project()), { repaired: false, note: null });
    const root = project({ '.husky/_/pre-commit': '# changelog\n' });
    git(root, ['config', 'core.hooksPath', '.husky/_']);
    assert.deepEqual(repairHooks(root), { repaired: false, note: null });
  });

  it('runs the prepare script once and reports the hooks as repaired when it creates them', () => {
    const root = husky({ 'package.json': JSON.stringify({ scripts: { prepare: 'husky' } }) });
    const calls = [];
    const run = (program, args, options) => {
      calls.push([program, ...args]);
      mkdirSync(join(options.cwd, '.husky', '_'), { recursive: true });
      writeFileSync(join(options.cwd, '.husky', '_', 'pre-commit'), '# changelog\nexit 0\n');
      return { status: 0 };
    };
    const result = repairHooks(root, { run });
    assert.equal(result.repaired, true);
    assert.match(result.note, /did not exist.*"npm run prepare" created them/);
    assert.deepEqual(calls, [['npm', 'run', 'prepare']]);
    assert.equal(changelogMode(root), 'hook', 'the project hook is back, and it writes the changelog');
  });

  it('says so when the project has no prepare script', () => {
    const result = repairHooks(husky({ 'package.json': JSON.stringify({ scripts: {} }) }), { run: () => assert.fail('no prepare script to run') });
    assert.equal(result.repaired, false);
    assert.match(result.note, /core\.hooksPath is \.husky\/_, which does not exist, and the project has no prepare script/);
  });

  it('says so when the prepare script fails, and when it runs but creates nothing', () => {
    const root = husky({ 'package.json': JSON.stringify({ scripts: { prepare: 'husky' } }) });
    assert.match(repairHooks(root, { run: () => ({ status: 3 }) }).note, /"npm run prepare" failed \(exit 3\)/);
    assert.match(repairHooks(root, { run: () => ({ status: 0 }) }).note, /still not active after "npm run prepare"/);
  });
});

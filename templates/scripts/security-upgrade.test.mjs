// Run: node --test templates/scripts/security-upgrade.test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { canUpgrade, upgradePackage } from './security-upgrade.mjs';

const NOW = Date.parse('2026-12-30T12:00:00Z');
const OK = { status: 0, stdout: '', stderr: '' };

function upgrade(manager, path, target, { lock = '', answer = () => OK } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'wk-upgrade-'));
  const calls = [];
  try {
    writeFileSync(join(root, path), lock);
    const run = (program, args) => {
      calls.push([program, ...args].join(' '));
      return answer(program, args, join(root, path)) ?? OK;
    };
    const result = upgradePackage({ root, lockfile: { path, manager }, version: '4.17.15', fixedIn: '4.17.21', now: NOW, run, ...target });
    return { ...result, calls, lock: readFileSync(join(root, path), 'utf8') };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('npm changes only the lockfile, runs no scripts and skips versions younger than 3 days', () => {
  assert.deepEqual(upgrade('npm', 'package-lock.json', { name: '@scope/lodash' }).calls, [
    'npm update @scope/lodash --package-lock-only --ignore-scripts --no-audit --no-fund --before=2026-12-27T12:00:00Z',
  ]);
});

test('pnpm does the same, and an old pnpm that would ignore the age limit is refused', () => {
  const versioned = (version) => ({ answer: (program, [first]) => (first === '--version' ? { status: 0, stdout: `${version}\n` } : OK) });
  assert.equal(
    upgrade('pnpm', 'pnpm-lock.yaml', { name: 'lodash' }, versioned('10.34.1')).calls[1],
    'pnpm update lodash --depth Infinity --no-save --lockfile-only --ignore-scripts --config.minimumReleaseAge=4320',
  );
  const old = upgrade('pnpm', 'pnpm-lock.yaml', { name: 'lodash' }, versioned('9.15.0'));
  assert.equal(old.ok, false);
  assert.equal(old.calls.length, 1);
  assert.match(old.reason, /10\.16 or later/);
});

test('uv stays below the next breaking version', () => {
  const [first] = upgrade('uv', 'uv.lock', { name: 'werkzeug', version: '2.2.3', fixedIn: '2.3.8' }).calls;
  assert.equal(first, 'uv lock --upgrade-package werkzeug>=2.3.8,<3 --exclude-newer 2026-12-27T12:00:00Z');
  assert.match(upgrade('uv', 'uv.lock', { name: 'a', version: '0.2.0', fixedIn: '0.2.4' }).calls[0], /a>=0\.2\.4,<0\.3 /);
});

test('uv: the age limit does not stay behind in the lockfile', () => {
  const limited = 'version = 1\n\n[options]\nexclude-newer = "2026-12-27T12:00:00Z"\n\n[[package]]\nname = "a"\n';
  const answer = (program, args, path) => {
    if (args.includes('--upgrade-package')) writeFileSync(path, limited);
  };
  const result = upgrade('uv', 'uv.lock', { name: 'a' }, { lock: 'version = 1\n\n[[package]]\nname = "a"\n', answer });
  assert.equal(result.lock, 'version = 1\n\n[[package]]\nname = "a"\n');
  assert.equal(result.calls.at(-1), 'uv lock --check');
});

test("uv: the project's own age limit is kept", () => {
  const lock = '[options]\nexclude-newer = "2026-01-01T00:00:00Z"\n';
  const result = upgrade('uv', 'uv.lock', { name: 'a' }, { lock });
  assert.equal(result.lock, lock);
  assert.doesNotMatch(result.calls[0], /exclude-newer/);
});

test('names and versions that could reach a shell are refused', () => {
  const bad = [{ name: 'a & calc' }, { name: '--global' }, { name: 'a"b' }, { name: '../x' }, { name: 'a', fixedIn: '1.0.0 & calc' }, { name: 'a', version: '^1' }];
  for (const target of bad) {
    const result = upgrade('npm', 'package-lock.json', target);
    assert.equal(result.ok, false, JSON.stringify(target));
    assert.deepEqual(result.calls, []);
  }
});

test('a failed command gives its first line as the reason', () => {
  const answer = () => ({ status: 1, stdout: '', stderr: 'npm error code ETARGET\nmore\n' });
  assert.match(upgrade('npm', 'package-lock.json', { name: 'a' }, { answer }).reason, /package-lock\.json: npm error code ETARGET$/);
});

test('only npm, pnpm and uv are upgraded automatically', () => {
  assert.deepEqual(['npm', 'pnpm', 'uv', 'yarn', 'pip', 'nuget'].filter(canUpgrade), ['npm', 'pnpm', 'uv']);
});

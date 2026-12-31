// Run: node --test templates/scripts/security-fix.test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, test } from 'node:test';

import { fixDependencies, formatResult } from './security-fix.mjs';
import { compareVersions, isBreaking } from './security-scan.mjs';

const NOW = Date.parse('2026-12-30T12:00:00Z');
const roots = [];

afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

/** The fake lockfile is JSON: { packages: { name: version }, source }. `advisories` say below which version a package is vulnerable. */
function project({ packages, advisories, lockfile = 'package-lock.json', manager = 'npm', files = {} }) {
  const root = mkdtempSync(join(tmpdir(), 'wk-fix-'));
  roots.push(root);
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const write = (path, content) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  const readLock = () => JSON.parse(readFileSync(join(root, lockfile), 'utf8'));
  const writeLock = (content) => write(lockfile, `${JSON.stringify(content)}\n`);

  writeLock({ packages, source: 'https://registry.npmjs.org/x.tgz' });
  for (const [path, content] of Object.entries({ '.gitignore': '.claude/factory/\n', ...files })) write(path, content);
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('add', '.');
  git('commit', '-q', '-m', 'Start');

  const calls = { upgrades: [], installs: 0, checks: 0 };
  const scan = async () => {
    const current = Object.entries(readLock().packages);
    const findings = advisories.flatMap(({ name, id = 'GHSA-1', below, malicious = false, severity = 'high' }) =>
      current
        .filter(([found, version]) => found === name && (below === undefined || compareVersions(version, below) < 0))
        .map(([, version]) => ({
          lockfile, package: name, version, id, severity, malicious, fixedIn: below ?? null, breaking: below !== undefined && isBreaking(version, below),
        })),
    );
    return {
      stack: { lockfiles: [{ path: lockfile, manager }] },
      findings,
      packages: current.map(([name, version]) => ({ lockfile, name, version })),
      notChecked: [],
      checked: [lockfile],
    };
  };
  const upgradingTo = (versions, extra = {}) => ({ name }) => {
    calls.upgrades.push(name);
    if (!versions[name]) return { ok: true };
    const lock = readLock();
    writeLock({ ...lock, ...extra, packages: { ...lock.packages, [name]: versions[name] } });
    return { ok: true };
  };
  const checks = (...outcomes) => () => {
    const exits = outcomes[Math.min(calls.checks, outcomes.length - 1)];
    calls.checks += 1;
    return { commands: Object.fromEntries(Object.entries(exits).map(([name, exit]) => [name, { command: name, exit, tail: `${name} said so` }])) };
  };
  const run = (options) =>
    fixDependencies({
      root,
      scan,
      now: NOW,
      log: () => {},
      install: () => {
        calls.installs += 1;
        return { ok: true, note: '' };
      },
      runChecks: checks({ test: 0 }),
      ...options,
    });
  const snapshot = () => ({ lock: readFileSync(join(root, lockfile), 'utf8'), head: git('rev-parse', 'HEAD'), branches: git('branch'), status: git('status', '--porcelain') });
  return { root, git, calls, run, scan, upgradingTo, checks, snapshot, readLock, write };
}

const LODASH = { packages: { lodash: '4.17.15', other: '1.0.0' }, advisories: [{ name: 'lodash', below: '4.17.21' }] };

test('a compatible fix ends as one commit on its own branch', async () => {
  const app = project(LODASH);
  const result = await app.run({ upgrade: app.upgradingTo({ lodash: '4.17.21' }) });
  assert.equal(result.status, 'fixed');
  assert.equal(result.exitCode, 0);
  assert.equal(result.branch, 'security/upgrade-2026-12-30');
  assert.equal(app.git('branch', '--show-current'), result.branch);
  assert.equal(app.git('rev-list', '--count', 'main..HEAD'), '1');
  assert.equal(app.git('diff', '--name-only', 'main..HEAD'), 'package-lock.json');
  assert.match(app.git('log', '-1', '--format=%B'), /lodash 4\.17\.15 -> 4\.17\.21[\s\S]*GHSA-1/);
  assert.equal(app.git('status', '--porcelain'), '');
  assert.equal(app.calls.installs, 1);
});

test('a second fix on the same day gets its own branch name', async () => {
  const app = project(LODASH);
  app.git('branch', 'security/upgrade-2026-12-30');
  const { branch } = await app.run({ upgrade: app.upgradingTo({ lodash: '4.17.21' }) });
  assert.equal(branch, 'security/upgrade-2026-12-30-2');
});

test('a check that passed before and fails after puts everything back', async () => {
  const app = project(LODASH);
  const before = app.snapshot();
  const result = await app.run({ upgrade: app.upgradingTo({ lodash: '4.17.21' }), runChecks: app.checks({ lint: 0, test: 0 }, { lint: 0, test: 1 }) });
  assert.equal(result.status, 'undone');
  assert.equal(result.exitCode, 1);
  assert.match(result.reason, /test/);
  assert.match(result.reason, /test said so/);
  assert.deepEqual(app.snapshot(), before);
  assert.equal(app.calls.installs, 2, 'the old versions are installed again');
});

test('a check that failed before does not count against the upgrade', async () => {
  const app = project(LODASH);
  const result = await app.run({ upgrade: app.upgradingTo({ lodash: '4.17.21' }), runChecks: app.checks({ lint: 1, test: 0 }, { lint: 1, test: 0 }) });
  assert.equal(result.status, 'fixed');
});

test('without a check that passes, nothing can prove the upgrade, so nothing is changed', async () => {
  for (const exits of [{}, { test: 1 }]) {
    const app = project(LODASH);
    const before = app.snapshot();
    const result = await app.run({ upgrade: app.upgradingTo({ lodash: '4.17.21' }), runChecks: app.checks(exits) });
    assert.equal(result.status, 'undone');
    assert.match(result.reason, /no project check passes/i);
    assert.deepEqual(app.calls.upgrades, []);
    assert.deepEqual(app.snapshot(), before);
  }
});

test('a failed install and a refused commit put everything back', async () => {
  const failing = project(LODASH);
  const beforeInstall = failing.snapshot();
  let installs = 0;
  const install = () => ({ ok: (installs += 1) > 1, note: 'npm ci failed (exit 1)' });
  const installed = await failing.run({ upgrade: failing.upgradingTo({ lodash: '4.17.21' }), install });
  assert.equal(installed.status, 'undone');
  assert.match(installed.reason, /npm ci failed/);
  assert.deepEqual(failing.snapshot(), beforeInstall);

  const refused = project(LODASH);
  refused.write('.git/hooks/pre-commit', '#!/bin/sh\necho "hook says no" >&2\nexit 1\n');
  chmodSync(join(refused.root, '.git/hooks/pre-commit'), 0o755);
  const beforeCommit = refused.snapshot();
  const committed = await refused.run({ upgrade: refused.upgradingTo({ lodash: '4.17.21' }) });
  assert.equal(committed.status, 'undone');
  assert.match(committed.reason, /hook says no/);
  assert.deepEqual(refused.snapshot(), beforeCommit);
  assert.equal(refused.git('branch', '--show-current'), 'main');
});

test('when the old versions cannot be installed again, the result says so loudly', async () => {
  const app = project(LODASH);
  const install = () => ({ ok: false, note: 'npm ci failed (exit 1)' });
  const result = await app.run({ upgrade: app.upgradingTo({ lodash: '4.17.21' }), install });
  assert.match(formatResult(result), /could not be installed again.*npm ci failed/);
});

test('major upgrades and findings without a fix are listed, never applied', async () => {
  const app = project({
    packages: { big: '3.2.2', stuck: '1.0.0' },
    advisories: [{ name: 'big', below: '4.1.0' }, { name: 'stuck' }],
  });
  const result = await app.run({ upgrade: app.upgradingTo({ big: '4.1.0' }) });
  assert.equal(result.status, 'nothing-to-fix');
  assert.equal(result.exitCode, 1);
  assert.deepEqual(app.calls.upgrades, []);
  assert.match(formatResult(result), /big@3\.2\.2.*major upgrade to 4\.1\.0/);
  assert.match(formatResult(result), /stuck@1\.0\.0.*no fixed version yet/);
});

test('an upgrade that jumps to a new major version is taken back, and the others stay', async () => {
  const app = project({
    packages: { lodash: '4.17.15', wild: '2.2.3' },
    advisories: [{ name: 'lodash', below: '4.17.21' }, { name: 'wild', below: '2.3.8', id: 'GHSA-2' }],
  });
  const result = await app.run({ upgrade: app.upgradingTo({ lodash: '4.17.21', wild: '3.1.9' }) });
  assert.equal(result.status, 'fixed');
  assert.deepEqual(app.readLock().packages, { lodash: '4.17.21', wild: '2.2.3' });
  assert.match(formatResult(result), /wild@2\.2\.3.*3\.1\.9/);
});

test('Python: an upgrade that pulls another package to a new major version is refused, then tried again after the others', async () => {
  const app = project({
    packages: { flask: '2.2.3', werkzeug: '2.2.3' },
    advisories: [{ name: 'flask', below: '2.2.5' }, { name: 'werkzeug', below: '2.3.8', id: 'GHSA-2' }],
    lockfile: 'uv.lock',
    manager: 'uv',
  });
  const upgrade = ({ name }) => {
    const { packages, source } = app.readLock();
    // Flask 2.3 needs werkzeug 2.3, and uv takes the newest one unless the locked version is good enough.
    const werkzeug = name === 'werkzeug' || packages.werkzeug === '2.3.8' ? '2.3.8' : '3.1.9';
    app.write('uv.lock', JSON.stringify({ packages: { flask: name === 'flask' ? '2.3.3' : packages.flask, werkzeug }, source }));
    return { ok: true };
  };
  const result = await app.run({ upgrade });
  assert.equal(result.status, 'fixed');
  assert.deepEqual(app.readLock().packages, { flask: '2.3.3', werkzeug: '2.3.8' });
  assert.deepEqual(result.left, []);
});

test('after an undone upgrade, the reason says that a fix exists', async () => {
  const app = project(LODASH);
  const result = await app.run({ upgrade: app.upgradingTo({ lodash: '4.17.21' }), runChecks: app.checks({ test: 0 }, { test: 1 }) });
  assert.match(result.left[0].why, /4\.17\.21.*undone/);
});

test('an upgrade that changes nothing is reported as held back', async () => {
  const app = project(LODASH);
  const result = await app.run({ upgrade: app.upgradingTo({}) });
  assert.equal(result.status, 'nothing-to-fix');
  assert.match(formatResult(result), /lodash@4\.17\.15.*younger than 3 days/);
  assert.equal(app.calls.installs, 0);
});

test('a new download source or a new serious finding refuses the upgrade', async () => {
  const moved = project(LODASH);
  const elsewhere = await moved.run({ upgrade: moved.upgradingTo({ lodash: '4.17.21' }, { source: 'https://evil.example/x.tgz' }) });
  assert.equal(elsewhere.status, 'nothing-to-fix');
  assert.match(formatResult(elsewhere), /new download source.*evil\.example/);

  const worse = project({ packages: { a: '1.0.0', b: '1.0.0' }, advisories: [{ name: 'a', below: '1.0.1' }, { name: 'b', id: 'GHSA-new', below: '1.0.0' }] });
  const lowers = () => {
    worse.write('package-lock.json', JSON.stringify({ packages: { a: '1.0.1', b: '0.9.0' } }));
    return { ok: true };
  };
  assert.match(formatResult(await worse.run({ upgrade: lowers })), /GHSA-new/);
  assert.equal(worse.git('status', '--porcelain'), '');
});

test('an upgrade that touches any other file is refused, and the file is put back', async () => {
  const app = project({ ...LODASH, files: { 'package.json': '{"dependencies":{"lodash":"^4.17.0"}}' } });
  const before = app.snapshot();
  const upgrade = (target) => {
    app.write('package.json', '{}');
    return app.upgradingTo({ lodash: '4.17.21' })(target);
  };
  const result = await app.run({ upgrade });
  assert.match(formatResult(result), /package\.json/);
  assert.deepEqual(app.snapshot(), before);
});

test('a malicious package stops everything, even next to a fixable one', async () => {
  const app = project({ packages: { lodash: '4.17.15', bad: '1.0.0' }, advisories: [...LODASH.advisories, { name: 'bad', id: 'MAL-1', malicious: true, severity: 'critical' }] });
  const result = await app.run({ upgrade: app.upgradingTo({ lodash: '4.17.21' }) });
  assert.equal(result.status, 'malicious');
  assert.equal(result.exitCode, 3);
  assert.deepEqual(app.calls.upgrades, []);
  assert.match(formatResult(result), /MALICIOUS[\s\S]*bad@1\.0\.0/);
});

test('uncommitted changes and a folder without git are refused before any scan', async () => {
  const app = project({ ...LODASH, files: { 'app.js': 'start' } });
  app.write('app.js', 'work in progress');
  const scan = () => assert.fail('must not scan');
  assert.deepEqual([(await app.run({ scan })).status, (await app.run({ scan })).exitCode], ['refused', 2]);

  const nested = project({ ...LODASH, files: { 'api/package.json': '{}' } });
  const inside = await fixDependencies({ root: join(nested.root, 'api'), scan, log: () => {} });
  assert.match(inside.reason, /top folder/);

  const plain = mkdtempSync(join(tmpdir(), 'wk-plain-'));
  roots.push(plain);
  assert.equal((await fixDependencies({ root: plain, scan, log: () => {} })).status, 'refused');
});

test('an edited PLAN.md and untracked files are neither in the way nor in the commit', async () => {
  const app = project({ ...LODASH, files: { 'PLAN.md': 'old plan' } });
  app.write('PLAN.md', 'new plan');
  app.write('notes.txt', 'mine');
  const result = await app.run({ upgrade: app.upgradingTo({ lodash: '4.17.21' }) });
  assert.equal(result.status, 'fixed');
  assert.equal(app.git('diff', '--name-only', 'main..HEAD'), 'package-lock.json');
  assert.equal(readFileSync(join(app.root, 'PLAN.md'), 'utf8'), 'new plan');
  assert.match(app.git('status', '--porcelain'), /M PLAN\.md\n\?\? notes\.txt/);

  const staged = project({ ...LODASH, files: { 'PLAN.md': 'old plan' } });
  staged.write('PLAN.md', 'new plan');
  staged.git('add', 'PLAN.md');
  assert.equal((await staged.run({})).status, 'refused', 'a staged plan would end up in the commit');
});

test('a changelog entry written for a refused commit is taken back', async () => {
  const app = project({ ...LODASH, files: { 'CHANGELOG.md': '# Changelog\n' } });
  const before = app.snapshot();
  const beforeCommit = (env) => {
    app.write('CHANGELOG.md', `# Changelog\n- ${env.CHANGELOG_ENTRY}\n`);
    app.git('add', 'CHANGELOG.md');
    app.write('.git/hooks/pre-commit', '#!/bin/sh\nexit 1\n');
    chmodSync(join(app.root, '.git/hooks/pre-commit'), 0o755);
  };
  const result = await app.run({ upgrade: app.upgradingTo({ lodash: '4.17.21' }), beforeCommit });
  assert.equal(result.status, 'undone');
  assert.deepEqual(app.snapshot(), before);
});

test('the result names the checks that proved the upgrade and those that could not', async () => {
  const app = project(LODASH);
  const result = await app.run({ upgrade: app.upgradingTo({ lodash: '4.17.21' }), runChecks: app.checks({ lint: 1, test: 0 }) });
  assert.match(formatResult(result), /passed before and after: test\.[\s\S]*already failed before.*: lint\./);
  assert.equal(result.base, app.git('rev-parse', 'main'));
});

test('a dry run names the plan and changes nothing', async () => {
  const app = project(LODASH);
  const before = app.snapshot();
  const result = await app.run({ dryRun: true, upgrade: () => assert.fail('must not upgrade') });
  assert.equal(result.status, 'planned');
  assert.match(formatResult(result), /Would upgrade[\s\S]*lodash@4\.17\.15.*4\.17\.21/);
  assert.deepEqual(app.snapshot(), before);
  assert.equal(app.calls.checks, 0);
});

test('a package manager without automatic upgrades gets advice', async () => {
  const app = project({ ...LODASH, lockfile: 'yarn.lock', manager: 'yarn' });
  const result = await app.run({ upgrade: () => assert.fail('must not upgrade') });
  assert.equal(result.status, 'nothing-to-fix');
  assert.match(formatResult(result), /lodash@4\.17\.15.*upgrade it to 4\.17\.21 with yarn/);
});

test('a scan that could not run is never a clean result', async () => {
  const app = project({ packages: {}, advisories: [] });
  const scan = async () => ({ stack: { lockfiles: [] }, findings: [], packages: [], checked: [], notChecked: [{ path: 'package-lock.json', reason: 'fetch failed' }] });
  const result = await app.run({ scan });
  assert.equal(result.status, 'not-checked');
  assert.equal(result.exitCode, 2);
  assert.match(formatResult(result), /NOT CHECKED[\s\S]*fetch failed/);
  assert.equal((await app.run({})).status, 'clean');
});

test('the saved baseline of a run survives an undone upgrade', async () => {
  const app = project(LODASH);
  app.write('.claude/factory/baseline.json', 'saved');
  let runs = 0;
  const runChecks = () => {
    app.write('.claude/factory/baseline.json', `run ${(runs += 1)}`);
    return { commands: { test: { exit: runs === 1 ? 0 : 1, tail: '' } } };
  };
  await app.run({ upgrade: app.upgradingTo({ lodash: '4.17.21' }), runChecks });
  assert.equal(readFileSync(join(app.root, '.claude/factory/baseline.json'), 'utf8'), 'saved');

  rmSync(join(app.root, '.claude'), { recursive: true });
  runs = 0;
  await app.run({ upgrade: app.upgradingTo({ lodash: '4.17.21' }), runChecks });
  assert.equal(existsSync(join(app.root, '.claude/factory/baseline.json')), false);
});

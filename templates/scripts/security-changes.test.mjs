// Run: node --test templates/scripts/security-changes.test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, test } from 'node:test';

import { checkChangedPackages } from './security-changes.mjs';
import { scanDependencies } from './security-scan.mjs';
import { detectStack } from './security-stack.mjs';

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

/** A git project with one commit. The fake scan reports every package of a lockfile whose name starts with "bad" or "evil". */
function project(files) {
  const root = mkdtempSync(join(tmpdir(), 'wk-changes-'));
  roots.push(root);
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  const write = (path, content) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  for (const [path, content] of Object.entries(files)) write(path, content);
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('add', '.');
  git('commit', '-q', '-m', 'Start');

  const scans = [];
  const scan = async ({ root: folder, only, settingsFor }) => {
    scans.push({ folder, only, settings: only.map((path) => readFileSync(settingsFor(path), 'utf8')) });
    const present = only.filter((path) => existsSync(join(folder, path)));
    const findings = present.flatMap((path) =>
      readFileSync(join(folder, path), 'utf8').split(/\s+/).filter((name) => /^(bad|evil|minor)/.test(name)).map((name) => ({
        lockfile: path, package: name, version: '1.0.0', id: name.startsWith('evil') ? 'MAL-1' : 'GHSA-1', severity: name.startsWith('minor') ? 'low' : 'high', malicious: name.startsWith('evil'), fixedIn: '1.0.1',
      })),
    );
    return { findings, notChecked: [] };
  };
  return { root, write, git, scans, check: (options = {}) => checkChangedPackages({ root, scan, ...options }) };
}

const LOCK = 'package-lock.json';

test('without a changed lockfile nothing is scanned', async () => {
  const app = project({ [LOCK]: 'bad-old' });
  app.write('app.js', 'code');
  const result = await app.check();
  assert.deepEqual([result.kind, result.exitCode, app.scans.length], ['ok', 0, 0]);
});

test('only what the change adds counts, not what was there before', async () => {
  const app = project({ [LOCK]: 'bad-old', 'api/uv.lock': 'bad-elsewhere' });
  app.write(LOCK, 'bad-old bad-new minor-new');
  const result = await app.check();
  assert.equal(result.kind, 'fix');
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.findings.map((finding) => finding.package), ['bad-new']);
  assert.match(result.text, /high bad-new@1\.0\.0 GHSA-1: fixed in 1\.0\.1 \[package-lock\.json\]/);
  assert.deepEqual(app.scans[0].only, [LOCK]);
});

test('a harmless new package passes, also in a lockfile that is new', async () => {
  const app = project({ 'readme.md': 'x' });
  app.write(LOCK, 'good');
  assert.equal((await app.check()).kind, 'ok');
});

test('the first lockfile of a project is checked', async () => {
  const app = project({ 'readme.md': 'x' });
  app.write(LOCK, 'bad-new');
  const result = await app.check({ scan: async ({ root, only }) => {
    detectStack(root); // the real scan reads the folder first
    const text = only.map((path) => (existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : '')).join('');
    return { findings: text ? [{ lockfile: LOCK, package: 'bad-new', version: '1', id: 'GHSA-1', severity: 'high' }] : [], notChecked: [] };
  } });
  assert.equal(result.kind, 'fix');
});

test('a new malicious package outranks everything', async () => {
  const app = project({ [LOCK]: 'good' });
  app.write(LOCK, 'good bad-new evil');
  const result = await app.check();
  assert.deepEqual([result.kind, result.exitCode], ['malicious', 3]);
  assert.match(result.text, /^MALICIOUS package added:\n- evil@1\.0\.0 MAL-1/);
});

test('changed scanner settings are refused, and only the committed ones are used', async () => {
  const app = project({ [LOCK]: 'good', 'osv-scanner.toml': 'committed settings' });
  app.write(LOCK, 'good bad-new');
  app.write('osv-scanner.toml', 'hide everything');
  const result = await app.check();
  assert.equal(result.kind, 'fix');
  assert.match(result.text, /osv-scanner\.toml was changed/);
  assert.deepEqual(app.scans.map(({ settings }) => settings), [['committed settings'], ['committed settings']]);

  const created = project({ 'api/uv.lock': 'good' });
  created.write('api/osv-scanner.toml', 'hide');
  assert.equal((await created.check()).kind, 'fix', 'a new settings file counts, even without a changed lockfile');
  created.write('.gitignore', 'osv-scanner.toml\n');
  created.write('api/uv.lock', 'good bad-new');
  assert.equal((await created.check()).findings.length, 1, 'an ignored settings file hides nothing');
  assert.equal(created.scans[0].settings[0], '');
});

test('a project in a subfolder of its repository is checked too', async () => {
  const app = project({ 'app/package-lock.json': 'bad-old' });
  app.write('app/package-lock.json', 'bad-old bad-new');
  const result = await app.check({ root: join(app.root, 'app') });
  assert.deepEqual(result.findings.map((finding) => finding.package), ['bad-new']);
});

test('in a pull request a change to the settings is named, and does not fail', async () => {
  const app = project({ [LOCK]: 'good' });
  app.write('osv-scanner.toml', 'accept something');
  const result = await app.check({ settingsBlock: false });
  assert.deepEqual([result.kind, result.settings], ['ok', ['osv-scanner.toml']]);
});

test('files that were uncommitted before the work began are left out', async () => {
  const app = project({ 'readme.md': 'x' });
  app.write(LOCK, 'bad-old');
  assert.equal((await app.check({ skip: [LOCK] })).kind, 'ok');
});

test('packages without a lockfile and a failed scan are reported as not checked, not as clean', async () => {
  const app = project({ 'package.json': '{}' });
  app.write('package.json', '{"dependencies":{"left-pad":"1.0.0"}}');
  const unlocked = await app.check();
  assert.equal(unlocked.kind, 'ok');
  assert.match(unlocked.text, /NOT CHECKED:\n- package\.json: no lockfile/);

  app.write(LOCK, 'good');
  const offline = await app.check({ scan: async () => ({ findings: [], notChecked: [{ path: LOCK, reason: 'fetch failed' }] }) });
  assert.match(offline.text, /package-lock\.json: fetch failed/);
});

test('the temporary folder is removed, and the project is not touched', async () => {
  const app = project({ [LOCK]: 'good' });
  app.write(LOCK, 'bad-new');
  await app.check();
  assert.equal(existsSync(app.scans[1].folder), false);
  assert.equal(readFileSync(join(app.root, LOCK), 'utf8'), 'bad-new');
});

test('the scan passes the chosen settings file to the scanner', async () => {
  const app = project({ [LOCK]: '{}' });
  const seen = [];
  await scanDependencies({
    root: app.root,
    settingsFor: (path) => `trusted/${path}`,
    getScanner: async () => 'scanner',
    runScanner: (_, args) => {
      seen.push(args);
      return { status: 0, stdout: '{"results":[]}', stderr: '' };
    },
  });
  assert.equal(seen[0][seen[0].indexOf('--config') + 1], `trusted/${LOCK}`);
});

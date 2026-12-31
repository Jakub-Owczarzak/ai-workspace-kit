// Run: node --test templates/scripts/security-secrets.test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, test } from 'node:test';

import { checkHistorySecrets, checkNewSecrets } from './security-secrets.mjs';

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

const filesIn = (folder) => readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath ?? entry.path, entry.name));

/** Stands in for Gitleaks: every KEY_... in a scanned file is a secret. */
function fakeScanner(scans) {
  return (_, args, cwd) => {
    const read = (flag) => readFileSync(join(cwd, args[args.indexOf(flag) + 1]), 'utf8');
    scans.push({ cwd, args, settings: read('--config'), ignore: read('--gitleaks-ignore-path'), files: filesIn(cwd).map((path) => relative(cwd, path).replaceAll('\\', '/')).sort() });
    const found = filesIn(cwd).flatMap((path) =>
      readFileSync(path, 'utf8').split('\n').flatMap((line, index) => (line.match(/KEY_\w+/g) ?? []).map((Secret) => ({ File: relative(cwd, path), StartLine: index + 1, RuleID: 'demo-key', Secret, Match: line }))),
    );
    return { status: found.length > 0 ? 9 : 0, stdout: JSON.stringify(found), stderr: '' };
  };
}

function project(files = {}) {
  const root = mkdtempSync(join(tmpdir(), 'wk-secret-test-'));
  roots.push(root);
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe', encoding: 'utf8' });
  const write = (path, content) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  const commit = () => {
    git('add', '-A');
    git('commit', '-q', '-m', 'Work');
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'core.hooksPath', '.no-hooks');
  for (const [path, content] of Object.entries(files)) write(path, content);
  if (Object.keys(files).length > 0) commit();
  const scans = [];
  const check = (options = {}) => checkNewSecrets({ root, getScanner: async () => 'gitleaks', run: fakeScanner(scans), ...options });
  return { root, git, write, commit, scans, check };
}

const places = (result) => result.findings.map(({ file, line }) => `${file}:${line}`);

test('a new secret is found with its place, and is never repeated anywhere in the result', async () => {
  const app = project({ 'src/a.ts': 'old KEY_old\n' });
  app.write('src/a.ts', 'old KEY_old\nnew KEY_new\n');
  app.write('src/untracked.ts', 'KEY_other');
  const result = await app.check();
  assert.deepEqual([result.kind, result.exitCode], ['fix', 1]);
  assert.deepEqual(places(result), ['src/a.ts:2', 'src/untracked.ts:1']);
  assert.match(result.text, /- src\/a\.ts:2 \(demo-key\)/);
  assert.doesNotMatch(JSON.stringify(result), /KEY_/);
});

test("the checksums in the kit's own manifest are no secrets; anything else in it is", async () => {
  const app = project({ 'a.ts': 'x' });
  const manifest = '.claude/workspace-kit/manifest.json';
  const report = (File, Secret) => ({ File, StartLine: 1, RuleID: 'generic-api-key', Secret });
  app.write(manifest, 'x');
  const found = [report(manifest, 'ab'.repeat(32)), report(manifest, 'other'), report('src/manifest.json', 'ab'.repeat(32))];
  const run = (_, args, cwd) => ({ status: 9, stdout: JSON.stringify(cwd.endsWith('now') ? found : []), stderr: '' });
  assert.deepEqual((await app.check({ run })).findings.map(({ file }) => file).sort(), [manifest, 'src/manifest.json']);
});

test('a secret that is already committed blocks nothing, also after its file is renamed', async () => {
  const app = project({ 'a.ts': 'KEY_old' });
  app.git('mv', 'a.ts', 'b.ts');
  app.write('b.ts', 'moved down\nKEY_old');
  assert.equal((await app.check()).kind, 'ok');
  app.git('add', '-A');
  assert.equal((await app.check({ mode: 'staged' })).kind, 'ok');
});

test('--staged looks at what will be committed, not at the file on disk', async () => {
  const app = project({ 'a.ts': 'x' });
  app.write('a.ts', 'KEY_new');
  assert.equal((await app.check({ mode: 'staged' })).kind, 'ok', 'not staged yet');
  app.git('add', '.');
  app.write('a.ts', 'clean on disk');
  assert.deepEqual(places(await app.check({ mode: 'staged' })), ['a.ts:1']);
  assert.match(app.git('status', '--porcelain'), /^MM a\.ts/, 'the index is as it was');
});

test('the first commit of a repository is checked', async () => {
  const app = project();
  app.write('a.ts', 'KEY_new');
  assert.equal((await app.check()).kind, 'fix');
  app.git('add', '.');
  assert.equal((await app.check({ mode: 'staged' })).kind, 'fix');
});

test('a merge is not blocked by a secret the other branch already has', async () => {
  const app = project({ 'a.ts': 'start' });
  app.git('switch', '-q', '-c', 'other');
  app.write('a.ts', 'KEY_theirs');
  app.commit();
  app.git('switch', '-q', 'main');
  app.write('a.ts', 'ours');
  app.commit();
  assert.throws(() => app.git('merge', 'other'));
  app.write('a.ts', 'ours KEY_theirs');
  app.git('add', '.');
  assert.equal((await app.check({ mode: 'staged' })).kind, 'ok');
});

test('uncommitted settings never reach the scanner, and are refused in a factory run', async () => {
  const app = project({ '.gitleaks.toml': 'committed settings', '.gitleaksignore': 'committed ignores', 'a.ts': 'x' });
  app.write('.gitleaks.toml', 'hide everything');
  app.write('.gitleaksignore', 'a.ts:demo-key:1');
  app.write('a.ts', 'KEY_new // gitleaks:allow');
  const result = await app.check();
  assert.deepEqual(places(result), ['a.ts:1']);
  assert.match(result.text, /\.gitleaks\.toml, \.gitleaksignore was changed/);
  for (const scan of app.scans) {
    assert.deepEqual([scan.settings, scan.ignore, scan.files], ['committed settings', 'committed ignores', ['a.ts']]);
    assert.ok(scan.args.includes('--ignore-gitleaks-allow'));
  }

  app.write('a.ts', 'x');
  assert.equal((await app.check()).kind, 'fix', 'the settings alone are refused too');
  app.git('add', '.');
  const staged = await app.check({ mode: 'staged' });
  assert.equal(staged.kind, 'ok', 'the owner can commit them');
  assert.match(staged.text, /counts for the secret scan once it is committed/);
});

test('files that were uncommitted before the work began are left out, also in a subfolder project', async () => {
  const app = project({ 'app/a.ts': 'x' });
  app.write('app/mine.txt', 'KEY_mine');
  app.write('app/a.ts', 'KEY_new');
  assert.deepEqual(places(await app.check({ root: join(app.root, 'app'), skip: ['mine.txt'] })), ['app/a.ts:1']);
});

test('--all lists every secret and blocks nothing', async () => {
  const app = project({ 'a.ts': 'KEY_old', '.gitignore': '.env' });
  app.write('.env', 'KEY_local');
  const result = await app.check({ mode: 'all' });
  assert.deepEqual([result.kind, result.exitCode, places(result)], ['ok', 0, ['a.ts:1']]);
  assert.match(result.text, /1 possible secrets? in the project/);
});

test('no scanner, a failed scan and an incomplete scan are not checked, not clean, and block nothing', async () => {
  const app = project({ 'a.ts': 'x' });
  app.write('a.ts', 'y');
  const failures = [
    [{ getScanner: async () => { throw new Error('gitleaks could not be downloaded'); } }, /could not be downloaded/],
    [{ run: () => ({ status: 1, stdout: '', stderr: 'FTL bad config' }) }, /Gitleaks failed: FTL bad config/],
    [{ run: () => ({ status: 0, stdout: '[]', stderr: 'ERR cannot open file' }) }, /could not read everything/],
  ];
  for (const [options, reason] of failures) {
    const result = await app.check(options);
    assert.equal(result.exitCode, 0);
    assert.match(result.text, /^NOT CHECKED for secrets:/);
    assert.match(result.text, reason);
  }
});

test('the copies are removed, and a clean change says so', async () => {
  const app = project({ 'a.ts': 'x' });
  assert.equal((await app.check()).text, 'No new secret in the change.');
  assert.equal(app.scans.length, 0);
  app.write('a.ts', 'KEY_new');
  await app.check();
  for (const { cwd } of app.scans) assert.equal(existsSync(dirname(cwd)), false);
});

const inHistory = (File, Commit, Secret, StartLine = 1) => ({ File, Commit, StartLine, RuleID: 'demo-key', Secret });

test('the history search finds a secret that is gone from the files, on any branch, and never repeats it', async () => {
  const app = project({ 'a.ts': 'KEY_old' });
  app.git('switch', '-q', '-c', 'other');
  app.git('switch', '-q', 'main');
  app.write('a.ts', 'clean');
  app.commit();
  app.write('.gitleaksignore', 'uncommitted');
  let seen;
  const run = (_, args, cwd) => {
    const git = (...rest) => execFileSync('git', rest, { cwd: join(cwd, args[1]), encoding: 'utf8' });
    seen = { args, commits: git('rev-list', '--all', '--count').trim(), branches: git('branch', '--format=%(refname:short)').trim().split('\n'), ignore: readFileSync(join(cwd, args[args.indexOf('--gitleaks-ignore-path') + 1]), 'utf8') };
    return { status: 9, stdout: JSON.stringify([inHistory('a.ts', 'b'.repeat(40), 'KEY_old'), inHistory('a.ts', 'a'.repeat(40), 'KEY_old'), inHistory('b.ts', 'c'.repeat(40), 'KEY_two')]), stderr: '' };
  };
  const result = await checkHistorySecrets({ root: app.root, getScanner: async () => 'gitleaks', run });
  assert.deepEqual([seen.args[0], seen.commits, seen.branches, seen.ignore], ['git', '2', ['main', 'other'], '']);
  assert.ok(seen.args.includes('--ignore-gitleaks-allow'));
  assert.deepEqual(result.findings, [
    { file: 'a.ts', line: 1, rule: 'demo-key', commit: 'aaaaaaaaaa' },
    { file: 'b.ts', line: 1, rule: 'demo-key', commit: 'cccccccccc' },
  ]);
  assert.equal(result.exitCode, 0);
  assert.match(result.text, /2 possible secrets in the git history:\n- a\.ts:1 in aaaaaaaaaa \(demo-key\)/);
  assert.match(result.text, /Revoke/);
  assert.doesNotMatch(JSON.stringify(result), /KEY_/);
});

test('a history that is cut off, missing or cannot be read is not called clean', async () => {
  const app = project({ 'a.ts': 'x' });
  const failing = await checkHistorySecrets({ root: app.root, getScanner: async () => { throw new Error('no network'); } });
  assert.deepEqual(failing.notChecked, [{ path: 'the git history', reason: 'no network' }]);
  assert.doesNotMatch(failing.text, /No secret/);

  const short = mkdtempSync(join(tmpdir(), 'wk-secret-short-'));
  roots.push(short);
  app.write('a.ts', 'y');
  app.commit();
  execFileSync('git', ['clone', '-q', '--depth', '1', `file://${app.root.replaceAll('\\', '/')}`, short], { stdio: 'pipe' });
  const cut = await checkHistorySecrets({ root: short, getScanner: async () => 'gitleaks', run: () => ({ status: 0, stdout: '[]', stderr: '' }) });
  assert.match(cut.notChecked[0].reason, /git fetch --unshallow/);

  const empty = project();
  const none = await checkHistorySecrets({ root: empty.root, getScanner: async () => 'gitleaks' });
  assert.match(none.notChecked[0].reason, /no commit/);
});

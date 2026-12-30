// Run: node --test templates/scripts/security-code.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkNewCode } from './security-code.mjs';

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

const filesIn = (folder) => readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => relative(folder, join(entry.parentPath ?? entry.path, entry.name)));
const linesWith = (folder, word) => filesIn(folder).flatMap((path) => readFileSync(join(folder, path), 'utf8').split('\n').flatMap((text, index) => (text.includes(word) ? [{ path, line: index + 1 }] : [])));

/** Stands in for both scanners: every line with DANGER is a finding. */
function fakeScanners(scans, { left = [], errors = [] } = {}) {
  return (program, args, cwd) => {
    scans.push({ program, args, cwd, files: filesIn(cwd).map((path) => path.replaceAll('\\', '/')).sort() });
    const found = linesWith(cwd, 'DANGER');
    if (args.some((arg) => arg.startsWith('zizmor=='))) {
      const readable = filesIn(cwd).filter((path) => !left.includes(path.replaceAll('\\', '/')));
      const at = ({ path, line }) => ({ symbolic: { kind: 'Primary', key: { Local: { verbatim_path: `./${path}` } }, annotation: 'here' }, concrete: { location: { start_point: { row: line - 1 }, end_point: { row: line - 1 } } } });
      return { status: 0, stdout: JSON.stringify(found.map((place) => ({ ident: 'unpinned-uses', desc: 'unpinned action', locations: [at(place)] }))), stderr: readable.map((path) => ` INFO audit: zizmor: completed ./${path}`).join('\n') };
    }
    if (program === 'uvx') {
      const results = found.map(({ path, line }) => ({ filename: `.\\${path}`, line_number: line, line_range: [line], test_id: 'B602', test_name: 'shell', issue_text: 'Uses a shell.' }));
      return { status: results.length > 0 ? 1 : 0, stdout: JSON.stringify({ results, errors }) };
    }
    const results = found.map(({ path, line }) => ({ path, start: { line }, end: { line }, check_id: 'rules.demo-rule', extra: { message: 'Do it safely.' } }));
    return { status: 0, stdout: JSON.stringify({ results, errors, paths: { scanned: filesIn(cwd).filter((path) => !left.includes(path)) } }) };
  };
}

function project(files = {}, behaviour) {
  const root = mkdtempSync(join(tmpdir(), 'wk-code-test-'));
  roots.push(root);
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe', encoding: 'utf8' });
  const write = (path, content) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  for (const [path, content] of Object.entries({ 'readme.md': 'x', ...files })) write(path, content);
  git('add', '-A');
  git('commit', '-q', '-m', 'Start');
  const scans = [];
  const check = (options = {}) => checkNewCode({ root, getScanner: async () => 'opengrep', run: fakeScanners(scans, behaviour), ...options });
  return { root, git, write, scans, check };
}

const places = (findings) => findings.map(({ file, line }) => `${file}:${line}`);

test('new dangerous code is found in both languages, with the reason and without the code', async () => {
  const app = project({ 'src/a.ts': 'DANGER old\n' });
  app.write('src/a.ts', 'moved down\n  DANGER old\nDANGER new hunter2\n');
  app.write('tools/run.py', 'DANGER\n');
  const result = await app.check();
  assert.deepEqual([result.kind, result.exitCode], ['fix', 1]);
  assert.deepEqual(places(result.findings), ['src/a.ts:3', 'tools/run.py:1']);
  assert.match(result.text, /- src\/a\.ts:3 \(demo-rule\) Do it safely\./);
  assert.match(result.text, /- tools\/run\.py:1 \(B602 shell\) Uses a shell\./);
  assert.doesNotMatch(JSON.stringify(result), /hunter2/);
});

test('moved code is not new, a second copy of it is', async () => {
  const app = project({ 'a.ts': 'DANGER x' });
  app.git('mv', 'a.ts', 'b.ts');
  assert.equal((await app.check()).kind, 'ok');
  app.write('c.ts', 'DANGER x');
  assert.equal((await app.check()).findings.length, 1);
});

test('a rule is asked about once for a file; after that the finding is open and does not fail the check', async () => {
  const app = project({ 'a.ts': 'x' });
  app.write('a.ts', 'DANGER one');
  const first = await app.check();
  assert.deepEqual(first.asked, ['a.ts|demo-rule']);
  app.write('a.ts', 'DANGER two');
  const second = await app.check({ asked: first.asked });
  assert.deepEqual([second.kind, second.exitCode, second.findings.length, places(second.open)], ['ok', 0, 0, ['a.ts:1']]);
  assert.match(second.text, /^STILL THERE after a fix was asked for/);
  app.write('b.ts', 'DANGER three');
  const third = await app.check({ asked: second.asked });
  assert.deepEqual([third.kind, places(third.findings), places(third.open)], ['fix', ['b.ts:1'], ['a.ts:1']]);
});

test('test files, other files and files from before the work are left out; settings never reach a scanner', async () => {
  const app = project();
  for (const path of ['src/a.test.ts', 'tests/b.py', 'pkg/test_c.py', 'notes.md', 'mine.ts', '.semgrepignore', '.bandit', 'pyproject.toml']) app.write(path, 'DANGER');
  app.write('src/a.ts', 'fine');
  app.write('src/b.py', 'fine');
  const result = await app.check({ skip: ['mine.ts'] });
  assert.equal(result.kind, 'ok');
  assert.deepEqual(app.scans.map((scan) => scan.files), [['.semgrepignore', 'src/a.ts'], ['src/b.py']], 'the ignore file is an empty one of our own');
  assert.ok(app.scans[0].args.includes('--disable-nosem'));
  assert.ok(app.scans[1].args.includes('--ignore-nosec'));
  for (const { cwd } of app.scans) assert.equal(existsSync(cwd), false, 'the copies are removed');
});

test('what is not scanned is named, and blocks nothing', async () => {
  const csharp = project();
  csharp.write('Api/Orders.cs', 'DANGER');
  const other = await csharp.check();
  assert.equal(other.exitCode, 0);
  assert.match(other.text, /NOT CHECKED for dangerous code:\n- C# files: the kit has no code scanner/);
  assert.equal(csharp.scans.length, 0, 'nothing is downloaded for it');

  const partly = project({}, { left: ['big.ts'], errors: [{ path: 'broken.ts', message: 'Syntax error\nmore' }] });
  for (const path of ['big.ts', 'broken.ts', 'ok.ts']) partly.write(path, 'x');
  assert.match((await partly.check()).text, /- big\.ts: Opengrep left it out[^\n]*\n- broken\.ts: Syntax error$/);
});

test('new problems in workflows and actions are found and marked; a workflow that cannot be read is named', async () => {
  const app = project({ '.github/workflows/old.yml': 'DANGER old' }, { left: ['.github/workflows/broken.yml'] });
  app.write('.github/workflows/old.yml', 'DANGER old\nDANGER new');
  app.write('.github/workflows/broken.yml', 'x');
  app.write('.github/actions/x/action.yml', 'x');
  app.write('config.yml', 'DANGER');
  const result = await app.check();
  assert.deepEqual(result.findings, [{ file: '.github/workflows/old.yml', line: 2, rule: 'unpinned-uses', message: 'unpinned action: here', workflow: true }]);
  assert.deepEqual(result.notChecked, [{ path: '.github/workflows/broken.yml', reason: 'zizmor could not read it as a workflow or action', workflow: true }]);
  assert.ok(!app.scans[0].files.includes('config.yml'));
});

test('one scanner that fails does not hide what the other finds', async () => {
  const app = project();
  app.write('a.ts', 'DANGER');
  app.write('b.py', 'DANGER');
  const noUv = (program, ...rest) => (program === 'uvx' ? { error: Object.assign(new Error('spawn'), { code: 'ENOENT' }) } : fakeScanners([])(program, ...rest));
  const result = await app.check({ run: noUv });
  assert.deepEqual(places(result.findings), ['a.ts:1']);
  assert.match(result.text, /- 1 Python file: uv is not installed/);

  const offline = await app.check({ getScanner: async () => { throw new Error('opengrep could not be downloaded'); } });
  assert.deepEqual(places(offline.findings), ['b.py:1']);
  assert.match(offline.text, /- 1 JavaScript or TypeScript file: opengrep could not be downloaded/);
});

test('--all lists everything and blocks nothing, also from a subfolder', async () => {
  const app = project({ 'app/a.ts': 'DANGER' });
  const result = await app.check({ root: join(app.root, 'app'), mode: 'all' });
  assert.deepEqual([result.exitCode, places(result.findings)], [0, ['app/a.ts:1']]);
});

test('--ask-once forgets what it asked after a commit', () => {
  const app = project();
  const script = fileURLToPath(new URL('./security-code.mjs', import.meta.url));
  const file = join(app.root, '.claude', 'factory', 'code-asked.json');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ commit: 'an earlier one', asked: ['a.ts|demo-rule'] }));
  const result = spawnSync(process.execPath, [script, '--ask-once'], { cwd: app.root, encoding: 'utf8' });
  assert.equal(result.stdout.trim(), 'No new dangerous code in the change.');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { commit: app.git('rev-parse', 'HEAD').trim(), asked: [] });
});

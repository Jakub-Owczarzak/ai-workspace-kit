// Run: node --test templates/scripts/security-ci.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { annotations, consoleText, runSecurityChecks, summaryMarkdown } from './security-ci.mjs';

const NOTHING = { findings: [], malicious: [], settings: [], notChecked: [] };
const HIGH = { lockfile: 'package-lock.json', package: 'bad', version: '1.0.0', id: 'GHSA-1', severity: 'high', malicious: false, fixedIn: '1.0.1' };
const UNSAFE = { file: 'src/a.ts', line: 3, rule: 'sql-from-text', message: 'Builds SQL from text.' };
const UNPINNED = { file: '.github/workflows/x.yml', line: 7, rule: 'unpinned-uses', message: 'unpinned action reference', workflow: true };

const scans = (results = {}) => ({
  allPackages: async () => results.allPackages ?? NOTHING,
  newPackages: async () => results.newPackages ?? NOTHING,
  secrets: async () => results.secrets ?? NOTHING,
  code: async () => results.code ?? NOTHING,
});
const check = (results, options = {}) => runSecurityChecks({ root: '.', scans: scans(results), ...options });
const statuses = ({ sections }) => Object.fromEntries(sections.map(({ title, status }) => [title, status]));

test('a pull request fails for new packages, secrets and workflow problems, not for dangerous code', async () => {
  const cases = [
    [{ newPackages: { ...NOTHING, findings: [HIGH] } }, 'Packages'],
    [{ newPackages: { ...NOTHING, malicious: [{ ...HIGH, malicious: true }] } }, 'Packages'],
    [{ secrets: { ...NOTHING, findings: [{ file: 'a.js', line: 1, rule: 'github-pat' }] } }, 'Secrets'],
    [{ code: { ...NOTHING, findings: [UNPINNED] } }, 'Workflows'],
  ];
  for (const [results, title] of cases) {
    const result = await check(results);
    assert.equal(result.failed, true, title);
    assert.deepEqual(result.sections.filter(({ status }) => status !== 'ok').map((section) => section.title), [title]);
  }
  const code = await check({ code: { ...NOTHING, findings: [UNSAFE] } });
  assert.deepEqual([code.failed, statuses(code).Code, statuses(code).Workflows], [false, 'warning', 'ok']);
});

test('the weekly run fails only for a serious package vulnerability', async () => {
  const low = { ...HIGH, severity: 'low' };
  const found = await check({ allPackages: { ...NOTHING, findings: [HIGH, low] } }, { all: true });
  assert.deepEqual([found.failed, found.sections[0].findings.length], [true, 1]);
  const rest = { allPackages: { ...NOTHING, findings: [low] }, secrets: { ...NOTHING, findings: [{ file: 'a', line: 1, rule: 'x' }] }, code: { ...NOTHING, findings: [UNSAFE, UNPINNED] } };
  assert.equal((await check(rest, { all: true })).failed, false);
});

test('what is off, broken, unchecked or changed in the settings is named and does not fail', async () => {
  const broken = { ...scans({ newPackages: { ...NOTHING, settings: ['osv-scanner.toml'] } }), secrets: async () => { throw new Error('no network'); }, code: undefined };
  const result = await runSecurityChecks({ root: '.', scans: broken });
  assert.equal(result.failed, false);
  assert.deepEqual(statuses(result), { Packages: 'ok', Secrets: 'not checked', Workflows: 'not installed', Code: 'not installed' });
  const text = consoleText(result);
  assert.match(text, /osv-scanner\.toml is changed\. It hides findings, and counts once it is merged/);
  assert.match(text, /Secrets: ❔ NOT CHECKED\nNOT CHECKED:\n- everything: no network/);
  assert.match(text, /The kit option check\.code-scan is off/);
});

test('the code scan runs once for its two sections', async () => {
  let runs = 0;
  await runSecurityChecks({ root: '.', scans: { ...scans(), code: async () => { runs += 1; return NOTHING; } } });
  assert.equal(runs, 1);
});

test('a file name of the pull request cannot give the runner an order or leave its code block', async () => {
  const file = 'a\n::error::x\n##[add-mask]y\n~~~~~~\n# title,b';
  const result = await check({ code: { ...NOTHING, findings: [{ ...UNSAFE, file }] } });
  assert.doesNotMatch(consoleText(result), /^\s*::|##\[/m);
  assert.equal(summaryMarkdown(result).match(/^~{6}/gm).length, 2, 'only our own fence');
  const [annotation, ...others] = annotations(result);
  assert.equal(others.length, 0);
  assert.equal(annotation, '::warning file=a%0A%3A%3Aerror%3A%3Ax%0A##[add-mask]y%0A~~~~~~%0A# title%2Cb,line=3,title=Code::Builds SQL from text. (sql-from-text)');
});

test('the workflow has read-only rights, exact action versions and no text of an event in a script', () => {
  const workflow = readFileSync(new URL('../workflows/security.yaml', import.meta.url), 'utf8');
  assert.match(workflow, /^permissions:\n {2}contents: read$/m);
  assert.doesNotMatch(workflow, /pull_request_target|: write/);
  for (const [, version] of workflow.matchAll(/uses: \S+@(\S+)/g)) assert.match(version, /^[0-9a-f]{40}$/);
  for (const [, script] of workflow.matchAll(/run: \|\n((?: {10}.*\n)+)/g)) assert.doesNotMatch(script, /\$\{\{/);
});

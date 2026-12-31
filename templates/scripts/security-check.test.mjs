// Run: node --test templates/scripts/security-check.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { checkProject, reportText } from './security-check.mjs';

const NOTHING = { findings: [], malicious: [], settings: [], notChecked: [] };
const HIGH = { lockfile: 'package-lock.json', package: 'bad', version: '1.0.0', id: 'GHSA-1', severity: 'high', malicious: false, fixedIn: '1.0.1' };
const LOW = { ...HIGH, id: 'GHSA-2', severity: 'low' };
const UNSAFE = { file: 'src/a.ts', line: 3, rule: 'sql-from-text', message: 'Builds SQL from text.' };
const SECRET = { file: 'config.js', line: 1, rule: 'github-pat' };

const scans = (results = {}) => ({
  allPackages: async () => results.packages ?? NOTHING,
  secrets: async ({ mode }) => (assert.equal(mode, 'all'), results.secrets ?? NOTHING),
  code: async () => results.code ?? NOTHING,
  history: async () => results.history ?? NOTHING,
});
const check = (results, options = {}) => checkProject({ root: '.', scans: scans(results), canFixPackages: true, ...options });

test('one report covers every check, and anything found gives exit code 1', async () => {
  for (const results of [{ packages: { ...NOTHING, findings: [HIGH] } }, { secrets: { ...NOTHING, findings: [SECRET] } }, { code: { ...NOTHING, findings: [UNSAFE] } }]) {
    const result = await check(results);
    assert.deepEqual([result.status, result.exitCode], ['found', 1]);
  }
  const clean = await check();
  assert.deepEqual([clean.status, clean.exitCode], ['clean', 0]);
  assert.deepEqual(clean.sections.map(({ title }) => title), ['Packages', 'Secrets', 'Workflows', 'Code', 'Git history']);
});

test('the most urgent section comes first', async () => {
  const result = await check({ code: { ...NOTHING, findings: [UNSAFE] }, secrets: { ...NOTHING, findings: [SECRET] }, packages: { ...NOTHING, findings: [HIGH] } });
  const text = reportText(result);
  assert.ok(text.indexOf('Secrets:') < text.indexOf('Packages:') && text.indexOf('Packages:') < text.indexOf('Code:'), text);
  assert.match(text, /Secrets: ❌ found[\s\S]*Packages: ❌ found[\s\S]*Code: ⚠️ to look at/);
  const malicious = reportText(await check({ secrets: { ...NOTHING, findings: [SECRET] }, packages: { ...NOTHING, findings: [{ ...HIGH, malicious: true }] } }));
  assert.ok(malicious.indexOf('Packages:') < malicious.indexOf('Secrets:'), malicious);
  assert.match(malicious, /Do not install, build or run/);
});

test('what was not checked is never called clean', async () => {
  const broken = await check({ code: { ...NOTHING, notChecked: [{ path: 'Main.cs', reason: 'C# is not covered' }] } });
  assert.deepEqual([broken.status, broken.exitCode], ['not-checked', 2]);
  assert.match(reportText(broken), /Main\.cs: C# is not covered/);
  assert.doesNotMatch(reportText(broken), /Nothing was found\./);
  const off = await checkProject({ root: '.', scans: { ...scans(), code: undefined }, canFixPackages: false });
  assert.equal(off.status, 'not-checked');
  assert.match(reportText(off), /The kit option check\.code-scan is off/);
});

test('the git history is searched only when asked, and the report says so', async () => {
  const history = { ...NOTHING, findings: [{ ...SECRET, commit: 'abcdef1234' }] };
  const without = await check({ history });
  assert.equal(without.status, 'clean');
  assert.match(reportText(without), /Git history: not searched.*--history/s);
  const asked = await check({ history }, { history: true });
  assert.equal(asked.exitCode, 1);
  assert.match(reportText(asked), /config\.js:1: .*github-pat.*abcdef1234/);
});

test('it counts the less serious packages and names the command that upgrades', async () => {
  const packages = { ...NOTHING, findings: [HIGH, LOW] };
  const text = reportText(await check({ packages }));
  assert.match(text, /1 more of low or medium severity: node scripts\/security-scan\.mjs/);
  assert.match(text, /node scripts\/security-fix\.mjs --dry-run/);
  assert.doesNotMatch(reportText(await check({ packages }, { canFixPackages: false })), /security-fix/);
  const onlyLow = await check({ packages: { ...NOTHING, findings: [LOW] } });
  assert.deepEqual([onlyLow.status, /1 more of low or medium/.test(reportText(onlyLow))], ['clean', true]);
});

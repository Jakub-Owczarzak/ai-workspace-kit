// Run: node --test templates/scripts/security-scan.test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { compareVersions, formatReport, isBreaking, parseArguments, scanDependencies } from './security-scan.mjs';

function vulnerability(id, name, events, extra = {}) {
  return { id, affected: [{ package: { name, ecosystem: 'npm' }, ranges: [{ type: 'SEMVER', events }] }], ...extra };
}

function report(name, version, vulnerabilities, severities, extra = {}) {
  const groups = vulnerabilities.map(({ id, aliases = [] }, index) => ({
    ids: [id],
    aliases: [...aliases, id],
    max_severity: severities[index],
  }));
  const entry = { package: { name, version, ecosystem: 'npm' }, vulnerabilities, groups, ...extra };
  return JSON.stringify({ results: [{ source: { path: 'x', type: 'lockfile' }, packages: [entry] }] });
}

const LODASH = report(
  'lodash',
  '4.17.15',
  [
    vulnerability('GHSA-high', 'lodash', [{ introduced: '0' }, { fixed: '4.17.21' }], { aliases: ['CVE-2021-1'] }),
    vulnerability('GHSA-medium', 'lodash', [{ introduced: '4.0.0' }, { fixed: '4.17.19' }]),
  ],
  ['7.2', '5.3'],
);

/** Runs a scan of a project with these files; `answers` maps a lockfile to what the scanner returns for it. */
async function scan(files, answers = {}, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'wk-scan-'));
  const calls = [];
  try {
    for (const [path, content] of Object.entries(files)) writeFileSync(join(root, path), content);
    const result = await scanDependencies({
      root,
      getScanner: async () => 'scanner',
      runScanner: (binary, args) => {
        calls.push(args);
        return { status: 0, stdout: '{"results":[]}', stderr: '', ...answers[args.at(-1)] };
      },
      ...options,
    });
    return { ...result, calls };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const LOCK = { 'package-lock.json': '{}' };
const NPM_LOCK = 'package-lock.json:package-lock.json';

test('a high finding fails the scan and names the version that fixes it', async () => {
  const { exitCode, findings } = await scan(LOCK, { [NPM_LOCK]: { status: 1, stdout: LODASH } });
  assert.equal(exitCode, 1);
  assert.deepEqual(findings[0], {
    lockfile: 'package-lock.json',
    ecosystem: 'npm',
    package: 'lodash',
    version: '4.17.15',
    dev: false,
    id: 'GHSA-high',
    aliases: ['CVE-2021-1'],
    severity: 'high',
    malicious: false,
    fixedIn: '4.17.21',
    breaking: false,
  });
  assert.deepEqual(findings.map((finding) => finding.severity), ['high', 'moderate']);
});

test('moderate findings are listed but do not fail the scan', async () => {
  const stdout = report('a', '1.0.0', [vulnerability('GHSA-a', 'a', [{ introduced: '0' }])], ['5.0']);
  const { exitCode, findings } = await scan(LOCK, { [NPM_LOCK]: { status: 1, stdout } });
  assert.equal(exitCode, 0);
  assert.equal(findings[0].fixedIn, null);
});

test('a malicious package has no score and is still critical', async () => {
  const stdout = report('bad', '0.1.1', [vulnerability('MAL-2025-1', 'bad', [{ introduced: '0' }])], ['']);
  const result = await scan(LOCK, { [NPM_LOCK]: { status: 1, stdout } });
  assert.equal(result.exitCode, 1);
  assert.equal(result.findings[0].severity, 'critical');
  assert.equal(result.findings[0].malicious, true);
  assert.match(formatReport(result), /MALICIOUS.*remove it/);
});

test('without a score, the advisory rating is used; without both it is unknown', async () => {
  const rated = vulnerability('GHSA-r', 'a', [{ introduced: '0' }], { database_specific: { severity: 'HIGH' } });
  const unrated = vulnerability('GHSA-u', 'a', [{ introduced: '0' }]);
  const { findings } = await scan(LOCK, { [NPM_LOCK]: { status: 1, stdout: report('a', '1.0.0', [rated, unrated], ['', '']) } });
  assert.deepEqual(findings.map((finding) => finding.severity), ['high', 'unknown']);
});

test('the fix comes from the range the installed version is in', async () => {
  const twoRanges = {
    id: 'GHSA-two',
    affected: [
      { package: { name: 'a', ecosystem: 'npm' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '0.2.1' }] }] },
      { package: { name: 'a', ecosystem: 'npm' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '1.0.0' }, { fixed: '1.2.3' }] }] },
      { package: { name: 'other', ecosystem: 'npm' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '9.0.0' }] }] },
    ],
  };
  const { findings } = await scan(LOCK, { [NPM_LOCK]: { status: 1, stdout: report('a', '1.2.0', [twoRanges], ['9.8']) } });
  assert.equal(findings[0].fixedIn, '1.2.3');
});

test('development packages are marked', async () => {
  const stdout = report('a', '1.0.0', [vulnerability('G', 'a', [{ introduced: '0' }])], ['8.0'], { dependency_groups: ['dev'] });
  assert.equal((await scan(LOCK, { [NPM_LOCK]: { status: 1, stdout } })).findings[0].dev, true);
});

test('a clean project says what was checked', async () => {
  const result = await scan(LOCK);
  assert.equal(result.exitCode, 0);
  assert.match(formatReport(result), /No known vulnerabilities.*\n.*package-lock\.json/s);
});

test('no scanner means not checked, with the reason', async () => {
  const getScanner = async () => {
    throw new Error('osv-scanner 2.8.1 could not be downloaded: fetch failed');
  };
  const result = await scan(LOCK, {}, { getScanner });
  assert.equal(result.exitCode, 2);
  assert.match(formatReport(result), /NOT CHECKED[\s\S]*package-lock\.json: osv-scanner 2\.8\.1 could not be downloaded/);
  assert.doesNotMatch(formatReport(result), /No known vulnerabilities/);
});

test('one unreadable lockfile does not hide the findings of another', async () => {
  const result = await scan({ ...LOCK, 'uv.lock': '' }, {
    [NPM_LOCK]: { status: 1, stdout: LODASH },
    'uv.lock:uv.lock': { status: 127, stdout: '', stderr: 'Starting\nextraction failed on specified lockfile\n' },
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.findings.length, 2);
  assert.deepEqual(result.notChecked, [{ path: 'uv.lock', reason: 'extraction failed on specified lockfile' }]);
});

test('a scanner that crashes or prints something else is not a clean result', async () => {
  const crashed = await scan(LOCK, { [NPM_LOCK]: { status: null, stdout: '', error: new Error('spawn EPERM') } });
  assert.deepEqual(crashed.notChecked, [{ path: 'package-lock.json', reason: 'spawn EPERM' }]);
  const garbled = await scan(LOCK, { [NPM_LOCK]: { status: 0, stdout: 'hello' } });
  assert.equal(garbled.exitCode, 2);
});

test('an empty lockfile is clean, not an error', async () => {
  assert.equal((await scan(LOCK, { [NPM_LOCK]: { status: 128, stdout: '' } })).exitCode, 0);
});

test('packages without an exact version in a requirements file are not checked', async () => {
  const result = await scan({ 'requirements.txt': 'flask\n' }, {
    'requirements.txt:requirements.txt': { stderr: 'Filtered 1 local/unscannable package/s from the scan.\n' },
  });
  assert.equal(result.exitCode, 2);
  assert.match(result.notChecked[0].reason, /1 package has no exact version/);
});

test('local packages of a monorepo are not a gap', async () => {
  const stderr = 'Filtered 3 local/unscannable package/s from the scan.\n';
  assert.equal((await scan(LOCK, { [NPM_LOCK]: { stderr } })).exitCode, 0);
});

test('declared packages without a lockfile are not checked', async () => {
  const result = await scan({ 'package.json': '{"dependencies":{"a":"^1.0.0"}}' });
  assert.equal(result.exitCode, 2);
  assert.deepEqual(result.notChecked, [{ path: 'package.json', reason: 'no lockfile, so the installed versions are unknown' }]);
});

test('a project that declares no packages is fine; one that is not recognised is not checked', async () => {
  const none = await scan({ 'package.json': '{"name":"x"}' });
  assert.equal(none.exitCode, 0);
  assert.match(formatReport(none), /declares no packages/);
  assert.equal((await scan({ 'main.zig': '' })).exitCode, 2);
});

test('offline mode sends no package names', async () => {
  const { calls } = await scan(LOCK, {}, { offline: true });
  for (const flag of ['--offline-vulnerabilities', '--download-offline-databases', '--no-resolve']) assert.ok(calls[0].includes(flag));
  assert.ok(!(await scan(LOCK)).calls[0].includes('--offline-vulnerabilities'));
});

test('versions compare by number, and a pre-release comes before its release', () => {
  assert.ok(compareVersions('1.10.0', '1.9.0') > 0);
  assert.ok(compareVersions('2.0.0-rc.1', '2.0.0') < 0);
  assert.ok(compareVersions('2.0.0-rc.10', '2.0.0-rc.9') > 0);
  assert.ok(compareVersions('1.0rc1', '1.0') < 0);
  assert.equal(compareVersions('1.0', '1.0.0'), 0);
  assert.equal(compareVersions('1.0.0+build', '1.0.0'), 0);
});

test('a new major version, or a new minor below 1.0, may break the project', () => {
  assert.equal(isBreaking('1.2.0', '2.0.0'), true);
  assert.equal(isBreaking('1.2.0', '1.3.0'), false);
  assert.equal(isBreaking('0.2.0', '0.3.0'), true);
  assert.equal(isBreaking('0.2.0', '0.2.4'), false);
});

test('arguments: known ones are read, a wrong one is refused', () => {
  assert.deepEqual(parseArguments(['--root', 'x', '--json', '--offline']), { root: 'x', json: true, offline: true });
  assert.throws(() => parseArguments(['--ofline']), /--ofline/);
  assert.throws(() => parseArguments(['--root']), /--root/);
});

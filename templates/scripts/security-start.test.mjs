// Run: node --test templates/scripts/security-start.test.mjs
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';

import { PR_TEXT_FILE, securityAtStart } from './security-start.mjs';

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

const EMPTY = { accepted: [], planned: [], left: [], notChecked: [] };
const LEFT = [{ package: 'big', version: '3.2.2', id: 'GHSA-9', severity: 'high', why: 'needs a major upgrade to 4.1.0' }];
const FIXED = {
  ...EMPTY,
  status: 'fixed',
  branch: 'factory/security-2026-12-30',
  base: 'abc',
  accepted: [{ name: 'ws', lockfile: 'package-lock.json', from: '7.5.13', to: '7.5.16' }],
  fixed: [{ package: 'ws', lockfile: 'package-lock.json', id: 'GHSA-1' }],
  provenBy: ['lint', 'test'],
  notProvenBy: [],
  left: LEFT,
};

/** Runs the step with a stand-in for the fix; `answers` are its results in order. */
async function start({ env = {}, continued = false, answers = [{ ...EMPTY, status: 'clean' }] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'wk-start-'));
  roots.push(root);
  const dryRuns = [];
  const output = [];
  const fix = async ({ dryRun }) => {
    dryRuns.push(dryRun);
    return answers[Math.min(dryRuns.length, answers.length) - 1];
  };
  const result = await securityAtStart({ root, env, continued, fix, out: (line) => output.push(line) });
  return { root, result, dryRuns, output: output.join('\n') };
}

test('a new run fixes; a continued one and the report setting only look; off does nothing', async () => {
  assert.deepEqual((await start()).dryRuns, [false]);
  assert.deepEqual((await start({ continued: true })).dryRuns, [true]);
  assert.deepEqual((await start({ env: { FACTORY_SECURITY: 'report' } })).dryRuns, [true]);
  const off = await start({ env: { FACTORY_SECURITY: 'off' } });
  assert.deepEqual([off.result, off.dryRuns], [null, []]);
});

test('without the package fix installed it does nothing and does not stop the run', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wk-start-'));
  roots.push(root);
  assert.equal(await securityAtStart({ root, env: {}, out: () => {}, loadFix: async () => null }), null);
});

test('with a required review it only reports, and says why', async () => {
  const { dryRuns, output } = await start({ env: { REVIEW_MODE: 'required' } });
  assert.deepEqual(dryRuns, [true]);
  assert.match(output, /review\.mode is "required"/);
});

test('a refused fix still looks, so a malicious package is found', async () => {
  const malicious = { ...EMPTY, status: 'malicious', malicious: [{ package: 'bad', version: '1.0.0', id: 'MAL-1', lockfile: 'package-lock.json' }] };
  const { result, dryRuns } = await start({ answers: [{ ...EMPTY, status: 'refused', reason: 'there are uncommitted changes' }, malicious] });
  assert.deepEqual(dryRuns, [false, true]);
  assert.equal(result.status, 'malicious');
  assert.match(result.summary, /MALICIOUS package: bad@1\.0\.0/);
});

test('a fix leaves a pull request text with the packages, the proof and what is still open', async () => {
  const { root, result } = await start({ answers: [FIXED] });
  const text = readFileSync(join(root, PR_TEXT_FILE), 'utf8');
  assert.match(text, /^## Upgrade 1 package with known vulnerabilities\n/);
  assert.match(text, /\| ws \| 7\.5\.13 \| 7\.5\.16 \| GHSA-1 \|/);
  assert.match(text, /passed before and after the upgrade: lint, test/);
  assert.match(text, /big 3\.2\.2, GHSA-9 \(high\): needs a major upgrade/);
  assert.match(text, /no reviewer has read it/);
  assert.match(result.summary, /1 high or critical findings fixed on factory\/security-2026-12-30\. Left: 1 high or critical \(big@3\.2\.2\)/);
});

test('without a fix there is no pull request text, and an unchecked project is never called clean', async () => {
  const { root, result } = await start({ answers: [{ ...EMPTY, status: 'not-checked', notChecked: [{ path: 'uv.lock', reason: 'fetch failed' }] }] });
  assert.equal(existsSync(join(root, PR_TEXT_FILE)), false);
  assert.match(result.summary, /could not be checked.*NOT CHECKED: uv\.lock/);
});

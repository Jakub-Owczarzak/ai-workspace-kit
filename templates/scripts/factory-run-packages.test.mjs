// Run: node --test templates/scripts/factory-run-packages.test.mjs
// Packages, secrets and dangerous code that a worker adds during a run, in both factory modes.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { ENV, makeProject } from '../../test-support/factory-run-fixtures.mjs';
import { verifyBucket } from './factory-guard.mjs';
import { isOwnersStop } from './factory-run.mjs';

const OK = { kind: 'ok', malicious: [], notChecked: [], text: 'No new known vulnerability in the changed packages.' };
const VULNERABLE = { ...OK, kind: 'fix', text: 'The change adds packages with known vulnerabilities:\n- high bad@1.0.0 GHSA-1' };
const MALICIOUS = { ...OK, kind: 'malicious', malicious: [{ package: 'evil', version: '1.0.0' }], text: 'MALICIOUS package added' };

/** Answers in order; the last one stays. */
const answers = (...results) => {
  let calls = 0;
  return async () => results[Math.min((calls += 1), results.length) - 1];
};
const factoryFile = (project, name) => readFileSync(join(project.root, '.claude', 'factory', name), 'utf8');

describe('the script-driven factory', () => {
  it('sends a new vulnerable package to a fixer, then goes on', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:fixer:1': { writes: { 'fixed.txt': 'x' } } } });
    const result = await project.run({ packageCheck: answers(VULNERABLE, OK) });
    assert.equal(result.status, 'done', JSON.stringify(result));
    const [fixer] = project.calls().filter((call) => call.role === 'fixer');
    assert.match(fixer.prompt, /high bad@1\.0\.0 GHSA-1/);
  });

  it('stops at a malicious package before any check runs it, and leaves it to the owner', async () => {
    const project = makeProject({ names: ['Alpha'] });
    const result = await project.run({ packageCheck: answers(MALICIOUS) });
    assert.equal(result.status, 'stopped');
    assert.match(result.reason, /a known malicious package was added: evil@1\.0\.0/);
    assert.ok(isOwnersStop(result.reason));
    assert.ok(isOwnersStop('CI is red on the security upgrade https://github.com/o/r/pull/1, although the checks passed.'));
    assert.match(factoryFile(project, 'report.md'), /do not install, build or run the project/);
    assert.deepEqual(project.calls().map((call) => call.role), ['builder']);
    assert.doesNotMatch(factoryFile(project, 'evidence/1.md'), /check ok/);
  });

  it('the report setting only lists a finding; a malicious package still stops; off does not look', async () => {
    const reported = makeProject({ names: ['Alpha'] });
    const env = { ...ENV, FACTORY_SECURITY: 'report' };
    assert.equal((await reported.run({ env, packageCheck: answers(VULNERABLE) })).status, 'done');
    assert.match(factoryFile(reported, 'summary.md'), /New packages: .*bad@1\.0\.0/);
    assert.equal((await makeProject({ names: ['Alpha'] }).run({ env, packageCheck: answers(MALICIOUS) })).status, 'stopped');
    const off = await makeProject({ names: ['Alpha'] }).run({ env: { ...ENV, FACTORY_SECURITY: 'off' }, packageCheck: () => assert.fail('must not look') });
    assert.equal(off.status, 'done');
  });

  it('a check that cannot run does not stop the bucket, and the summary says so', async () => {
    const project = makeProject({ names: ['Alpha'] });
    const packageCheck = async () => { throw new Error('fetch failed'); };
    assert.equal((await project.run({ packageCheck })).status, 'done');
    assert.match(factoryFile(project, 'summary.md'), /New packages: NOT CHECKED: fetch failed/);
  });
});

describe('new secrets in the script-driven factory', () => {
  const FOUND = { kind: 'fix', notChecked: [], text: 'The change contains what looks like a secret:\n- src/a.ts:2 (github-pat)' };

  it('go to a fixer, whatever the package setting says', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:fixer:1': { writes: { 'fixed.txt': 'x' } } } });
    const result = await project.run({ env: { ...ENV, FACTORY_SECURITY: 'off' }, secretCheck: answers(FOUND, OK) });
    assert.equal(result.status, 'done', JSON.stringify(result));
    const [fixer] = project.calls().filter((call) => call.role === 'fixer');
    assert.match(fixer.prompt, /src\/a\.ts:2 \(github-pat\)/);
  });

  it('that could not be looked for do not stop the bucket, and the summary says so', async () => {
    const project = makeProject({ names: ['Alpha'] });
    const secretCheck = answers({ kind: 'ok', notChecked: [{}], text: 'NOT CHECKED for secrets: no network' });
    assert.equal((await project.run({ secretCheck })).status, 'done');
    assert.match(factoryFile(project, 'summary.md'), /New secrets: NOT CHECKED for secrets: no network/);
  });
});

describe('dangerous code in the script-driven factory', () => {
  const LINE = 'src/a.ts:2 (sql-from-text)';
  const FOUND = { kind: 'fix', open: [], notChecked: [], asked: ['src/a.ts|sql-from-text'], text: `The change contains code that may be dangerous:\n- ${LINE}` };
  const LEFT = { ...FOUND, kind: 'ok', open: [{}], text: `STILL THERE after a fix was asked for\n- ${LINE}` };

  it('goes to a fixer once, and what is left goes to the reviewer and the summary', async () => {
    const project = makeProject({ names: ['Alpha'], review: {}, scenario: { '1:fixer:1': { writes: { 'fixed.txt': 'x' } } } });
    const asked = [];
    const codeCheck = async (options) => {
      asked.push(options.asked);
      return asked.length === 1 ? FOUND : LEFT;
    };
    const result = await project.run({ env: { ...ENV, REVIEW_MODE: 'required' }, codeCheck });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.deepEqual(asked.slice(0, 2), [[], ['src/a.ts|sql-from-text']]);
    const prompts = (role) => project.calls().filter((call) => call.role === role).map((call) => call.prompt);
    assert.equal(prompts('fixer').length, 1);
    assert.ok(prompts('fixer')[0].includes(LINE));
    assert.match(prompts('reviewer')[0], /one fix round did not remove them[\s\S]*src\/a\.ts:2/);
    assert.ok(factoryFile(project, 'summary.md').includes(LINE));
  });
});

describe('security checks that found nothing', () => {
  const CLEAN_CODE = { ...OK, open: [], asked: [] };

  it('are named in the run log and in the evidence of the bucket, so a clean run shows that they ran', async () => {
    const project = makeProject({ names: ['Alpha'] });
    const result = await project.run({ packageCheck: answers(OK), secretCheck: answers(OK), codeCheck: answers(CLEAN_CODE) });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.match(factoryFile(project, 'run-log.txt'), /Bucket 1: security checks found nothing: new packages, new secrets, new code\./);
    for (const script of ['changes', 'secrets', 'code']) {
      assert.ok(factoryFile(project, 'evidence/1.md').includes(`node scripts/security-${script}.mjs`), script);
    }
  });

  it('never include one that could not look, is not installed or left something open', async () => {
    const project = makeProject({ names: ['Alpha'] });
    const secretCheck = answers({ ...OK, notChecked: [{}], text: 'NOT CHECKED for secrets: no network' });
    const codeCheck = answers({ ...CLEAN_CODE, open: [{}], text: 'STILL THERE' });
    assert.equal((await project.run({ packageCheck: answers(OK), secretCheck, codeCheck })).status, 'done');
    assert.match(factoryFile(project, 'run-log.txt'), /security checks found nothing: new packages\./);

    const without = makeProject({ names: ['Alpha'] });
    assert.equal((await without.run()).status, 'done');
    assert.doesNotMatch(factoryFile(without, 'run-log.txt'), /security checks found nothing/);
  });
});

describe('factory-guard verify (the interactive factory)', () => {
  const verify = (exit, { installed = true, script = 'security-changes.mjs', output = 'output' } = {}) => {
    const { root } = makeProject({ names: ['Alpha'] });
    if (installed) {
      mkdirSync(join(root, 'scripts'), { recursive: true });
      writeFileSync(join(root, 'scripts', script), '');
    }
    const commands = [];
    const run = (command) => {
      commands.push(command);
      return { status: command.includes('security-') ? exit : 0, stdout: output };
    };
    return { ...verifyBucket(root, '1', { run }), commands };
  };

  it('looks at new packages first, and a problem keeps every other check from running', () => {
    const passed = verify(0);
    assert.deepEqual(passed.commands, ['node scripts/security-changes.mjs', 'node check.mjs']);
    for (const exit of [1, 3]) {
      const failed = verify(exit);
      assert.deepEqual(failed.commands, ['node scripts/security-changes.mjs']);
      assert.equal(failed.ok, false);
      assert.ok(existsSync(failed.evidence));
    }
  });

  it('looks for new secrets when that option is installed', () => {
    const script = 'security-secrets.mjs';
    assert.deepEqual(verify(0, { script }).commands, ['node scripts/security-secrets.mjs', 'node check.mjs']);
    const failed = verify(1, { script });
    assert.deepEqual([failed.ok, failed.commands], [false, ['node scripts/security-secrets.mjs']]);
  });

  it('looks for dangerous code when that option is installed, and keeps the whole text', () => {
    const script = 'security-code.mjs';
    const command = 'node scripts/security-code.mjs --ask-once';
    assert.deepEqual(verify(0, { script }).commands, [command, 'node check.mjs']);
    const long = Array.from({ length: 30 }, (_, index) => `line ${index}`).join('\n');
    const failed = verify(1, { script, output: long });
    assert.deepEqual([failed.ok, failed.commands], [false, [command]]);
    assert.equal(failed.results.at(-1).tail, long);
  });

  it('does nothing new without the option', () => {
    assert.deepEqual(verify(0, { installed: false }).commands, ['node check.mjs']);
  });
});

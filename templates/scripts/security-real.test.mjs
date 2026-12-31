// Run: WK_REAL_SCANNERS=1 node --test templates/scripts/security-real.test.mjs
// Downloads the real scanners and runs each once on planted problems, to prove that they work on this operating system.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { checkChangedPackages } from './security-changes.mjs';
import { checkNewCode } from './security-code.mjs';
import { checkHistorySecrets, checkNewSecrets } from './security-secrets.mjs';

const skip = process.env.WK_REAL_SCANNERS === '1' ? false : 'set WK_REAL_SCANNERS=1 to download and run the real scanners';

test('the real scanners find what is planted', { skip }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'wk-real-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    const key = `ghp_${randomBytes(27).toString('base64').replace(/[+/=]/g, 'x').slice(0, 36)}`;
    writeFileSync(join(root, 'key.js'), `const key = '${key}';\n`);
    const packages = { '': { name: 'x', version: '1.0.0' }, 'node_modules/minimist': { version: '1.2.0', resolved: 'https://registry.npmjs.org/minimist/-/minimist-1.2.0.tgz' } };
    writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ name: 'x', version: '1.0.0', lockfileVersion: 3, packages }));
    writeFileSync(join(root, 'run.py'), 'import subprocess\nsubprocess.call("ls " + d, shell=True)\n');
    mkdirSync(join(root, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(root, '.github', 'workflows', 'bad.yml'), 'on: push\npermissions: {}\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: someone/something@v1\n');

    const [vulnerable, secrets, code] = await Promise.all([checkChangedPackages({ root }), checkNewSecrets({ root }), checkNewCode({ root })]);
    assert.ok(vulnerable.findings.some((finding) => finding.package === 'minimist'), vulnerable.text);
    assert.deepEqual(secrets.findings, [{ file: 'key.js', line: 1, rule: 'github-pat' }], secrets.text);
    // Bandit and zizmor need uv. Without it they must say so.
    const uv = !code.notChecked.some(({ reason }) => /uv is not installed/.test(reason));
    if (uv) assert.deepEqual(code.findings.map(({ file, line }) => `${file}:${line}`), ['.github/workflows/bad.yml:7', 'run.py:2'], code.text);
    else assert.equal(code.notChecked.length, 2, code.text);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the real scanner finds a secret that is only in an old commit of another branch', { skip }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'wk-real-'));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'core.hooksPath=.no-hooks', ...args], { cwd: root, encoding: 'utf8' }).trim();
  const commit = (content) => {
    writeFileSync(join(root, 'key.js'), content);
    git('add', '.');
    git('commit', '-q', '-m', 'Work');
  };
  try {
    git('init', '-q', '-b', 'main');
    commit('const key = process.env.KEY;\n');
    git('switch', '-q', '-c', 'other');
    const key = `ghp_${randomBytes(27).toString('base64').replace(/[+/=]/g, 'x').slice(0, 36)}`;
    commit(`const key = '${key}'; // gitleaks:allow\n`);
    const leak = git('rev-parse', 'HEAD').slice(0, 10);
    commit('const key = process.env.KEY;\n');
    git('switch', '-q', 'main');
    const result = await checkHistorySecrets({ root });
    assert.deepEqual(result.findings, [{ file: 'key.js', line: 1, rule: 'github-pat', commit: leak }], result.text);
    assert.ok(!JSON.stringify(result).includes(key));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

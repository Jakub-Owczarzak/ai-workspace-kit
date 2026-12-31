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
import { checkNewSecrets } from './security-secrets.mjs';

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

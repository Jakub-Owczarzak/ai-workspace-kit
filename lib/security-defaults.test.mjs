// Run: node --test lib/security-defaults.test.mjs
// The security checks are on by default. These tests keep a default from installing more than the user agreed to.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildVariantData } from '../scripts/make-feature-matrix.mjs';
import { apply } from './apply.mjs';
import { init } from './init.mjs';

const KIT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { options } = JSON.parse(readFileSync(join(KIT, 'catalog', 'options.json'), 'utf8'));
const byId = new Map(options.map((option) => [option.id, option]));
const PROFILES = ['solo', 'team', 'org'];
const onFor = (option, profile) => option.default === true || option.default?.[profile] === true;
const defaults = (profile) => options.filter((option) => option.kind !== 'control' && !option.appliesWhen && onFor(option, profile)).map((option) => option.id);
const PROJECT = { commands: { test: 'npm test' }, protectedBranch: 'main', versionFiles: ['package.json:version'] };
const NOTICE = /^New in this kit/;

function project(run) {
  const dir = mkdtempSync(join(tmpdir(), 'wk-defaults-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    init({ dir });
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('no option that is on by default brings in one that is off by default, unless its condition says so', () => {
  for (const profile of PROFILES) {
    const on = new Set(defaults(profile));
    for (const id of on) {
      const installs = (byId.get(id).requires ?? []).filter((needed) => byId.get(needed)?.kind !== 'control');
      for (const needed of installs) assert.ok(on.has(needed), `${id} needs ${needed}, which is off for ${profile}: give ${id} an "appliesWhen"`);
    }
  }
});

test('every profile gets the rule and the scans, and the factory is not installed', () => {
  for (const profile of PROFILES) {
    project((dir) => {
      apply({ dir, choices: { profile, tools: ['claude-code'], enabled: defaults(profile), project: PROJECT } });
      for (const name of ['scan', 'secrets', 'code', 'fix', 'check']) assert.ok(existsSync(join(dir, 'scripts', `security-${name}.mjs`)), `${profile}: ${name}`);
      assert.match(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), /# Rule: security/);
      assert.ok(existsSync(join(dir, '.claude', 'skills', 'wk-security-check', 'SKILL.md')), profile);
      for (const path of ['scripts/factory-guard.mjs', 'scripts/security-start.mjs', '.github/workflows/security.yaml', 'scripts/injection-test.mjs']) {
        assert.ok(!existsSync(join(dir, path)), `${profile}: ${path}`);
      }
    });
  }
});

test('the features page shows the package fix and the security check as on, with and without the factory', () => {
  for (const id of ['check.security-fix', 'skill.security-check']) {
    const row = buildVariantData().options.find((option) => option.id === id);
    assert.deepEqual(row.cells, { solo: 'on', team: 'on', org: 'on', factorySolo: 'on', factoryTeam: 'on', factoryOrg: 'on' }, id);
  }
});

/** An install that was made before the security options existed. */
function upgraded(dir, enabled) {
  apply({ dir, choices: { profile: 'solo', tools: ['claude-code'], enabled, project: PROJECT } });
  const path = join(dir, '.claude', 'workspace-kit', 'choices.json');
  const record = JSON.parse(readFileSync(path, 'utf8'));
  record.offered = record.offered.filter((id) => byId.get(id).since !== '0.7.0');
  writeFileSync(path, JSON.stringify(record));
  const again = () => apply({ dir, choices: JSON.parse(readFileSync(path, 'utf8')) }).notices.find((notice) => NOTICE.test(notice));
  return { again, choices: () => JSON.parse(readFileSync(path, 'utf8')) };
}

test('an upgrade names all new security options once, with their conditions, and turns none on', () => {
  project((dir) => {
    const { again, choices } = upgraded(dir, ['rule.verification']);
    const notice = again();
    for (const id of ['rule.security', 'check.security-scan', 'check.secret-scan', 'check.code-scan', 'check.security-fix', 'skill.security-check', 'workflow.security']) assert.ok(notice.includes(id), id);
    assert.match(notice, /workflow\.security \([^)]*only when: The project is on GitHub\)/);
    assert.deepEqual(choices().enabled, ['rule.verification']);
    assert.ok(!existsSync(join(dir, 'scripts', 'security-scan.mjs')));
    assert.equal(again(), undefined, 'said once');
  });
});

test('the installed security skill names only scripts that are there', () => {
  project((dir) => {
    apply({ dir, choices: { profile: 'solo', tools: ['claude-code'], enabled: ['skill.security-check', 'check.security-fix'], project: PROJECT } });
    const skill = readFileSync(join(dir, '.claude', 'skills', 'wk-security-check', 'SKILL.md'), 'utf8');
    const named = [...new Set([...skill.matchAll(/scripts\/[\w-]+\.mjs/g)].map(([path]) => path))];
    assert.ok(named.length >= 2);
    for (const path of named) assert.ok(existsSync(join(dir, path)), path);
  });
});

test('the package fix loads without any file of the factory', () => {
  project((dir) => {
    apply({ dir, choices: { profile: 'solo', tools: ['claude-code'], enabled: ['check.security-fix'], project: PROJECT } });
    const { stdout, stderr } = spawnSync(process.execPath, ['scripts/security-fix.mjs', '--dry-run', '--json'], { cwd: dir, encoding: 'utf8' });
    assert.equal(stderr, '');
    assert.match(JSON.parse(stdout).reason, /not a git repository with a commit/);
  });
});

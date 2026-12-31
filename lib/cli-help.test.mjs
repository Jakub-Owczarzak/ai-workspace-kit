// Run: node --test lib/cli-help.test.mjs
// `init --help` used to install the kit folder, and `uninstall --yes --help` used to uninstall: help was only
// recognised as the first word. Asking for help must print the help and change nothing, wherever it stands.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply } from './apply.mjs';
import { init } from './init.mjs';

const CLI = fileURLToPath(new URL('../bin/cli.mjs', import.meta.url));
const run = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });

// Every file with its content, so a changed, added or removed file shows.
const snapshot = (dir) => {
  const files = {};
  const walk = (folder) => {
    for (const name of readdirSync(folder)) {
      const path = join(folder, name);
      if (statSync(path).isDirectory()) walk(path);
      else files[relative(dir, path)] = readFileSync(path, 'utf8');
    }
  };
  walk(dir);
  return files;
};

for (const help of ['--help', '-h']) {
  test(`init ${help} prints the help and installs nothing`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'wk-help-'));
    const { status, stdout } = run(['init', '--dir', dir, help]);
    assert.equal(status, 0);
    assert.match(stdout, /Usage:/);
    assert.deepEqual(readdirSync(dir), []);
  });
}

test('help changes nothing in a project with the kit, also after --yes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wk-help-'));
  const choices = { profile: 'solo', tools: ['claude-code'], enabled: ['rule.verification'], overrides: {} };
  init({ dir });
  apply({ dir, choices });
  const file = join(dir, 'other-choices.json');
  writeFileSync(file, JSON.stringify({ ...choices, enabled: ['rule.verification', 'rule.security'] }));
  const before = snapshot(dir);
  for (const args of [
    ['uninstall', '--yes', '--help'],
    ['apply', '--choices', file, '--help'],
    ['config', 'on', 'rule.security', '--help'],
    ['config', '-h'],
  ]) {
    const { status, stdout } = run([...args, '--dir', dir]);
    assert.equal(status, 0, args.join(' '));
    assert.match(stdout, /Usage:/, args.join(' '));
    assert.deepEqual(snapshot(dir), before, args.join(' '));
  }
});

test('a wrong command is still an error when help is asked with it', () => {
  const { status, stderr } = run(['instal', '--help']);
  assert.equal(status, 1);
  assert.match(stderr, /Unknown command: instal/);
});

// Run: node --test lib/own-workflows.test.mjs
// Whoever changes what runs in these workflows reaches every project that installs the kit.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const KIT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(KIT, path), 'utf8').replaceAll('\r\n', '\n');
const FILES = ['.github/workflows', 'templates/workflows'].flatMap((folder) =>
  readdirSync(join(KIT, folder)).filter((name) => /\.ya?ml$/.test(name)).map((name) => `${folder}/${name}`));

test('every action is pinned to a full commit id, with its version in a comment', () => {
  const uses = FILES.flatMap((file) => read(file).split('\n').filter((line) => /\buses:/.test(line)).map((line) => ({ file, line })));
  assert.ok(uses.length >= 10, `only ${uses.length} actions found: does this test still read the workflows?`);
  for (const { file, line } of uses) assert.match(line, /uses: [\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, `${file}: ${line.trim()}`);
});

test('every workflow says which rights it has', () => {
  for (const file of FILES) assert.match(read(file), /^permissions:/m, file);
});

test('no package is installed in a workflow without an exact version', () => {
  for (const file of FILES) {
    for (const [, name] of read(file).matchAll(/npm (?:install|i) -g (\S+)/g)) assert.match(name, /@\d+\.\d+\.\d+$/, `${file}: ${name}`);
  }
});

test('this repository runs the same security workflow that the kit installs, from the templates folder', () => {
  const expected = read('templates/workflows/security.yaml')
    .replaceAll('scripts/security-', 'templates/scripts/security-')
    .replace('cp -r scripts ', 'cp -r templates ');
  assert.equal(read('.github/workflows/security.yaml'), expected, 'make the same change in both files');
});

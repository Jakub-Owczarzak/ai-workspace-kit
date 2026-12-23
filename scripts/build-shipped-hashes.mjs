// Run: node scripts/build-shipped-hashes.mjs   (kit development only; not shipped in the package)
// Writes lib/shipped-hashes.json: the fingerprints of every version of every file the kit writes into a project as its
// own (scripts, installed skills, agents), from every commit and from the working tree. An upgrade replaces such a file,
// even when the manifest never recorded it, when the project's copy is exactly one of those versions (nobody edited it):
// projects install from untagged commits too, so release tags alone are not enough.
// Run it after changing one of those files (a test fails until you do). It needs the full git history.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fingerprint } from '../lib/manifest.mjs';
import { currentShipped, shippedVersion } from './shipped-versions.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'lib', 'shipped-hashes.json');
const git = (...args) => execFileSync('git', args, { cwd: root, maxBuffer: 256 * 1024 * 1024 });
const lines = (buffer) => buffer.toString('utf8').split(/\r?\n/).filter(Boolean);

if (lines(git('rev-parse', '--is-shallow-repository'))[0] === 'true') {
  console.error('This clone is shallow: the older versions are missing. Run "git fetch --unshallow" first.');
  process.exit(1);
}

// What is already recorded stays: a version from a branch that was squashed away was still installed somewhere.
const hashes = existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : {};
const add = (key, print) => {
  hashes[key] ??= [];
  if (!hashes[key].includes(print)) hashes[key].push(print);
};

// Commits share most of their files, so each content is read from git once.
const blobs = new Map();
const blob = (id) => blobs.get(id) ?? blobs.set(id, git('cat-file', 'blob', id)).get(id);
for (const commit of lines(git('rev-list', '--all', '--reverse', '--', 'templates', 'skills', 'catalog'))) {
  const tree = new Map(
    lines(git('ls-tree', '-r', commit, '--', 'templates/scripts', 'templates/agents', 'skills', 'catalog/options.json')).map((line) => {
      const [about, file] = line.split('\t');
      return [file, about.split(' ')[2]];
    })
  );
  if (!tree.has('catalog/options.json')) continue;
  let options;
  try {
    ({ options } = JSON.parse(blob(tree.get('catalog/options.json')).toString('utf8')));
  } catch {
    continue;
  }
  const read = (file) => blob(tree.get(file));
  for (const { key, content } of shippedVersion(options, [...tree.keys()], read)) add(key, fingerprint(content));
}
const current = currentShipped(root);
for (const { key, content } of current) add(key, fingerprint(content));

// Only files the kit still writes: apply never compares a removed one.
const sorted = Object.fromEntries([...new Set(current.map(({ key }) => key))].sort().map((key) => [key, hashes[key]]));
writeFileSync(out, `${JSON.stringify(sorted, null, 1)}\n`);
console.log(`Wrote lib/shipped-hashes.json: ${Object.keys(sorted).length} files.`);

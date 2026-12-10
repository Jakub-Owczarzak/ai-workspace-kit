// Run: node scripts/build-shipped-hashes.mjs   (kit development only; not shipped in the package)
// Writes lib/shipped-hashes.json: for every project script the kit has installed (scripts/<name>), the fingerprints of
// each version a release tag shipped. An upgrade replaces such a script, even when the manifest never recorded it,
// when the project's copy is exactly one of those versions (nobody edited it). Run it again at each release, after tagging.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fingerprint } from '../lib/manifest.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const git = (...args) => execFileSync('git', args, { cwd: root, maxBuffer: 64 * 1024 * 1024 });

const tags = git('tag', '--list', 'v*').toString('utf8').split(/\r?\n/).filter(Boolean);
const hashes = {};
for (const tag of tags) {
  const files = git('ls-tree', '-r', '--name-only', tag, '--', 'templates/scripts').toString('utf8').split(/\r?\n/).filter(Boolean);
  for (const file of files) {
    const project = `scripts/${posix.basename(file)}`;
    const print = fingerprint(git('show', `${tag}:${file}`));
    (hashes[project] ??= []);
    if (!hashes[project].includes(print)) hashes[project].push(print);
  }
}
writeFileSync(join(root, 'lib', 'shipped-hashes.json'), `${JSON.stringify(hashes, null, 1)}\n`);
console.log(`Wrote lib/shipped-hashes.json: ${Object.keys(hashes).length} scripts, ${tags.length} release tags (${tags.join(', ')}).`);

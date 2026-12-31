// A script that is installed without a file it imports stops at once. So each option must bring, itself or through the
// options it requires, every file that its scripts import.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const { options } = JSON.parse(readFileSync(posix.join(ROOT.replaceAll('\\', '/'), 'catalog/options.json'), 'utf8'));
const byId = new Map(options.map((option) => [option.id, option]));

function filesWith(id, seen = new Set()) {
  if (seen.has(id)) return [];
  seen.add(id);
  const { installs = [], requires = [] } = byId.get(id);
  return [...installs, ...requires.flatMap((required) => filesWith(required, seen))];
}

function staticImports(file) {
  const text = readFileSync(posix.join(ROOT.replaceAll('\\', '/'), file), 'utf8');
  return [...text.matchAll(/^(?:import|export)\s[^;]*?from\s+'(\.[^']+)'|^import\s+'(\.[^']+)'/gm)].map((match) => posix.join(posix.dirname(file), match[1] ?? match[2]));
}

for (const { id, installs = [] } of options) {
  const scripts = installs.filter((file) => /^templates\/scripts\/.*\.mjs$/.test(file));
  if (scripts.length === 0) continue;
  test(`${id} installs every file that its scripts import`, () => {
    const installed = new Set(filesWith(id));
    const missing = scripts.flatMap((script) => staticImports(script).filter((file) => !installed.has(file)).map((file) => `${script} needs ${file}`));
    assert.deepEqual(missing, []);
  });
}

// What one version of the kit writes into a project as its own files, for the shipped fingerprint table: the same
// naming and skill-name rewriting that apply() uses. Kit development only; not shipped in the package.
import { readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isRewritableText, rewriteSkillNames } from '../lib/rename.mjs';
import { posix } from '../lib/manifest.mjs';

/** `files`: kit paths with forward slashes; `read(path)` returns a Buffer. */
export function* shippedVersion(options, files, read) {
  const skills = options.filter((o) => o.kind === 'skill' && o.installAs);
  const names = skills.map((o) => o.source.split('/')[1]);
  const installed = (file) => {
    const raw = read(file);
    return isRewritableText(basename(file)) ? Buffer.from(rewriteSkillNames(raw.toString('utf8').replace(/\r\n/g, '\n'), names)) : raw;
  };
  for (const file of files) {
    if (file.endsWith('.test.mjs')) continue;
    if (file.startsWith('templates/scripts/')) yield { key: `scripts/${basename(file)}`, content: installed(file) };
    else if (/^templates\/agents\/[^/]+\.md$/.test(file)) yield { key: `agents/${basename(file)}`, content: installed(file) };
    else {
      const option = skills.find((o) => file.startsWith(`${o.source}/`));
      if (option) yield { key: `skills/${option.installAs}/${file.slice(option.source.length + 1)}`, content: installed(file) };
    }
  }
}

/** The same for the kit as it is on disk. */
export function currentShipped(root) {
  const walk = (dir) =>
    readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
      const path = posix(join(dir, entry.name));
      return entry.isDirectory() ? walk(path) : [path];
    });
  const { options } = JSON.parse(readFileSync(join(root, 'catalog', 'options.json'), 'utf8'));
  const files = [...walk('templates/scripts'), ...walk('templates/agents'), ...walk('skills')];
  return [...shippedVersion(options, files, (file) => readFileSync(join(root, file)))];
}

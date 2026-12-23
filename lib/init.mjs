// Copies the kit pieces into <project>/.claude/workspace-kit/. All or nothing: when any kit file already there
// differs from this version (an older copy of the kit, or edits made by hand), NOTHING is written and the
// differing files are listed, so the kit folder is never left half old and half new. `force` replaces them.
// The `.kit-version` file is written last and only when the copy is complete; `apply` refuses without it.
// Kit development tests (*.test.mjs) are never copied.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, copyFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const KIT_DIRS = ['skills', 'rules', 'templates', 'adapters', 'stacks', 'docs', 'catalog', 'bin', 'lib'];
export const TARGET = join('.claude', 'workspace-kit');
export const VERSION_FILE = '.kit-version';
/** Which build of the kit is installed: the version alone does not change between releases. */
export const BUILD_FILE = '.kit-build';
const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const isDevTest = (name) => name.endsWith('.test.mjs');

/** The same content, ignoring CRLF in text: a Windows checkout of the kit folder is not a changed kit folder. */
function sameContent(a, b) {
  if (a.equals(b)) return true;
  if (a.includes(0) || b.includes(0)) return false;
  return a.toString('utf8').replace(/\r\n/g, '\n') === b.toString('utf8').replace(/\r\n/g, '\n');
}

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (!isDevTest(entry.name)) yield full;
  }
}

/** The version of the kit folder in a project, or null when there is none (or it is incomplete). */
export function installedKitVersion(dir) {
  const file = join(dir, TARGET, VERSION_FILE);
  return existsSync(file) ? readFileSync(file, 'utf8').trim() : null;
}

const lfText = (file) => readFileSync(file, 'utf8').replace(/\r\n/g, '\n');

/** The build recorded in a project's kit folder, or null (an install made before the kit wrote one). */
export function installedKitBuild(dir) {
  const file = join(dir, TARGET, BUILD_FILE);
  return existsSync(file) ? readFileSync(file, 'utf8').trim() : null;
}

/**
 * "content <fingerprint>" of the kit's files (line endings aside), so two installs can be compared by one line. From a
 * git checkout of the kit the commit comes first ("commit <sha>", with "+changes" when kit files are not committed).
 */
export function kitBuild(sourceRoot = PACKAGE_ROOT) {
  const hash = createHash('sha256');
  const files = KIT_DIRS.filter((kitDir) => existsSync(join(sourceRoot, kitDir)))
    .flatMap((kitDir) => [...walk(join(sourceRoot, kitDir))])
    .map((file) => [relative(sourceRoot, file).replaceAll('\\', '/'), file])
    .sort(([a], [b]) => (a < b ? -1 : 1));
  for (const [name, file] of files) hash.update(`${name}\n${lfText(file)}\n`);
  const content = `content ${hash.digest('hex').slice(0, 12)}`;
  // Only a checkout of the kit itself: a package under node_modules must not report the surrounding project's commit.
  if (!existsSync(join(sourceRoot, '.git'))) return content;
  const git = (...args) => spawnSync('git', args, { cwd: sourceRoot, encoding: 'utf8' });
  const commit = git('rev-parse', '--short', 'HEAD');
  if (commit.status !== 0) return content;
  const changed = (git('status', '--porcelain', '--', ...KIT_DIRS).stdout ?? '').trim();
  return `commit ${commit.stdout.trim()}${changed ? '+changes' : ''}, ${content}`;
}

/**
 * The files of the project's kit folder that are missing or differ from the kit that is running (`sourceRoot`), line
 * endings aside. Empty when the running kit IS the project's folder: there is nothing to compare it with.
 */
export function outdatedKitFiles(dir, sourceRoot = PACKAGE_ROOT) {
  const dest = join(dir, TARGET);
  if (resolve(sourceRoot) === resolve(dest)) return [];
  const differing = [];
  for (const kitDir of KIT_DIRS) {
    const from = join(sourceRoot, kitDir);
    if (!existsSync(from)) continue;
    for (const file of walk(from)) {
      const rel = relative(sourceRoot, file);
      const to = join(dest, rel);
      if (!existsSync(to) || lfText(file) !== lfText(to)) differing.push(rel);
    }
  }
  return differing;
}

export function init({ dir, dryRun = false, force = false, sourceRoot = PACKAGE_ROOT }) {
  const dest = join(dir, TARGET);
  const result = { created: [], unchanged: [], skipped: [], dest, blocked: false };

  const copies = [];
  for (const kitDir of KIT_DIRS) {
    const from = join(sourceRoot, kitDir);
    if (!existsSync(from)) continue;
    for (const file of walk(from)) {
      const rel = relative(sourceRoot, file);
      const to = join(dest, rel);
      if (!existsSync(to)) {
        copies.push({ file, to });
        result.created.push(rel);
      } else if (sameContent(readFileSync(file), readFileSync(to))) {
        result.unchanged.push(rel);
      } else if (force) {
        copies.push({ file, to });
        result.created.push(rel);
      } else {
        result.skipped.push(rel);
      }
    }
  }

  // Differing files and no --force: write nothing at all.
  if (result.skipped.length > 0) {
    result.blocked = true;
    result.created = [];
    return result;
  }
  result.build = kitBuild(sourceRoot);
  if (dryRun) return result;

  for (const { file, to } of copies) {
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(file, to);
  }
  const version = JSON.parse(readFileSync(join(sourceRoot, 'package.json'), 'utf8')).version;
  mkdirSync(dest, { recursive: true });
  writeFileSync(join(dest, BUILD_FILE), result.build + '\n');
  writeFileSync(join(dest, VERSION_FILE), version + '\n');
  return result;
}

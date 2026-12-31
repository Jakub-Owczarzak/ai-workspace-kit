// What the security scripts ask git.
import { spawnSync } from 'node:child_process';
import { copyFileSync, lstatSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Returns what git printed, or null when it failed. */
export function runGit(cwd, args, { env = process.env, input } = {}) {
  const result = spawnSync('git', args, { cwd, env, input, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  return result.status === 0 ? result.stdout : null;
}

export function listFiles(cwd, args, options) {
  const output = runGit(cwd, args, options);
  if (output === null) throw new Error(`git ${args[0]} failed`);
  return output.split('\0').filter(Boolean);
}

export const hasCommit = (cwd, name = 'HEAD') => runGit(cwd, ['rev-parse', '--verify', '--quiet', `${name}^{commit}`]) !== null;

/** Every uncommitted file under `cwd`, deleted ones too, as paths from `cwd` (which can be a subfolder of the repository). */
export function changedFiles(cwd) {
  const untracked = ['ls-files', '--others', '--exclude-standard', '-z'];
  if (!hasCommit(cwd)) return listFiles(cwd, [...untracked, '--cached']);
  return [...listFiles(cwd, ['diff', 'HEAD', '--name-only', '--relative', '--no-renames', '-z']), ...listFiles(cwd, untracked)];
}

/** Where `root` is in its repository: { top, prefix }. */
export function placeInRepository(root) {
  const place = runGit(root, ['rev-parse', '--show-toplevel', '--show-prefix']);
  if (place === null) throw new Error('this is not a git repository');
  const [top, prefix = ''] = place.split(/\r?\n/);
  return { top, prefix };
}

export const allFiles = (cwd) => listFiles(cwd, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']);

/** Writes files as git stores them (from `env`'s index) into `folder`. */
export function exportFromIndex(top, paths, folder, env) {
  mkdirSync(folder, { recursive: true });
  // No download of large files from an LFS server: their pointer holds no secret.
  const settings = ['-c', 'core.longpaths=true', '-c', 'filter.lfs.smudge=', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false'];
  const prefix = `--prefix=${folder.replaceAll('\\', '/')}/`;
  const written = runGit(top, [...settings, 'checkout-index', '-f', '-z', '--stdin', prefix], { env, input: paths.join('\0') });
  if (written === null) throw new Error('git could not write out the files to check');
}

/** Copies files from the working tree into `folder`. Returns the ones that could not be read. */
export function copyFromDisk(top, paths, folder) {
  mkdirSync(folder, { recursive: true });
  const unreadable = [];
  for (const path of paths) {
    try {
      if (!lstatSync(join(top, path)).isFile()) continue;
      mkdirSync(dirname(join(folder, path)), { recursive: true });
      copyFileSync(join(top, path), join(folder, path));
    } catch (error) {
      if (error.code !== 'ENOENT') unreadable.push({ path, reason: error.code ?? error.message });
    }
  }
  return unreadable;
}

/** The files of a commit, through an index of our own, so the project's index is not touched. */
export function exportFromCommit(top, commit, paths, folder, index) {
  const env = { ...process.env, GIT_INDEX_FILE: index };
  if (runGit(top, ['read-tree', commit], { env }) === null) throw new Error(`git could not read ${commit}`);
  const present = new Set(listFiles(top, ['ls-files', '--cached', '-z'], { env }));
  exportFromIndex(top, paths.filter((path) => present.has(path)), folder, env);
}

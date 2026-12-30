// What the security scripts ask git.
import { spawnSync } from 'node:child_process';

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

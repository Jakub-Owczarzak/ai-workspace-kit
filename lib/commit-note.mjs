// After an install or update: the factory refuses to start while tracked files are changed and not committed, and the kit's
// own update is such a change (run 14: 19 updated kit files blocked the next run, with nothing having said so). This only
// says it and gives the commands; committing is the user's step.
import { spawnSync } from 'node:child_process';
import { posix } from './manifest.mjs';

const KIT_COPY = '.claude/workspace-kit/';
const RUN_STATE = '.claude/factory/';

const git = (dir, args) => {
  const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true });
  return result.status === 0 ? result.stdout : null;
};

/** `git status --porcelain -z` as [{ state, path }], paths relative to `prefix` (the project folder inside the repository). */
function changes(text, prefix) {
  const entries = text.split('\0').filter(Boolean);
  const list = [];
  for (let i = 0; i < entries.length; i += 1) {
    const state = entries[i].slice(0, 2);
    const path = entries[i].slice(3);
    if (state.includes('R') || state.includes('C')) i += 1; // the old name follows as an entry of its own
    if (path.startsWith(prefix)) list.push({ state, path: path.slice(prefix.length) });
  }
  return list;
}

/** The note to print after `apply`, or null when a factory run would not be refused because of the kit's files. */
export function commitNote({ dir, report }) {
  const written = new Set([...report.created, ...report.updated, ...report.unchanged].map((path) => posix(path)));
  if (!written.has('scripts/factory-guard.mjs')) return null; // no factory, nothing that refuses to start
  const prefix = git(dir, ['rev-parse', '--show-prefix']);
  const status = git(dir, ['status', '--porcelain', '-z', '--untracked-files=all', '--', '.']);
  if (prefix === null || status === null) return null; // not a git repository
  // Tracked files that .gitignore lists, changed but not staged, do not stop the factory.
  const ignored = new Set((git(dir, ['ls-files', '-z', '--cached', '--ignored', '--exclude-standard']) ?? '').split('\0').filter(Boolean));
  const kit = changes(status, prefix.trim())
    .filter(({ path }) => !path.startsWith(RUN_STATE) && (written.has(path) || path.startsWith(KIT_COPY)))
    .filter(({ state, path }) => !(state.startsWith(' ') && ignored.has(path)));
  const blocking = kit.filter(({ state }) => state !== '??');
  if (!blocking.length) return null;
  const paths = kit.filter(({ state, path }) => state !== '??' || !ignored.has(path)).map(({ path }) => `"${path}"`);
  return [
    `${blocking.length} changed kit file(s) are not committed, and a factory run will not start while they are. Check them with git status, then commit them:`,
    `  git add -- ${paths.join(' ')}`,
    '  git commit -m "Update the workspace kit"',
  ].join('\n');
}

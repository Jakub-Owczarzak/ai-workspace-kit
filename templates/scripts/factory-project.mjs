// What a factory run needs from the project around it: its services, its git hooks and its changelog.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';

import { serviceCommands } from './factory-guard.mjs';

function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  return { stdout: result.stdout ?? '' };
}

/**
 * Starts what the tests need running (the "# services" lines of AGENTS.md: a database, say). Starting is safe to repeat. Returns the
 * text of the problem, or null when everything started.
 */
export function startServices({ root, agentsText, env = {}, out = () => {}, run = spawnSync }) {
  for (const command of serviceCommands(agentsText)) {
    out(`Starting what the tests need: \`${command}\``);
    const started = run(command, { cwd: root, shell: true, encoding: 'utf8', timeout: 600000, env: { ...process.env, ...env } });
    if (started.status !== 0) {
      const tail = `${started.stdout ?? ''}${started.stderr ?? ''}`.trim().split(/\r?\n/).slice(-5).join('\n');
      const problem = `\`${command}\` (marked "# services" in AGENTS.md) failed, so the tests cannot run. Is what it needs running, for example Docker Desktop?\n${tail}`;
      out(`problem: ${problem}`);
      return problem;
    }
  }
  return null;
}

/** The folder git reads hooks from for this worktree, and whether it has a pre-commit hook git can run. */
export function hooksStatus(root) {
  const configured = git(root, ['config', 'core.hooksPath']).stdout.trim();
  const fromGit = git(root, ['rev-parse', '--git-path', 'hooks']).stdout.trim();
  const folder = configured ? (isAbsolute(configured) ? configured : join(root, configured)) : (isAbsolute(fromGit) ? fromGit : join(root, fromGit));
  const file = join(folder, 'pre-commit');
  const hasHook = existsSync(file);
  // Husky keeps its generated shims in `.husky/_` and the real hook beside it in `.husky/pre-commit`: the shim only says
  // `. "$(dirname "$0")/h"`, which runs that real hook. What the hook does is in the real file, so its text is read too.
  const real = basename(folder) === '_' ? join(dirname(folder), 'pre-commit') : null;
  let text = '';
  try {
    text = hasHook ? readFileSync(file, 'utf8') : '';
    if (hasHook && real && existsSync(real)) text += `\n${readFileSync(real, 'utf8')}`;
  } catch {
    text = '';
  }
  return { configured, folder, file, hasHook, text };
}

/**
 * How the changelog entry of a commit gets written: `hook` (the project's pre-commit hook, which git can run, mentions the
 * changelog), `script` (git cannot run such a hook, but the project has a CHANGELOG.md with an Unreleased section and the kit's
 * changelog script: the driver runs the script itself before the commit) or `off` (nothing to write).
 */
export function changelogMode(root) {
  const status = hooksStatus(root);
  if (status.hasHook && /changelog/i.test(status.text)) return 'hook';
  return changelogScript(root) && /^##\s+Unreleased\b/im.test(safeRead(join(root, 'CHANGELOG.md'))) ? 'script' : 'off';
}

const safeRead = (file) => {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
};

/** The path of the project's changelog script (the kit's `changelog.mjs`), or null. */
function changelogScript(root) {
  return ['scripts/changelog.mjs', '.claude/skills/wk-changelog-bump/scripts/changelog.mjs'].map((file) => join(root, file)).find((file) => existsSync(file)) ?? null;
}

/**
 * Writes the changelog entry of a commit when git has no hook to do it (mode `script`): the same two calls the kit's hook makes,
 * `should-skip` and `add`, with the bump and the entry in the environment so nothing asks a terminal. The changed file is staged,
 * so it goes into the commit; the review is recorded again for that tree when the changelog line is all that differs.
 */
export function addChangelogEntry(root, env, out, id) {
  const script = changelogScript(root);
  const call = (args) => spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8', env });
  if ((call(['should-skip']).status ?? 1) === 0) return;
  const added = call(['add', '--changelog', 'CHANGELOG.md']);
  if ((added.status ?? 1) !== 0) {
    out(`Bucket ${id}: the changelog entry could not be written (${`${added.stderr ?? ''}${added.stdout ?? ''}`.trim().split(/\r?\n/)[0] || `exit ${added.status}`}); the commit goes on without it.`);
    return;
  }
  git(root, ['add', 'CHANGELOG.md']);
  out(`Bucket ${id}: the changelog entry was written by the script, because git has no hook that writes it.`);
}

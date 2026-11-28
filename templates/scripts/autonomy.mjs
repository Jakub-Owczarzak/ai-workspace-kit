#!/usr/bin/env node
// Autonomous mode: agents the factory starts run without permission prompts, and a short deny list that nothing switches off.
//
// Why: a run that must finish without a person cannot stop at "may I run this command?". A list of allowed command patterns
// does not fit a model that writes ordinary shell (heredocs, pipes, `cd x && ...`); every miss is a stop. The other way round
// works: allow everything, and deny the few things that must never happen unattended. Claude Code keeps enforcing a deny rule
// when permission checks are bypassed, also for a denied command inside a compound one (checked with claude 2.1.332: the
// command `echo a && git push --force origin main` was refused by the rule `Bash(git push *)` under bypassPermissions).
//
// This is opt-in: `"autonomy": "full"` in .claude/orchestrator.json (the script driver) or `node scripts/factory-manager.mjs`
// (the AI manager). Without it nothing here is used and the workers keep their own allowed-tools lists.
//
// Three deny lists, from the widest to the narrowest agent:
//   ALWAYS  every agent: no force push, no push to the default branch, no merge of a pull request, no switch to the default
//           branch, no hard reset or clean, no recursive delete, no secrets.
//   WORKER  a builder or fixer: also no commit, push, branch change or stash (the script commits), no `gh`, no download.
//           An install is not denied: a bucket's plan may name a dependency to add (the e2e harness adds Playwright).
//   MANAGER the AI manager: only ALWAYS. It commits through the guard helper and pushes its own branches.
// The reviewer and the PR text writer are not widened: they are read-only by design and keep their own tool lists.

export const ALWAYS_DENY = [
  'Bash(git push --force *)', 'Bash(git push -f *)', 'Bash(git push * --force *)', 'Bash(git push * -f *)', 'Bash(git push --force-with-lease *)', 'Bash(git push * --force-with-lease *)', 'Bash(git push * --delete *)',
  'Bash(git push * main)', 'Bash(git push * main *)', 'Bash(git push * master)', 'Bash(git push * master *)', 'Bash(git push *:main*)', 'Bash(git push *:master*)',
  'Bash(git checkout main*)', 'Bash(git checkout master*)', 'Bash(git switch main*)', 'Bash(git switch master*)',
  'Bash(git reset --hard*)', 'Bash(git clean *)', 'Bash(git branch -D *)', 'Bash(git branch -d *)',
  'Bash(gh pr merge *)', 'Bash(gh stack merge *)', 'Bash(gh repo delete *)', 'Bash(gh release *)',
  'Bash(rm -rf *)', 'Bash(rm -fr *)', 'Bash(rm -r *)', 'Bash(rmdir *)', 'Bash(Remove-Item *)', 'Bash(del /s *)',
  'Read(**/.env*)', 'Bash(printenv*)', 'Bash(*FIGMA_TOKEN*)',
];

export const WORKER_DENY = [
  ...ALWAYS_DENY,
  'Bash(git commit *)', 'Bash(git push *)', 'Bash(git checkout *)', 'Bash(git switch *)', 'Bash(git reset *)', 'Bash(git stash *)', 'Bash(git merge *)', 'Bash(git rebase *)', 'Bash(git branch *)', 'Bash(git tag *)', 'Bash(gh *)',
  'Bash(curl *)', 'Bash(wget *)',
];

export const MANAGER_DENY = [...ALWAYS_DENY];

export const AUTONOMY_ROLES = ['builder', 'fixer', 'escalation'];

const flagIndex = (command, flag) => command.findIndex((part) => part === flag);

/** The command without one flag and its value (a flag that is not there leaves the command as it is). */
const withoutFlag = (command, flag, hasValue = true) => {
  const out = [...command];
  for (let at = flagIndex(out, flag); at !== -1; at = flagIndex(out, flag)) out.splice(at, hasValue ? 2 : 1);
  return out;
};

/**
 * The Claude Code flags of an autonomous agent: no permission prompts, and the deny list of its kind
 * ('worker' or 'manager'). Returns the arguments to add to a `claude` command.
 */
export function claudeAutonomyArgs(kind) {
  const deny = kind === 'manager' ? MANAGER_DENY : WORKER_DENY;
  return ['--permission-mode', 'bypassPermissions', '--disallowedTools', deny.join(' ')];
}

/**
 * A worker command made autonomous: its own permission mode and allowed-tools list are replaced (a list of allowed patterns is
 * the thing that stops a run), its other flags stay. A command the user already gave a deny list or a permission mode of
 * `plan`/`manual` is not touched: that is a choice. Only the roles of AUTONOMY_ROLES are widened.
 */
export function makeAutonomous(command, role) {
  if (!AUTONOMY_ROLES.includes(role)) return { command, applied: false };
  if (flagIndex(command, '--disallowedTools') !== -1 || flagIndex(command, '--disallowed-tools') !== -1) return { command, applied: false };
  const mode = command[flagIndex(command, '--permission-mode') + 1];
  if (flagIndex(command, '--permission-mode') !== -1 && ['plan', 'manual'].includes(mode)) return { command, applied: false };
  let next = withoutFlag(command, '--permission-mode');
  next = withoutFlag(next, '--allowedTools');
  next = withoutFlag(next, '--allowed-tools');
  next = withoutFlag(next, '--dangerously-skip-permissions', false);
  return { command: [...next, ...claudeAutonomyArgs('worker')], applied: true };
}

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
// The reviewer, the diagnoser and the PR text writer are not widened: they are read-only by design and keep their own tool lists.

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
  'Bash(git commit *)', 'Bash(git push *)', 'Bash(git checkout *)', 'Bash(git switch *)', 'Bash(git reset *)', 'Bash(git stash *)', 'Bash(git merge *)', 'Bash(git rebase *)', 'Bash(git tag *)', 'Bash(gh *)',
  // `git branch` itself is not denied: the builder is told to run `git branch --show-current`, and a deny rule also refuses
  // the whole compound command around it (arm 2, round 5: bucket 2 stopped on it). Only the forms that change a branch are
  // denied here; -D and -d are in ALWAYS_DENY. A branch made by `git branch <name>` cannot be entered: checkout and switch are denied.
  'Bash(git branch -m *)', 'Bash(git branch -M *)', 'Bash(git branch -c *)', 'Bash(git branch -C *)', 'Bash(git branch -f *)', 'Bash(git branch -u *)',
  'Bash(git branch --move *)', 'Bash(git branch --copy *)', 'Bash(git branch --force *)', 'Bash(git branch --delete *)', 'Bash(git branch --set-upstream-to*)', 'Bash(git branch --unset-upstream*)',
  'Bash(curl *)', 'Bash(wget *)',
  // What the tests need running (the database of a "# services" line) stays up for the driver's own checks: a fixer that stops it
  // after its own green run makes the next check fail with "not running" (auth-package, bucket 16: three fix rounds and a stop).
  'Bash(*db:stop*)', 'Bash(*supabase stop*)', 'Bash(docker stop *)', 'Bash(docker kill *)', 'Bash(docker compose down*)', 'Bash(docker-compose down*)',
];

export const MANAGER_DENY = [...ALWAYS_DENY];

// A deny rule `Bash(<glob>)` matches a command when the glob (a star is any text) matches it whole. A compound command is
// refused when any part of it is, so each part is checked on its own (checked with Claude Code 2.1.332, see docs/autonomous-mode.md).
/** The rule of the list that refuses this command, or null. */
export function deniedBy(list, command) {
  const globs = list.filter((rule) => rule.startsWith('Bash(') && rule.endsWith(')')).map((rule) => rule.slice(5, -1));
  const parts = command.split(/&&|\|\||;|\|/).map((part) => part.trim()).filter(Boolean);
  for (const part of parts) {
    for (const glob of globs) {
      const source = glob.split('*').map((piece) => piece.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
      if (new RegExp(`^${source}$`).test(part)) return `Bash(${glob})`;
    }
  }
  return null;
}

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

// ---- Usage limit of the account ------------------------------------------------------------------------------

/**
 * A usage limit of the account in the output of a worker. Claude Code prints "You've hit your 5-hour limit · resets 8:10pm
 * (Europe/Warsaw)" (or "weekly limit · resets Nov 30, 6pm (...)") and ends with HTTP 429 / usage_limit_reached. It is not a
 * failure of the work: nothing is lost, and the same call works after the reset, so it must be reported as that (a run once
 * told its owner to check the Figma login, and tried the same call a second time into the same limit). Returns
 * { kind: '5-hour' | 'weekly' | ..., resets: 'resets 8:10pm (Europe/Warsaw)' | null } or null.
 */
export function usageLimitIn(output) {
  const text = String(output ?? '');
  const named = /You(?:'|’)ve hit your ([\w-]+) limit(?:\s*(?:·|\\u00b7)\s*(resets [^"\\\n\r]+))?/i.exec(text);
  if (named) return { kind: named[1].toLowerCase(), resets: named[2] ? named[2].trim() : null };
  if (/usage_limit_reached/.test(text) || (/"api_error_status"\s*:\s*429/.test(text) && /rate_limit/.test(text))) return { kind: 'unknown', resets: null };
  return null;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * The moment a limit resets, from its own words ("resets 8:10pm (Europe/Warsaw)": the next such wall-clock time after `now`;
 * "resets Nov 30, 6pm (Europe/Warsaw)": that day) as a Date, or null when the words cannot be read.
 */
export function resetInstant(resets, now = new Date()) {
  const match = /resets\s+(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\)/i.exec(String(resets ?? ''));
  if (!match) return null;
  const [, monthName, dayText, hourText, minuteText, meridiem, zone] = match;
  const hour = (Number(hourText) % 12) + (meridiem.toLowerCase() === 'pm' ? 12 : 0);
  const minute = Number(minuteText ?? 0);
  const wall = (date) => {
    try {
      return Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
        .formatToParts(date).filter((part) => part.type !== 'literal').map((part) => [part.type, Number(part.value)]));
    } catch {
      return null; // A zone name this system does not know.
    }
  };
  const here = wall(now);
  if (!here) return null;
  // The instant at which the clock of the zone shows the wanted date and time (the zone's offset at that moment, found once).
  const at = (year, month, day) => {
    const asUtc = Date.UTC(year, month - 1, day, hour, minute);
    const shown = wall(new Date(asUtc));
    return new Date(asUtc - (Date.UTC(shown.year, shown.month - 1, shown.day, shown.hour, shown.minute, shown.second) - asUtc));
  };
  if (monthName) {
    const month = MONTHS.indexOf(monthName.toLowerCase()) + 1;
    if (!month) return null;
    const first = at(here.year, month, Number(dayText));
    return first.getTime() < now.getTime() - 86_400_000 ? at(here.year + 1, month, Number(dayText)) : first;
  }
  const today = at(here.year, here.month, here.day);
  return today.getTime() > now.getTime() ? today : at(here.year, here.month, here.day + 1);
}

/** The text of a stop for a usage limit, for the driver's reports. */
export function usageLimitStop(limit) {
  return `Usage limit: the ${limit.kind} limit of the account was reached${limit.resets ? ` (${limit.resets})` : ''}. It is not a failure of the work and nothing is lost.`;
}

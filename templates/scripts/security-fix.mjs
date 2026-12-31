#!/usr/bin/env node
// Upgrades packages with a known high or critical vulnerability, proves the upgrade with the project's own checks, and
// commits the lockfile to a branch of its own. When anything goes wrong, it puts the project back as it was.
//
// Usage: node scripts/security-fix.mjs [--root <dir>] [--dry-run] [--json]
// Exit code: 0 nothing serious was found, or it was fixed; 1 serious findings are left and nothing was committed;
//            2 it could not check or refused to start; 3 a known malicious package was found.
//
// It never applies a major upgrade, never takes a version younger than 3 days, and never pushes.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { restoreDependencies } from './dependency-install.mjs';
import { runProjectChecks } from './project-checks.mjs';
import { compareVersions, FAILING, isBreaking, scanDependencies } from './security-scan.mjs';
import { canUpgrade, MINIMUM_AGE_DAYS, upgradePackage } from './security-upgrade.mjs';

const BASELINE_FILE = join('.claude', 'factory', 'baseline.json');
const EXIT_CODES = { clean: 0, fixed: 0, planned: 0, 'nothing-to-fix': 1, undone: 1, refused: 2, 'not-checked': 2, malicious: 3 };
const HELD_BACK = `the fixed version is younger than ${MINIMUM_AGE_DAYS} days, or another package does not allow it yet`;
const DOWNLOAD_SOURCE = /(?:git\+)?(?:https?|ssh|git|file):\/\/[^/\s"'}]*/g;

const isSerious = (finding) => FAILING.has(finding.severity);
const keyOf = ({ lockfile, name }) => `${lockfile}|${name}`;

function runGit(root, args, env = process.env) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', env, windowsHide: true });
  const error = `${result.stderr ?? ''}`.trim() || `${result.stdout ?? ''}`.trim() || `git ${args[0]} failed without a message (a hook may have refused it)`;
  return { ok: result.status === 0, output: `${result.stdout ?? ''}`, error };
}

function fileStatuses(root) {
  const { output } = runGit(root, ['status', '--porcelain', '-z', '--untracked-files=all', '--no-renames']);
  return output.split('\0').filter(Boolean).map((entry) => ({ state: entry.slice(0, 2), file: entry.slice(3) }));
}

const changedFiles = (root) => fileStatuses(root).map(({ file }) => file);

/** Changes that the commit or an undo could mix up with the upgrade. An edited plan and untracked files are never touched. */
function changesInTheWay(root) {
  return fileStatuses(root)
    .filter(({ state, file }) => state !== '??' && !(file === 'PLAN.md' && state === ' M'))
    .map(({ file }) => file);
}

function readOrNull(path) {
  try {
    return readFileSync(path);
  } catch {
    return null;
  }
}

function putBack(path, content) {
  if (content === null) return rmSync(path, { force: true });
  mkdirSync(dirname(path), { recursive: true });
  return writeFileSync(path, content);
}

/** One target per package and lockfile, with the highest compatible version that a finding asks for. */
function targetsIn(scan) {
  const managers = new Map(scan.stack.lockfiles.map(({ path, manager }) => [path, manager]));
  const targets = new Map();
  for (const finding of scan.findings.filter(isSerious)) {
    const manager = managers.get(finding.lockfile);
    if (!finding.fixedIn || finding.breaking || !canUpgrade(manager)) continue;
    const target = { lockfile: finding.lockfile, manager, name: finding.package, version: finding.version, fixedIn: finding.fixedIn };
    const known = targets.get(keyOf(target));
    if (!known || compareVersions(finding.fixedIn, known.fixedIn) > 0) targets.set(keyOf(target), target);
  }
  return [...targets.values()];
}

function whyLeft(finding, scan, reasons) {
  const manager = scan.stack.lockfiles.find(({ path }) => path === finding.lockfile)?.manager;
  if (!finding.fixedIn) return 'no fixed version yet';
  if (finding.breaking) return `needs a major upgrade to ${finding.fixedIn}, which may break the project`;
  if (!canUpgrade(manager)) return `upgrade it to ${finding.fixedIn} with ${manager}`;
  return reasons.get(keyOf({ lockfile: finding.lockfile, name: finding.package })) ?? `${finding.fixedIn}: ${HELD_BACK}`;
}

function versionsOf(scan, { lockfile, name }) {
  return scan.packages.filter((entry) => entry.lockfile === lockfile && entry.name === name).map(({ version }) => version);
}

/** Says why the new lockfile is not acceptable, or null when it is. */
function problemWith({ target, before, after, sourcesBefore, sourcesAfter }) {
  const unread = after.notChecked.find(({ path }) => path === target.lockfile);
  if (unread) return `the new lockfile could not be checked: ${unread.reason}`;

  const newSource = [...sourcesAfter].find((source) => !sourcesBefore.has(source));
  if (newSource) return `the upgrade brings a new download source: ${newSource}`;

  // In npm and pnpm, each package gets the versions it asks for, so another package may move on without harm. Python has
  // one version of everything, so there a jump of any package counts.
  const shared = target.manager === 'uv' ? before.packages.filter(({ lockfile }) => lockfile === target.lockfile) : [];
  for (const name of new Set([target.name, ...shared.map((entry) => entry.name)])) {
    const place = { lockfile: target.lockfile, name };
    const oldVersions = versionsOf(before, place);
    const jump = versionsOf(after, place).find((version) => oldVersions.every((old) => isBreaking(old, version)));
    if (jump) return `the package manager would take ${name} ${jump}, which may break the project`;
  }

  const seriousIn = (scan) => scan.findings.filter((finding) => isSerious(finding) && finding.lockfile === target.lockfile);
  const known = new Set(seriousIn(before).map((finding) => `${finding.package}|${finding.id}`));
  const added = seriousIn(after).find((finding) => !known.has(`${finding.package}|${finding.id}`));
  if (added) return `the upgrade brings a new finding: ${added.package}@${added.version} ${added.id}`;

  const count = (scan) => seriousIn(scan).filter((finding) => finding.package === target.name).length;
  return count(after) < count(before) ? null : `${target.fixedIn}: ${HELD_BACK}`;
}

const sourcesIn = (path) => new Set(readFileSync(path, 'utf8').match(DOWNLOAD_SOURCE) ?? []);

/** Upgrades one package at a time, so that a refused one does not take the others with it. */
async function upgradeLockfiles({ root, scan, start, targets, upgrade, now, log }) {
  const accepted = [];
  const reasons = new Map();
  let current = start;
  const alreadyChanged = new Set(changedFiles(root));

  const tryUpgrade = async (target) => {
    const path = join(root, target.lockfile);
    const previous = readFileSync(path);
    const sourcesBefore = sourcesIn(path);
    const outcome = upgrade({ ...target, root, now, lockfile: { path: target.lockfile, manager: target.manager } });

    const lockfiles = new Set(targets.map(({ lockfile }) => lockfile));
    const others = changedFiles(root).filter((file) => !lockfiles.has(file) && !alreadyChanged.has(file));
    let after = null;
    let problem = outcome.ok ? null : outcome.reason;
    if (!problem && others.length > 0) problem = `the package manager also changed ${others.join(', ')}`;
    if (!problem) {
      after = await scan({ root, allPackages: true });
      problem = problemWith({ target, before: current, after, sourcesBefore, sourcesAfter: sourcesIn(path) });
    }

    if (problem) {
      writeFileSync(path, previous);
      for (const file of others) if (!runGit(root, ['checkout', '--', file]).ok) rmSync(join(root, file), { force: true });
      reasons.set(keyOf(target), problem);
      log(`${target.name}: not upgraded, ${problem}`);
      return;
    }
    reasons.delete(keyOf(target));
    const from = [...new Set(versionsOf(current, target))].join(', ');
    const to = [...new Set(versionsOf(after, target))].join(', ');
    accepted.push({ ...target, from, to });
    log(`${target.name}: ${from} -> ${to}`);
    current = after;
  };

  for (const target of targets) await tryUpgrade(target);
  // A refused package may fit once the others have moved.
  const refused = targets.filter((target) => reasons.has(keyOf(target)));
  if (accepted.length > 0) for (const target of refused) await tryUpgrade(target);
  return { accepted, reasons, after: current };
}

function installAll(root, lockfiles, install) {
  const folders = [...new Set(lockfiles.map((path) => dirname(join(root, path))))];
  return folders.map((folder) => install(folder)).find((result) => !result.ok) ?? { ok: true };
}

function freeBranchName(root, now, branchName) {
  const base = `${branchName}-${new Date(now).toISOString().slice(0, 10)}`;
  const taken = (name) => runGit(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`]).ok;
  let name = base;
  for (let number = 2; taken(name); number += 1) name = `${base}-${number}`;
  return name;
}

function commitMessage(accepted, fixed) {
  const count = `${accepted.length} ${accepted.length === 1 ? 'package' : 'packages'}`;
  const lines = accepted.map(({ lockfile, name, from, to }) => {
    const ids = fixed.filter((finding) => finding.lockfile === lockfile && finding.package === name).map(({ id }) => id);
    return `- ${name} ${from} -> ${to} (${[...new Set(ids)].join(', ')})`;
  });
  return { subject: `Upgrade ${count} with known vulnerabilities`, body: lines.join('\n') };
}

/** Returns { branch } or { error }. After an error the checkout is on the branch it started from, with nothing staged. */
function commitUpgrade({ root, now, branchName, accepted, fixed, beforeCommit }) {
  const start = runGit(root, ['symbolic-ref', '--short', '-q', 'HEAD']).output.trim();
  const startCommit = runGit(root, ['rev-parse', 'HEAD']).output.trim();
  const branch = freeBranchName(root, now, branchName);
  const created = runGit(root, ['switch', '--quiet', '-c', branch]);
  if (!created.ok) return { error: created.error };

  const { subject, body } = commitMessage(accepted, fixed);
  const lockfiles = [...new Set(accepted.map(({ lockfile }) => lockfile))];
  const env = { ...process.env, CHANGELOG_BUMP: 'patch', CHANGELOG_ENTRY: subject };
  const changedBefore = new Set(changedFiles(root));
  const added = runGit(root, ['add', '--', ...lockfiles]);
  if (added.ok) beforeCommit(env);
  const committed = added.ok ? runGit(root, ['commit', '--quiet', '-m', subject, '-m', body], env) : added;
  if (committed.ok) return { branch, base: startCommit };

  runGit(root, ['reset', '--quiet']);
  // A commit hook may have written a changelog entry for the commit that was refused.
  const byHook = fileStatuses(root).filter(({ state, file }) => state !== '??' && !changedBefore.has(file));
  if (byHook.length > 0) runGit(root, ['checkout', '--quiet', '--', ...byHook.map(({ file }) => file)]);
  runGit(root, start ? ['switch', '--quiet', start] : ['switch', '--quiet', '--detach', startCommit]);
  runGit(root, ['branch', '--quiet', '-D', branch]);
  return { error: committed.error };
}

function brokenChecks(before, after) {
  return Object.entries(before)
    .filter(([name, check]) => check.exit === 0 && after[name]?.exit !== 0)
    .map(([name]) => `${name} (${after[name]?.tail || 'no output'})`);
}

export async function fixDependencies({
  root,
  dryRun = false,
  scan = scanDependencies,
  upgrade = upgradePackage,
  install = restoreDependencies,
  runChecks = runProjectChecks,
  beforeCommit = () => {},
  branchName = 'security/upgrade',
  now = Date.now(),
  log = console.error,
}) {
  const finish = (status, details = {}) => ({ status, exitCode: EXIT_CODES[status], accepted: [], planned: [], left: [], notChecked: [], ...details });

  if (!runGit(root, ['rev-parse', '--verify', 'HEAD']).ok) return finish('refused', { reason: 'this is not a git repository with a commit' });
  if (runGit(root, ['rev-parse', '--show-prefix']).output.trim()) return finish('refused', { reason: 'start it from the top folder of the repository' });
  const inTheWay = dryRun ? [] : changesInTheWay(root);
  if (inTheWay.length > 0) return finish('refused', { reason: `there are uncommitted changes (${inTheWay.slice(0, 5).join(', ')}); commit or stash them first` });

  const start = await scan({ root, allPackages: true });
  const { notChecked } = start;
  const serious = start.findings.filter(isSerious);
  const malicious = start.findings.filter((finding) => finding.malicious);
  if (malicious.length > 0) return finish('malicious', { malicious, notChecked });
  if (serious.length === 0) return finish(notChecked.length > 0 ? 'not-checked' : 'clean', { notChecked });

  const targets = targetsIn(start);
  const leftAfter = (current, reasons = new Map()) =>
    current.findings.filter(isSerious).map((finding) => ({ ...finding, why: whyLeft(finding, current, reasons) }));
  if (targets.length === 0) return finish('nothing-to-fix', { left: leftAfter(start), notChecked });
  if (dryRun) {
    const isTarget = (finding) => targets.some((target) => target.lockfile === finding.lockfile && target.name === finding.package);
    return finish('planned', { planned: targets, left: leftAfter(start).filter((finding) => !isTarget(finding) || finding.breaking), notChecked });
  }

  const savedBaseline = readOrNull(join(root, BASELINE_FILE));
  const lockfiles = [...new Set(targets.map(({ lockfile }) => lockfile))];
  const savedLockfiles = lockfiles.map((path) => [join(root, path), readFileSync(join(root, path))]);
  let installed = false;
  const undo = () => {
    for (const [path, content] of savedLockfiles) writeFileSync(path, content);
    putBack(join(root, BASELINE_FILE), savedBaseline);
    const again = installed ? installAll(root, lockfiles, install) : { ok: true };
    return again.ok ? {} : { notRestored: again.note };
  };
  const undoneReasons = new Map(targets.map((target) => [keyOf(target), `fixed in ${target.fixedIn}, but the upgrade was undone`]));
  const undone = (reason) => finish('undone', { reason, left: leftAfter(start, undoneReasons), notChecked, ...undo() });

  try {
    log('Running the project checks before the upgrade...');
    const checksBefore = runChecks(root).commands;
    if (!Object.values(checksBefore).some((check) => check.exit === 0)) {
      return undone('No project check passes before the upgrade, so nothing could prove that it works.');
    }

    const { accepted, reasons, after } = await upgradeLockfiles({ root, scan, start, targets, upgrade, now, log });
    if (accepted.length === 0) {
      undo();
      return finish('nothing-to-fix', { left: leftAfter(after, reasons), notChecked });
    }

    log('Installing the new versions...');
    installed = true;
    const installation = installAll(root, lockfiles, install);
    if (!installation.ok) return undone(`The new versions could not be installed: ${installation.note}`);

    log('Running the project checks again...');
    const broken = brokenChecks(checksBefore, runChecks(root).commands);
    if (broken.length > 0) return undone(`These checks passed before the upgrade and fail after it: ${broken.join('; ')}`);

    const stillThere = new Set(after.findings.map((finding) => `${finding.lockfile}|${finding.package}|${finding.id}`));
    const fixed = serious.filter((finding) => !stillThere.has(`${finding.lockfile}|${finding.package}|${finding.id}`));
    const commit = commitUpgrade({ root, now, branchName, accepted, fixed, beforeCommit });
    if (commit.error) return undone(`The commit was refused: ${commit.error}`);
    const provenBy = Object.keys(checksBefore).filter((name) => checksBefore[name].exit === 0);
    const notProvenBy = Object.keys(checksBefore).filter((name) => checksBefore[name].exit !== 0);
    return finish('fixed', { ...commit, accepted, fixed, provenBy, notProvenBy, left: leftAfter(after, reasons), notChecked });
  } catch (error) {
    return undone(`Unexpected error: ${error.message}`);
  }
}

const HEADLINES = {
  clean: () => 'No known high or critical vulnerability.',
  planned: () => 'Dry run: nothing was changed.',
  fixed: ({ branch, fixed }) => `Fixed ${fixed.length} high or critical findings. The commit is on ${branch}, which is checked out now. Nothing was pushed.`,
  'nothing-to-fix': () => 'High or critical findings are left, and none could be fixed automatically. Nothing was changed.',
  undone: ({ reason }) => `Not fixed, and everything was put back. ${reason}`,
  refused: ({ reason }) => `Refused to start: ${reason}.`,
  'not-checked': () => 'The project could not be checked, so this is not a clean result.',
  malicious: () => 'MALICIOUS package found. Do not install, build or run this project. Remove the package, and replace secrets that were on a machine that installed it.',
};

export function formatResult(result) {
  const lines = [HEADLINES[result.status](result)];
  const section = (title, items, format) => {
    if (items?.length > 0) lines.push(title, ...items.map((item) => `  ${format(item)}`));
  };
  section('Known malicious:', result.malicious, (finding) => `${finding.package}@${finding.version}  ${finding.id}  [${finding.lockfile}]`);
  section('Would upgrade:', result.planned, (target) => `${target.name}@${target.version} to at least ${target.fixedIn}  [${target.lockfile}]`);
  section('Upgraded:', result.accepted, ({ name, from, to, lockfile }) => `${name} ${from} -> ${to}  [${lockfile}]`);
  if (result.provenBy) lines.push(`Checks that passed before and after: ${result.provenBy.join(', ')}.`);
  if (result.notProvenBy?.length > 0) lines.push(`Checks that already failed before, so they prove nothing: ${result.notProvenBy.join(', ')}.`);
  section('Left:', result.left, (finding) => `${finding.severity}  ${finding.package}@${finding.version}  ${finding.id}  ${finding.why}`);
  section('NOT CHECKED:', result.notChecked, ({ path, reason }) => `${path}: ${reason}`);
  if (result.notRestored) lines.push(`WARNING: the old versions could not be installed again: ${result.notRestored}. Install the dependencies yourself.`);
  return lines.join('\n');
}

function parseArguments(args) {
  const options = { root: process.cwd(), dryRun: false, json: false };
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--dry-run') options.dryRun = true;
    else if (argument === '--json') options.json = true;
    else if (argument === '--root' && args[index + 1]) options.root = args[(index += 1)];
    else throw new Error(`Unknown or incomplete argument: ${argument}`);
  }
  return options;
}

async function main() {
  try {
    const { root, dryRun, json } = parseArguments(process.argv.slice(2));
    const result = await fixDependencies({ root: resolve(root), dryRun });
    console.log(json ? JSON.stringify(result, null, 2) : formatResult(result));
    process.exitCode = result.exitCode;
  } catch (error) {
    console.error(`Security fix: ${error.message}`);
    process.exitCode = 2;
  }
}

function startedDirectly() {
  try {
    return realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (process.argv[1] && startedDirectly()) await main();

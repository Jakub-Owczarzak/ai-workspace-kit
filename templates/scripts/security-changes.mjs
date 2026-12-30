#!/usr/bin/env node
// Looks at the packages that uncommitted work adds: compares each changed lockfile with the last commit and reports the
// known vulnerabilities that were not there before. The factory runs it after every builder and fixer.
//
// Usage: node scripts/security-changes.mjs [--root <dir>] [--json]
// Exit code: 0 nothing new, or it could not be checked (the text says so); 1 a new high or critical finding, or changed
//            scanner settings; 3 a known malicious package.
//
// osv-scanner.toml can hide findings. Only the committed one counts here, so uncommitted work cannot hide its own.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { FAILING, scanDependencies } from './security-scan.mjs';
import { detectStack } from './security-stack.mjs';

const SETTINGS_FILE = 'osv-scanner.toml';
const EXIT_CODES = { ok: 0, fix: 1, malicious: 3 };

function runGit(root, args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  return result.status === 0 ? result.stdout : null;
}

function changedFiles(root) {
  const output = runGit(root, ['status', '--porcelain', '-z', '--untracked-files=all', '--no-renames']);
  if (output === null) throw new Error('git could not say what changed');
  return output.split('\0').filter(Boolean).map((entry) => entry.slice(3));
}

const committed = (root, path) => runGit(root, ['show', `HEAD:./${path}`]);

function writeTo(folder, path, content) {
  mkdirSync(dirname(join(folder, path)), { recursive: true });
  writeFileSync(join(folder, path), content);
}

/** Puts the last commit's lockfiles and scanner settings into `folder`, which is outside the project. */
function writeCommittedState(root, lockfiles, folder) {
  for (const { path } of lockfiles) {
    const lockfile = committed(root, path);
    if (lockfile !== null) writeTo(join(folder, 'project'), path, lockfile);
    const settings = committed(root, posix.join(posix.dirname(path), SETTINGS_FILE));
    writeTo(join(folder, 'settings'), posix.join(posix.dirname(path), SETTINGS_FILE), settings ?? '');
  }
}

const describe = ({ severity, package: name, version, id, fixedIn, lockfile }) =>
  `- ${severity} ${name}@${version} ${id}: ${fixedIn ? `fixed in ${fixedIn}` : 'no fixed version yet'} [${lockfile}]`;

function textOf({ malicious, findings, settings, notChecked }) {
  const parts = [];
  if (malicious.length > 0) {
    parts.push(
      `MALICIOUS package added:\n${malicious.map((finding) => `- ${finding.package}@${finding.version} ${finding.id} [${finding.lockfile}]`).join('\n')}\n` +
        'Do not install, build or run this project. Its install script may have run already, so treat secrets on this machine as leaked.',
    );
  }
  if (findings.length > 0) {
    parts.push(
      `The change adds packages with known vulnerabilities:\n${findings.map(describe).join('\n')}\n` +
        'Use a version without them, or do without the package. If the plan needs exactly this package and no safe version exists, end your handoff with "Status: blocked:" and that question.',
    );
  }
  if (settings.length > 0) {
    parts.push(`${settings.join(', ')} was changed. That file hides findings from the security scan, so only the owner changes it. Put it back as it was in the last commit, or delete it if it was not there.`);
  }
  if (notChecked.length > 0) parts.push(`NOT CHECKED:\n${notChecked.map(({ path, reason }) => `- ${path}: ${reason}`).join('\n')}`);
  return parts.join('\n\n') || 'No new known vulnerability in the changed packages.';
}

/** `skip` lists files that were uncommitted before the work began. Returns { kind: ok, fix or malicious, text, ... }. */
export async function checkChangedPackages({ root, skip = [], scan = scanDependencies }) {
  const finish = (details) => {
    const result = { malicious: [], findings: [], settings: [], notChecked: [], ...details };
    const needsFix = result.findings.length > 0 || result.settings.length > 0;
    const kind = result.malicious.length > 0 ? 'malicious' : needsFix ? 'fix' : 'ok';
    return { ...result, kind, exitCode: EXIT_CODES[kind], text: textOf(result) };
  };

  const changed = new Set(changedFiles(root).filter((path) => !skip.includes(path)));
  const settings = [...changed].filter((path) => posix.basename(path) === SETTINGS_FILE);
  const stack = detectStack(root);
  const only = stack.lockfiles.map(({ path }) => path).filter((path) => changed.has(path));
  const newlyUnlocked = stack.unlocked.filter((path) => changed.has(path));
  const withoutLockfile = newlyUnlocked.map((path) => ({ path, reason: 'no lockfile, so the installed versions are unknown' }));
  if (only.length === 0) return finish({ settings, notChecked: withoutLockfile });

  const folder = mkdtempSync(join(tmpdir(), 'wk-security-'));
  try {
    writeCommittedState(root, stack.lockfiles, folder);
    const settingsFor = (path) => join(folder, 'settings', posix.dirname(path), SETTINGS_FILE);
    const now = await scan({ root, only, settingsFor });
    const serious = now.findings.filter((finding) => FAILING.has(finding.severity));
    const known = new Set();
    if (serious.length > 0) {
      const before = await scan({ root: join(folder, 'project'), only, settingsFor });
      for (const finding of before.findings) known.add(`${finding.lockfile}|${finding.package}|${finding.id}`);
    }
    const added = serious.filter((finding) => !known.has(`${finding.lockfile}|${finding.package}|${finding.id}`));
    return finish({
      settings,
      malicious: added.filter((finding) => finding.malicious),
      findings: added.filter((finding) => !finding.malicious),
      notChecked: [...withoutLockfile, ...now.notChecked.filter(({ path }) => only.includes(path))],
    });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const rootIndex = args.indexOf('--root');
  const root = resolve(rootIndex >= 0 ? args[rootIndex + 1] : '.');
  try {
    const result = await checkChangedPackages({ root });
    console.log(args.includes('--json') ? JSON.stringify(result, null, 2) : result.text);
    process.exitCode = result.exitCode;
  } catch (error) {
    console.log(`NOT CHECKED:\n- the changed packages: ${error.message}`);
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

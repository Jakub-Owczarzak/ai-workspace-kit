// Upgrades one package in one lockfile, without installing anything and without running install scripts.
// Versions younger than MINIMUM_AGE_DAYS are never taken: a hijacked release is often found and removed within days.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export const MINIMUM_AGE_DAYS = 3;

const DAY_MS = 24 * 60 * 60 * 1000;
const UPGRADE_TIMEOUT_MS = 3 * 60 * 1000;
// pnpm ignores the age limit silently before this version.
const FIRST_PNPM_WITH_AGE_LIMIT = [10, 16];
// Names and versions come from a lockfile, and npm and pnpm need a shell on Windows. Nothing else may reach it.
const SAFE_NAME = /^(?:@[a-z0-9~][\w.~-]*\/)?[a-z0-9_][\w.~-]*$/i;
const SAFE_VERSION = /^\d[\w.+!-]*$/;
const EXCLUDE_NEWER = /^exclude-newer = .*\r?\n/m;

function runProgram(program, args, cwd) {
  return spawnSync(program, args, {
    cwd,
    encoding: 'utf8',
    // npm and pnpm are .cmd files on Windows. uv is a real program, and its version ranges hold < and >.
    shell: process.platform === 'win32' && program !== 'uv',
    timeout: UPGRADE_TIMEOUT_MS,
    windowsHide: true,
  });
}

function newestAllowed(now) {
  return new Date(now - MINIMUM_AGE_DAYS * DAY_MS).toISOString().replace(/\.\d+Z$/, 'Z');
}

function upgradeWithNpm({ name, folder, now, run }) {
  const flags = ['--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund', `--before=${newestAllowed(now)}`];
  return run('npm', ['update', name, ...flags], folder);
}

function upgradeWithPnpm({ name, folder, run }) {
  const version = run('pnpm', ['--version'], folder);
  if (version.status !== 0) return version;
  const [major, minor] = version.stdout.trim().split('.').map(Number);
  const [firstMajor, firstMinor] = FIRST_PNPM_WITH_AGE_LIMIT;
  if (major < firstMajor || (major === firstMajor && minor < firstMinor)) {
    return { status: 1, stderr: `pnpm ${version.stdout.trim()} cannot skip very new versions; it needs ${firstMajor}.${firstMinor} or later` };
  }
  const age = `--config.minimumReleaseAge=${MINIMUM_AGE_DAYS * 24 * 60}`;
  return run('pnpm', ['update', name, '--depth', 'Infinity', '--no-save', '--lockfile-only', '--ignore-scripts', age], folder);
}

function belowNextBreakingVersion(version) {
  const [major, minor = 0] = version.split('.').map((part) => Number.parseInt(part, 10));
  return major > 0 ? `<${major + 1}` : `<0.${minor + 1}`;
}

function upgradeWithUv({ name, version, fixedIn, lockfilePath, folder, now, run }) {
  // Without an upper limit, uv takes the newest version the project allows, also a new major one.
  const wanted = `${name}>=${fixedIn},${belowNextBreakingVersion(version)}`;
  const hasOwnLimit = EXCLUDE_NEWER.test(readFileSync(lockfilePath, 'utf8'));
  const result = run('uv', ['lock', '--upgrade-package', wanted, ...(hasOwnLimit ? [] : ['--exclude-newer', newestAllowed(now)])], folder);
  if (result.status !== 0 || hasOwnLimit) return result;

  // uv writes the limit into the lockfile, where it would hold back every later upgrade.
  const lock = readFileSync(lockfilePath, 'utf8');
  writeFileSync(lockfilePath, lock.replace(EXCLUDE_NEWER, '').replace(/^\[options\]\r?\n\r?\n/m, ''));
  return run('uv', ['lock', '--check'], folder);
}

const UPGRADERS = { npm: upgradeWithNpm, pnpm: upgradeWithPnpm, uv: upgradeWithUv };

export function canUpgrade(manager) {
  return Object.hasOwn(UPGRADERS, manager);
}

/** `lockfile` is { path, manager }. Returns { ok, reason }. The caller checks what really changed. */
export function upgradePackage({ root, lockfile, name, version, fixedIn, now = Date.now(), run = runProgram }) {
  if (!SAFE_NAME.test(name) || !SAFE_VERSION.test(version) || !SAFE_VERSION.test(fixedIn)) {
    return { ok: false, reason: 'its name or version has unexpected characters' };
  }
  const lockfilePath = join(root, lockfile.path);
  const folder = dirname(lockfilePath);
  const result = UPGRADERS[lockfile.manager]({ name, version, fixedIn, lockfilePath, folder, now, run });
  if (result.status === 0) return { ok: true };
  const output = `${result.stderr ?? ''}`.trim() || `${result.stdout ?? ''}`.trim() || result.error?.message || 'no output';
  return { ok: false, reason: `${lockfile.manager} could not update ${basename(lockfile.path)}: ${output.split(/\r?\n/)[0].slice(0, 200)}` };
}

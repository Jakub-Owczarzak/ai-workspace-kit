#!/usr/bin/env node
// Looks for packages with known vulnerabilities, and for known malicious packages, in the project's lockfiles.
//
// Usage: node scripts/security-scan.mjs [--root <dir>] [--json] [--offline]
// Exit code: 0 no high or critical finding, 1 at least one, 2 something could not be checked.
// A project with both a high finding and an unchecked part exits 1 and lists both.
//
// It uses OSV-Scanner (see security-tools.mjs) and changes nothing in the project. Package names and versions are sent
// to OSV.dev; no source code is. With --offline nothing about the project is sent: the scanner downloads the databases
// and compares on this machine.
//
// Advisory texts are left out on purpose. Anybody can write one, and agents read this report.
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { detectStack } from './security-stack.mjs';
import { cacheRoot, ensureTool, TOOLS } from './security-tools.mjs';

const SCAN_TIMEOUT_MS = 5 * 60 * 1000;
const NO_PACKAGES_FOUND = 128;
const SEVERITIES = ['critical', 'high', 'moderate', 'low', 'unknown'];
/** The severities that make a scan fail. */
export const FAILING = new Set(['critical', 'high']);

function parseVersion(version) {
  const [text] = version.replace(/^v/, '').split('+');
  const core = /^\d+(?:\.\d+)*/.exec(text)?.[0] ?? '0';
  return { numbers: core.split('.').map(Number), suffix: text.slice(core.length) };
}

export function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  for (let index = 0; index < Math.max(a.numbers.length, b.numbers.length); index += 1) {
    const difference = (a.numbers[index] ?? 0) - (b.numbers[index] ?? 0);
    if (difference !== 0) return difference;
  }
  // The only suffix that comes after a release is Python's ".post".
  const rank = ({ suffix }) => (suffix === '' ? 1 : suffix.startsWith('.post') ? 2 : 0);
  return rank(a) - rank(b) || a.suffix.localeCompare(b.suffix, 'en', { numeric: true });
}

export function isBreaking(from, to) {
  const [fromMajor, fromMinor = 0] = parseVersion(from).numbers;
  const [toMajor, toMinor = 0] = parseVersion(to).numbers;
  return fromMajor !== toMajor || (fromMajor === 0 && fromMinor !== toMinor);
}

function samePackage(left, right) {
  // PyPI treats "Foo_Bar" and "foo-bar" as one package. In npm those are two.
  const normalize = ({ name, ecosystem }) => (ecosystem === 'PyPI' ? name.toLowerCase().replace(/[-_.]+/g, '-') : name);
  return left.ecosystem === right.ecosystem && normalize(left) === normalize(right);
}

/** The first fixed version in the range that holds the installed version, or null when there is no fix. */
function fixFor(vulnerability, installed) {
  const fixes = (vulnerability.affected ?? [])
    .filter((affected) => affected.package && samePackage(affected.package, installed))
    .flatMap((affected) => affected.ranges ?? [])
    .filter((range) => range.type !== 'GIT')
    .flatMap(({ events }) =>
      events.flatMap((event, index) => {
        const introduced = events[index - 1]?.introduced;
        return event.fixed && introduced !== undefined && compareVersions(introduced, installed.version) <= 0 ? [event.fixed] : [];
      }),
    )
    .filter((fixed) => compareVersions(fixed, installed.version) > 0);
  return fixes.sort(compareVersions)[0] ?? null;
}

function severityOf(group, vulnerabilities, malicious) {
  if (malicious) return 'critical';
  const score = Number.parseFloat(group.max_severity);
  if (score >= 9) return 'critical';
  if (score >= 7) return 'high';
  if (score >= 4) return 'moderate';
  if (score > 0) return 'low';
  const ratings = vulnerabilities.map(({ database_specific: details }) => String(details?.severity ?? '').toLowerCase());
  return SEVERITIES.find((severity) => ratings.includes(severity)) ?? 'unknown';
}

function findingsOf(entry, lockfile) {
  const { name, version, ecosystem } = entry.package;
  // One group is one problem, even when several databases describe it under their own id.
  return (entry.groups ?? []).map((group) => {
    const vulnerabilities = entry.vulnerabilities.filter(({ id }) => group.ids.includes(id));
    const malicious = group.ids.some((id) => id.startsWith('MAL-'));
    const fixes = vulnerabilities.map((vulnerability) => fixFor(vulnerability, entry.package)).filter(Boolean);
    const fixedIn = fixes.sort(compareVersions).at(-1) ?? null;
    const id = group.ids[0];
    return {
      lockfile,
      ecosystem,
      package: name,
      version,
      dev: (entry.dependency_groups ?? []).includes('dev'),
      id,
      aliases: (group.aliases ?? []).filter((alias) => alias !== id),
      severity: severityOf(group, vulnerabilities, malicious),
      malicious,
      fixedIn,
      breaking: fixedIn !== null && isBreaking(version, fixedIn),
    };
  });
}

function scannerArguments(lockfile, { offline, allPackages, settingsFor }) {
  const offlineFlags = ['--offline-vulnerabilities', '--download-offline-databases', '--no-resolve'];
  return [
    'scan',
    'source',
    '--format',
    'json',
    ...(offline ? offlineFlags : []),
    ...(allPackages ? ['--all-packages'] : []),
    ...(settingsFor ? ['--config', settingsFor(lockfile.path)] : []),
    '--lockfile',
    // The format is always named, because a file such as requirements-dev.txt is not recognised without it.
    `${lockfile.format}:${lockfile.path}`,
  ];
}

function runOsvScanner(binary, args, root) {
  return spawnSync(binary, args, {
    cwd: root,
    encoding: 'utf8',
    timeout: SCAN_TIMEOUT_MS,
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY: join(cacheRoot(), 'osv-databases') },
  });
}

function lastLine(text) {
  return (text ?? '').trim().split('\n').at(-1).trim();
}

function readScan(run, lockfile) {
  const failed = (reason) => ({ findings: [], packages: [], problem: reason });
  if (run.error) return failed(run.error.message);

  const unscannable = Number(/Filtered (\d+) local\/unscannable/.exec(run.stderr)?.[1] ?? 0);
  const gap =
    lockfile.format === 'requirements.txt' && unscannable > 0
      ? `${unscannable} ${unscannable === 1 ? 'package has' : 'packages have'} no exact version`
      : null;

  if (run.status === NO_PACKAGES_FOUND) return { findings: [], packages: [], problem: gap };
  if (run.status !== 0 && run.status !== 1) return failed(lastLine(run.stderr) || `the scanner stopped with exit code ${run.status}`);
  try {
    const { results } = JSON.parse(run.stdout);
    const entries = (results ?? []).flatMap((result) => result.packages ?? []);
    return {
      findings: entries.flatMap((entry) => findingsOf(entry, lockfile.path)),
      packages: entries.map(({ package: { name, version } }) => ({ lockfile: lockfile.path, name, version })),
      problem: gap,
    };
  } catch (error) {
    return failed(`the scanner's answer could not be read: ${error.message}`);
  }
}

function bySeverity(left, right) {
  return SEVERITIES.indexOf(left.severity) - SEVERITIES.indexOf(right.severity) || left.package.localeCompare(right.package);
}

/**
 * With `allPackages`, the result also has `packages`: every package in the lockfiles, not only those with a finding.
 * `only` limits the scan to these lockfile paths. `settingsFor(path)` names the scanner settings to use for a lockfile;
 * without it the scanner reads the osv-scanner.toml beside the lockfile.
 */
export async function scanDependencies({
  root,
  offline = false,
  allPackages = false,
  only = null,
  settingsFor = null,
  getScanner = () => ensureTool(TOOLS.osvScanner),
  runScanner = runOsvScanner,
}) {
  const stack = detectStack(root);
  const lockfiles = only ? stack.lockfiles.filter(({ path }) => only.includes(path)) : stack.lockfiles;
  const findings = [];
  const packages = [];
  const checked = [];
  const notChecked = stack.unlocked.map((path) => ({ path, reason: 'no lockfile, so the installed versions are unknown' }));
  if (!stack.hasManifest) notChecked.push({ path: '.', reason: 'no package manifest or lockfile that this scan knows' });

  if (lockfiles.length > 0) {
    try {
      const scanner = await getScanner();
      for (const lockfile of lockfiles) {
        const result = readScan(runScanner(scanner, scannerArguments(lockfile, { offline, allPackages, settingsFor }), root), lockfile);
        findings.push(...result.findings);
        packages.push(...result.packages);
        if (result.problem) notChecked.push({ path: lockfile.path, reason: result.problem });
        else checked.push(lockfile.path);
      }
    } catch (error) {
      notChecked.push(...lockfiles.map(({ path }) => ({ path, reason: error.message })));
    }
  }

  const failing = findings.some((finding) => FAILING.has(finding.severity));
  return {
    exitCode: failing ? 1 : notChecked.length > 0 ? 2 : 0,
    stack,
    checked,
    notChecked,
    findings: findings.sort(bySeverity),
    ...(allPackages ? { packages } : {}),
  };
}

function adviceFor(finding) {
  if (finding.malicious) return 'MALICIOUS package: remove it, and treat secrets on machines that installed it as leaked';
  if (!finding.fixedIn) return 'no fixed version yet';
  return `fixed in ${finding.fixedIn}${finding.breaking ? ' (may break: major change)' : ''}`;
}

function formatFinding(finding) {
  const dev = finding.dev ? ' (dev)' : '';
  return `  ${finding.severity.padEnd(8)}  ${finding.package}@${finding.version}${dev}  ${finding.id}  ${adviceFor(finding)}  [${finding.lockfile}]`;
}

export function formatReport({ findings, checked, notChecked }) {
  const lines = [];
  if (findings.length > 0) {
    const counts = SEVERITIES.map((severity) => [findings.filter((finding) => finding.severity === severity).length, severity]);
    lines.push(`Known vulnerabilities: ${counts.filter(([count]) => count > 0).map((part) => part.join(' ')).join(', ')}`);
    lines.push(...findings.map(formatFinding), '  Details: https://osv.dev/<id>');
  } else if (checked.length > 0) {
    lines.push('No known vulnerabilities in the checked files.');
  } else if (notChecked.length === 0) {
    lines.push('The project declares no packages, so there is nothing to check.');
  }
  if (checked.length > 0) lines.push(`Checked: ${checked.join(', ')}`);
  if (notChecked.length > 0) {
    lines.push('NOT CHECKED:', ...notChecked.map(({ path, reason }) => `  ${path}: ${reason}`));
  }
  return lines.join('\n');
}

export function parseArguments(args) {
  const options = { root: process.cwd(), json: false, offline: false };
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--json') options.json = true;
    else if (argument === '--offline') options.offline = true;
    else if (argument === '--root' && args[index + 1]) options.root = args[(index += 1)];
    else throw new Error(`Unknown or incomplete argument: ${argument}`);
  }
  return options;
}

async function main() {
  try {
    const { root, json, offline } = parseArguments(process.argv.slice(2));
    const result = await scanDependencies({ root: resolve(root), offline });
    console.log(json ? JSON.stringify(result, null, 2) : formatReport(result));
    process.exitCode = result.exitCode;
  } catch (error) {
    console.error(`Security scan: NOT CHECKED. ${error.message}`);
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

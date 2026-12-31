#!/usr/bin/env node
// Finds passwords, tokens and keys that uncommitted work adds, with Gitleaks. A secret that is already in the last commit
// does not count. The secret itself is never printed: only the file, the line and the kind.
//
// Usage: node scripts/security-secrets.mjs            every uncommitted change (the factory runs this)
//        node scripts/security-secrets.mjs --staged   what is about to be committed (the pre-commit hook runs this)
//        node scripts/security-secrets.mjs --all      list the secrets in the whole project, not in its git history
//        node scripts/security-secrets.mjs --history  list the secrets in every commit of every branch
//        Add --json for data.
// Exit code: 0 nothing new, or it could not be checked (the text says so), or --all, or --history; 1 a new secret, or an uncommitted
//            change to the Gitleaks settings (without --staged).
//
// Gitleaks can be told to be quiet by its settings, its ignore file and `gitleaks:allow` comments. Only committed settings
// count here and the comments are not honoured, so uncommitted work cannot hide its own secret. Gitleaks reads an ignore
// file from the folder it scans whatever its options say, so it scans copies in a temporary folder without such files.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

import { allFiles, changedFiles, copyFromDisk, exportFromCommit, exportFromIndex, hasCommit, listFiles, placeInRepository, runGit } from './security-git.mjs';
import { ensureTool, TOOLS } from './security-tools.mjs';

const SETTINGS = '.gitleaks.toml';
const IGNORE_LIST = '.gitleaksignore';
const DEFAULT_SETTINGS = '[extend]\nuseDefault = true\n';
const FOUND = 9;
const SCAN_TIMEOUT_MS = 5 * 60 * 1000;
const HISTORY_TIMEOUT_MS = 20 * 60 * 1000;
// A commit must not wait long for a download on a bad connection.
const HOOK_DOWNLOAD_TIMEOUT_MS = 60 * 1000;
const MOST_LINES = 50;

/** The kit's own list of installed files has a checksum beside each name, and a name with "secret" in it makes that look like a key. */
const isKitChecksum = ({ File, Secret }) => /(^|\/)\.claude\/workspace-kit\/manifest\.json$/.test(File.replaceAll('\\', '/')) && /^[0-9a-f]{64}$/.test(Secret);

function runGitleaks(program, args, cwd) {
  const timeout = args[0] === 'git' ? HISTORY_TIMEOUT_MS : SCAN_TIMEOUT_MS;
  return spawnSync(program, args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout, windowsHide: true });
}

/** Writes the committed settings into `folder` and returns the options for a scan of `source` in a folder beside them. */
function scanArguments(top, folder, command, source, settingsFolder) {
  writeFileSync(join(folder, 'settings.toml'), runGit(top, ['show', `HEAD:${SETTINGS}`]) ?? DEFAULT_SETTINGS);
  writeFileSync(join(folder, 'ignore'), runGit(top, ['show', `HEAD:${IGNORE_LIST}`]) ?? '');
  const options = ['--config', `${settingsFolder}/settings.toml`, '--gitleaks-ignore-path', `${settingsFolder}/ignore`, '--ignore-gitleaks-allow'];
  const output = ['--report-format', 'json', '--report-path', '-', '--exit-code', String(FOUND), '--no-banner', '--no-color', '--log-level', 'error'];
  return [command, source, ...options, ...output];
}

function parseFindings({ status, stdout, stderr, error }) {
  const problem = String(stderr ?? '').trim().split(/\r?\n/).at(-1);
  if (error || (status !== 0 && status !== FOUND)) throw new Error(`Gitleaks failed: ${error?.message ?? (problem || `exit code ${status}`)}`);
  if (problem) throw new Error(`Gitleaks could not read everything: ${problem}`);
  return (JSON.parse(stdout.trim() || '[]') ?? []).filter((finding) => !isKitChecksum(finding));
}

function textOf({ mode, findings, settings, notChecked }) {
  const parts = [];
  if (findings.length > 0) {
    const lines = findings.slice(0, MOST_LINES).map(({ file, line, rule }) => `- ${file}:${line} (${rule})`);
    if (findings.length > MOST_LINES) lines.push(`- and ${findings.length - MOST_LINES} more (--json shows all)`);
    parts.push(
      mode === 'all'
        ? `${findings.length} possible secret${findings.length === 1 ? '' : 's'} in the project:\n${lines.join('\n')}\nA real one that was pushed has leaked: revoke it, then take it out.`
        : `The change contains what looks like a secret:\n${lines.join('\n')}\n` +
            'Take it out: read the value from an environment variable, and keep it in a file that git ignores. For a test, use a value that is clearly fake. ' +
            'A gitleaks:allow comment does not count here. Only the owner accepts a false alarm: in .gitleaks.toml or .gitleaksignore, committed before the change.',
    );
  }
  if (settings.length > 0) {
    parts.push(
      mode === 'staged'
        ? `${settings.join(', ')} counts for the secret scan once it is committed.`
        : `${settings.join(', ')} was changed. That file hides findings from the secret scan, so only the owner changes it. Put it back as it was in the last commit, or delete it if it was not there.`,
    );
  }
  if (notChecked.length > 0) parts.push(`NOT CHECKED for secrets:\n${notChecked.map(({ path, reason }) => `- ${path}: ${reason}`).join('\n')}`);
  return parts.join('\n\n') || (mode === 'all' ? 'No secret found in the project.' : 'No new secret in the change.');
}

/**
 * `mode` is changes, staged or all. `skip` lists files (paths from `root`) that were uncommitted before the work began.
 * Returns { kind: ok or fix, exitCode, findings: [{ file, line, rule }], settings, notChecked, text }.
 */
export async function checkNewSecrets({ root, mode = 'changes', skip = [], getScanner = (options) => ensureTool(TOOLS.gitleaks, options), run = runGitleaks }) {
  const finish = (details) => {
    const result = { mode, findings: [], settings: [], notChecked: [], ...details };
    const isProblem = (mode !== 'all' && result.findings.length > 0) || (mode === 'changes' && result.settings.length > 0);
    return { ...result, kind: isProblem ? 'fix' : 'ok', exitCode: isProblem ? 1 : 0, text: textOf(result) };
  };

  const { top, prefix } = placeInRepository(root);
  const skipped = new Set(skip.map((path) => posix.join(prefix, path)));
  const listed = {
    changes: () => changedFiles(top),
    staged: () => listFiles(top, ['diff', '--cached', '--name-only', '--no-renames', '-z']),
    all: () => allFiles(top),
  }[mode]();
  const isSettings = (path) => path === SETTINGS || path === IGNORE_LIST;
  const settings = mode === 'all' ? [] : listed.filter((path) => isSettings(path) && !skipped.has(path));
  const paths = [...new Set(listed)].filter((path) => !isSettings(path) && !skipped.has(path));
  if (paths.length === 0) return finish({ settings });

  const folder = mkdtempSync(join(tmpdir(), 'wk-secrets-'));
  try {
    const program = await getScanner(mode === 'staged' ? { timeoutMs: HOOK_DOWNLOAD_TIMEOUT_MS } : {});
    const scanOptions = scanArguments(top, folder, 'dir', '.', '..');
    const scan = (name) => parseFindings(run(program, scanOptions, join(folder, name)));

    let notChecked = [];
    if (mode === 'staged') {
      const present = new Set(listFiles(top, ['ls-files', '--cached', '-z']));
      exportFromIndex(top, paths.filter((path) => present.has(path)), join(folder, 'now'));
    } else notChecked = copyFromDisk(top, paths, join(folder, 'now'));
    const now = scan('now');

    const known = new Set();
    if (now.length > 0 && mode !== 'all') {
      // During a merge, what the other branch brings is already committed there.
      for (const commit of ['HEAD', 'MERGE_HEAD'].filter((name) => hasCommit(top, name))) {
        exportFromCommit(top, commit, paths, join(folder, commit), join(folder, `${commit}.index`));
        for (const { Secret } of scan(commit)) known.add(Secret);
      }
    }
    const findings = now
      .filter(({ Secret }) => !known.has(Secret))
      .map(({ File, StartLine, RuleID }) => ({ file: File.replaceAll('\\', '/'), line: StartLine, rule: RuleID }))
      .sort((one, other) => one.file.localeCompare(other.file) || one.line - other.line);
    return finish({ settings, findings, notChecked });
  } catch (error) {
    return finish({ settings, notChecked: [{ path: mode === 'all' ? 'the project' : 'the change', reason: error.message }] });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

function historyText({ findings, notChecked }) {
  const parts = [];
  if (findings.length > 0) {
    const lines = findings.slice(0, MOST_LINES).map(({ file, line, rule, commit }) => `- ${file}:${line} in ${commit} (${rule})`);
    if (findings.length > MOST_LINES) lines.push(`- and ${findings.length - MOST_LINES} more (--json shows all)`);
    parts.push(
      `${findings.length} possible secret${findings.length === 1 ? '' : 's'} in the git history:\n${lines.join('\n')}\n` +
        'Everyone with a copy of the repository can read old commits. Revoke a real one where it was made: taking it out of the files does not help.',
    );
  }
  if (notChecked.length > 0) parts.push(`NOT CHECKED for secrets:\n${notChecked.map(({ path, reason }) => `- ${path}: ${reason}`).join('\n')}`);
  return parts.join('\n\n') || 'No secret found in the git history.';
}

/**
 * Looks for secrets in every commit of every branch and tag of this copy. A secret is listed once for each file, whatever
 * the number of commits that hold it. Returns { exitCode: 0, findings: [{ file, line, rule, commit }], notChecked, text }.
 */
export async function checkHistorySecrets({ root, getScanner = (options) => ensureTool(TOOLS.gitleaks, options), run = runGitleaks }) {
  const { top } = placeInRepository(root);
  const finish = ({ findings = [], reasons = [] }) => {
    const notChecked = reasons.map((reason) => ({ path: 'the git history', reason }));
    return { mode: 'history', exitCode: 0, findings, notChecked, text: historyText({ findings, notChecked }) };
  };
  if (!hasCommit(top)) return finish({ reasons: ['there is no commit yet'] });
  const isShallow = runGit(top, ['rev-parse', '--is-shallow-repository'])?.trim() === 'true';
  if (isShallow) return finish({ reasons: ['this copy holds only the newest commits; run git fetch --unshallow first'] });

  const folder = mkdtempSync(join(tmpdir(), 'wk-secrets-'));
  try {
    const program = await getScanner({});
    // A mirror without files, so that an uncommitted ignore file cannot hide anything. It shares the objects, so it is quick.
    if (runGit(folder, ['clone', '--quiet', '--mirror', '--shared', top, 'history']) === null) throw new Error('git could not read out the history');
    const args = scanArguments(top, folder, 'git', 'history', '.');
    const unique = new Map();
    for (const { File, StartLine, RuleID, Secret, Commit } of parseFindings(run(program, [...args, '--log-opts=--all'], folder))) {
      const finding = { file: File.replaceAll('\\', '/'), line: StartLine, rule: RuleID, commit: Commit.slice(0, 10) };
      // Gitleaks lists the newest commit first, so the last one is where the secret came in.
      unique.set(`${finding.file}|${Secret}`, finding);
    }
    return finish({ findings: [...unique.values()].sort((one, other) => one.file.localeCompare(other.file) || one.line - other.line) });
  } catch (error) {
    return finish({ reasons: [error.message] });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const mode = args.includes('--all') ? 'all' : args.includes('--staged') ? 'staged' : 'changes';
  try {
    const root = process.cwd();
    const result = args.includes('--history') ? await checkHistorySecrets({ root }) : await checkNewSecrets({ root, mode });
    if (args.includes('--json')) console.log(JSON.stringify(result, null, 2));
    // In a commit, silence means there is nothing to say.
    else if (mode !== 'staged' || args.includes('--history') || result.findings.length + result.settings.length + result.notChecked.length > 0) console.log(result.text);
    process.exitCode = result.exitCode;
  } catch (error) {
    console.log(`NOT CHECKED for secrets:\n- ${error.message}`);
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

#!/usr/bin/env node
// Finds passwords, tokens and keys that uncommitted work adds, with Gitleaks. A secret that is already in the last commit
// does not count. The secret itself is never printed: only the file, the line and the kind.
//
// Usage: node scripts/security-secrets.mjs            every uncommitted change (the factory runs this)
//        node scripts/security-secrets.mjs --staged   what is about to be committed (the pre-commit hook runs this)
//        node scripts/security-secrets.mjs --all      list the secrets in the whole project, not in its git history
//        Add --json for data.
// Exit code: 0 nothing new, or it could not be checked (the text says so), or --all; 1 a new secret, or an uncommitted
//            change to the Gitleaks settings (without --staged).
//
// Gitleaks can be told to be quiet by its settings, its ignore file and `gitleaks:allow` comments. Only committed settings
// count here and the comments are not honoured, so uncommitted work cannot hide its own secret. Gitleaks reads an ignore
// file from the folder it scans whatever its options say, so it scans copies in a temporary folder without such files.
import { spawnSync } from 'node:child_process';
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

import { changedFiles, hasCommit, listFiles, runGit } from './security-git.mjs';
import { ensureTool, TOOLS } from './security-tools.mjs';

const SETTINGS = '.gitleaks.toml';
const IGNORE_LIST = '.gitleaksignore';
const DEFAULT_SETTINGS = '[extend]\nuseDefault = true\n';
const FOUND = 9;
const SCAN_TIMEOUT_MS = 5 * 60 * 1000;
// A commit must not wait long for a download on a bad connection.
const HOOK_DOWNLOAD_TIMEOUT_MS = 60 * 1000;
const MOST_LINES = 50;

function runGitleaks(program, args, cwd) {
  return spawnSync(program, args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: SCAN_TIMEOUT_MS, windowsHide: true });
}

/** Writes files as git stores them (from `env`'s index) into `folder`. */
function exportFromIndex(top, paths, folder, env) {
  mkdirSync(folder, { recursive: true });
  // No download of large files from an LFS server: their pointer holds no secret.
  const settings = ['-c', 'core.longpaths=true', '-c', 'filter.lfs.smudge=', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false'];
  const prefix = `--prefix=${folder.replaceAll('\\', '/')}/`;
  const written = runGit(top, [...settings, 'checkout-index', '-f', '-z', '--stdin', prefix], { env, input: paths.join('\0') });
  if (written === null) throw new Error('git could not write out the files to check');
}

/** Copies files from the working tree into `folder`. Returns the ones that could not be read. */
function copyFromDisk(top, paths, folder) {
  mkdirSync(folder, { recursive: true });
  const unreadable = [];
  for (const path of paths) {
    try {
      if (!lstatSync(join(top, path)).isFile()) continue;
      mkdirSync(dirname(join(folder, path)), { recursive: true });
      copyFileSync(join(top, path), join(folder, path));
    } catch (error) {
      if (error.code !== 'ENOENT') unreadable.push({ path, reason: error.code ?? error.message });
    }
  }
  return unreadable;
}

/** The files of a commit, through an index of our own, so the project's index is not touched. */
function exportFromCommit(top, commit, paths, folder, index) {
  const env = { ...process.env, GIT_INDEX_FILE: index };
  if (runGit(top, ['read-tree', commit], { env }) === null) throw new Error(`git could not read ${commit}`);
  const present = new Set(listFiles(top, ['ls-files', '--cached', '-z'], { env }));
  exportFromIndex(top, paths.filter((path) => present.has(path)), folder, env);
}

function parseFindings({ status, stdout, stderr, error }) {
  const problem = String(stderr ?? '').trim().split(/\r?\n/).at(-1);
  if (error || (status !== 0 && status !== FOUND)) throw new Error(`Gitleaks failed: ${error?.message ?? (problem || `exit code ${status}`)}`);
  if (problem) throw new Error(`Gitleaks could not read everything: ${problem}`);
  return JSON.parse(stdout.trim() || '[]') ?? [];
}

function textOf({ mode, findings, settings, notChecked }) {
  const parts = [];
  if (findings.length > 0) {
    const lines = findings.slice(0, MOST_LINES).map(({ file, line, rule }) => `- ${file}:${line} (${rule})`);
    if (findings.length > MOST_LINES) lines.push(`- and ${findings.length - MOST_LINES} more (--json shows all)`);
    parts.push(
      mode === 'all'
        ? `${findings.length} possible secrets in the project:\n${lines.join('\n')}\nA real one that was pushed has leaked: revoke it, then take it out.`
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

  const place = runGit(root, ['rev-parse', '--show-toplevel', '--show-prefix']);
  if (place === null) throw new Error('this is not a git repository');
  const [top, prefix = ''] = place.split(/\r?\n/);
  const skipped = new Set(skip.map((path) => posix.join(prefix, path)));
  const listed = {
    changes: () => changedFiles(top),
    staged: () => listFiles(top, ['diff', '--cached', '--name-only', '--no-renames', '-z']),
    all: () => listFiles(top, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']),
  }[mode]();
  const isSettings = (path) => path === SETTINGS || path === IGNORE_LIST;
  const settings = mode === 'all' ? [] : listed.filter((path) => isSettings(path) && !skipped.has(path));
  const paths = [...new Set(listed)].filter((path) => !isSettings(path) && !skipped.has(path));
  if (paths.length === 0) return finish({ settings });

  const folder = mkdtempSync(join(tmpdir(), 'wk-secrets-'));
  try {
    const program = await getScanner(mode === 'staged' ? { timeoutMs: HOOK_DOWNLOAD_TIMEOUT_MS } : {});
    writeFileSync(join(folder, 'settings.toml'), runGit(top, ['show', `HEAD:${SETTINGS}`]) ?? DEFAULT_SETTINGS);
    writeFileSync(join(folder, 'ignore'), runGit(top, ['show', `HEAD:${IGNORE_LIST}`]) ?? '');
    const scan = (name) => {
      const options = ['--config', '../settings.toml', '--gitleaks-ignore-path', '../ignore', '--ignore-gitleaks-allow'];
      const output = ['--report-format', 'json', '--report-path', '-', '--exit-code', String(FOUND), '--no-banner', '--no-color', '--log-level', 'error'];
      return parseFindings(run(program, ['dir', '.', ...options, ...output], join(folder, name)));
    };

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

async function main() {
  const args = process.argv.slice(2);
  const mode = args.includes('--all') ? 'all' : args.includes('--staged') ? 'staged' : 'changes';
  try {
    const result = await checkNewSecrets({ root: process.cwd(), mode });
    if (args.includes('--json')) console.log(JSON.stringify(result, null, 2));
    // In a commit, silence means there is nothing to say.
    else if (mode !== 'staged' || result.findings.length + result.settings.length + result.notChecked.length > 0) console.log(result.text);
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

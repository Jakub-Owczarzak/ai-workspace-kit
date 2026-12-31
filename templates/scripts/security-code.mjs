#!/usr/bin/env node
// Looks for dangerous code that uncommitted work adds: Opengrep with the kit's own rules for JavaScript and TypeScript,
// Bandit (through uv) for Python, zizmor (through uv) for GitHub workflows. Code that is already in the last commit does not count, and test files are left out.
// A finding is a reason to look, not proof.
//
// Usage: node scripts/security-code.mjs              every uncommitted change
//        node scripts/security-code.mjs --ask-once   the same, but a rule that failed for a file before, since the last
//                                                    commit, no longer fails the check (the interactive factory runs this)
//        node scripts/security-code.mjs --all        list the findings of the whole project
//        Add --json for data.
// Exit code: 0 nothing new, or it could not be checked (the text says so), or --all; 1 a new finding.
//
// The scanners see copies in a temporary folder that hold source files only, so no settings or ignore file of the project
// reaches them, and nosemgrep, nosec and zizmor comments are not honoured: a change cannot hide its own finding.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, posix, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CODE_RULES } from './security-code-rules.mjs';
import { allFiles, changedFiles, copyFromDisk, exportFromCommit, hasCommit, placeInRepository, runGit } from './security-git.mjs';
import { ensureTool, TOOLS } from './security-tools.mjs';

const BANDIT = 'bandit==1.9.4';
const ZIZMOR = 'zizmor==1.33.1';
// Neither they nor the packages they bring may be newer than this day.
const PACKAGES_UNTIL = '2026-12-20';
const SCAN_TIMEOUT_MS = 10 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;
const MOST_LINES = 50;
const ASKED_FILE = '.claude/factory/code-asked.json';

const SCRIPT = /^\.([cm]?[jt]s|[jt]sx)$/;
const PYTHON = /^\.pyw?$/;
const NO_SCANNER = { '.cs': 'C#', '.go': 'Go', '.java': 'Java', '.kt': 'Kotlin', '.rb': 'Ruby', '.php': 'PHP', '.rs': 'Rust', '.swift': 'Swift', '.dart': 'Dart', '.c': 'C', '.cpp': 'C++', '.vue': 'Vue', '.svelte': 'Svelte' };
const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$|(^|\/)action\.ya?ml$/;
const TEST_FILE = /(^|\/)(tests?|__tests__|__mocks__|e2e)\/|\.(test|spec)\.[a-z]+$|(^|\/)(test_[^/]*|[^/]*_test|conftest)\.py$/i;

const slashes = (path) => path.replaceAll('\\', '/').replace(/^\.\//, '');

function runProgram(program, args, cwd) {
  return spawnSync(program, args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: SCAN_TIMEOUT_MS, windowsHide: true });
}

function parseReport(name, { status, stdout, stderr, error }, goodExits) {
  if (error || !goodExits.includes(status)) {
    const lastLine = String(stderr || stdout || '').trim().split(/\r?\n/).at(-1);
    throw new Error(`${name} failed: ${error?.message ?? (lastLine || `exit code ${status}`)}`);
  }
  return JSON.parse(stdout);
}

/** Both scanners return { findings: [{ file, line, end, rule, message }], notChecked: [{ path, reason }] }. */
function runOpengrep(program, folder, files, run) {
  writeFileSync(join(folder, '..', 'rules.json'), JSON.stringify({ rules: CODE_RULES }));
  // Without an ignore file of its own, Opengrep leaves some folders out.
  writeFileSync(join(folder, '.semgrepignore'), '');
  const report = parseReport('Opengrep', run(program, ['scan', '--json', '--quiet', '--disable-nosem', '--no-git-ignore', '--config', '../rules.json', '.'], folder), [0, 1]);
  const scanned = new Set(report.paths.scanned.map(slashes));
  const problems = new Map(files.filter((file) => !scanned.has(file)).map((path) => [path, 'Opengrep left it out (too large, or not readable as text)']));
  for (const error of report.errors) problems.set(slashes(error.path ?? 'the JavaScript and TypeScript files'), String(error.message ?? 'Opengrep reported an error').split('\n')[0]);
  return {
    findings: report.results.map(({ path, start, end, check_id: id, extra }) => ({ file: slashes(path), line: start.line, end: end.line, rule: id.split('.').at(-1), message: extra.message })),
    notChecked: [...problems].map(([path, reason]) => ({ path, reason })),
  };
}

function runUvx(name, args, folder, run) {
  const result = run('uvx', args, folder);
  if (result.error?.code === 'ENOENT') throw new Error(`uv is not installed, and ${name} runs through it (https://docs.astral.sh/uv/)`);
  return result;
}

function runBandit(folder, run) {
  const args = ['--exclude-newer', PACKAGES_UNTIL, BANDIT, '-r', '.', '-q', '-f', 'json', '--ignore-nosec', '--severity-level', 'medium', '--confidence-level', 'medium'];
  const report = parseReport('Bandit', runUvx('Bandit', args, folder, run), [0, 1]);
  return {
    findings: report.results.map((found) => ({ file: slashes(found.filename), line: found.line_number, end: found.line_range?.at(-1) ?? found.line_number, rule: `${found.test_id} ${found.test_name}`, message: found.issue_text.split('\n')[0] })),
    notChecked: report.errors.map(({ filename, reason }) => ({ path: slashes(filename), reason })),
  };
}

/** Only high-severity findings that zizmor is reasonably sure of. It looks at the files alone and asks GitHub nothing. */
function runZizmor(folder, files, run) {
  const args = ['--exclude-newer', PACKAGES_UNTIL, ZIZMOR, '--offline', '--no-config', '--no-ignores', '--no-exit-codes', '--color=never', '--min-severity=high', '--min-confidence=medium', '--format=json', '.'];
  const result = runUvx('zizmor', args, folder, run);
  // It leaves out a file it cannot read, and says so only in its log.
  const completed = new Set([...String(result.stderr).matchAll(/completed (.+)/g)].map(([, path]) => slashes(path.trim())));
  const notChecked = files.filter((path) => !completed.has(path)).map((path) => ({ path, reason: 'zizmor could not read it as a workflow or action' }));
  if (notChecked.length === files.length) return { findings: [], notChecked };
  return {
    findings: parseReport('zizmor', result, [0]).map((found) => {
      const { symbolic, concrete } = found.locations.find((location) => location.symbolic.kind === 'Primary') ?? found.locations[0];
      return { file: slashes(symbolic.key.Local.verbatim_path), line: concrete.location.start_point.row + 1, end: concrete.location.end_point.row + 1, rule: found.ident, message: `${found.desc}: ${symbolic.annotation}` };
    }),
    notChecked,
  };
}

const copiedFiles = (folder) =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => slashes(relative(folder, join(entry.parentPath ?? entry.path, entry.name))));

const inOrder = (one, other) => one.file.localeCompare(other.file) || one.line - other.line;

/** The findings that were not there before. Code that only moved, inside its file or to another one, was. */
function onlyNew(now, before) {
  const left = [...before];
  const takeOut = (matches) => (finding) => {
    const index = left.findIndex((old) => old.rule === finding.rule && old.code === finding.code && matches(old, finding));
    if (index >= 0) left.splice(index, 1);
    return index < 0;
  };
  return now.filter(takeOut((old, finding) => old.file === finding.file)).filter(takeOut(() => true));
}

const listOf = (findings) => {
  const lines = findings.slice(0, MOST_LINES).map(({ file, line, rule, message }) => `- ${file}:${line} (${rule}) ${message}`);
  if (findings.length > MOST_LINES) lines.push(`- and ${findings.length - MOST_LINES} more (--json shows all)`);
  return lines.join('\n');
};

function textOf({ mode, findings, open, notChecked }) {
  const parts = [];
  if (mode === 'all' && findings.length > 0) parts.push(`${findings.length} place${findings.length === 1 ? '' : 's'} in the project that may be dangerous:\n${listOf(findings)}`);
  if (mode !== 'all' && findings.length > 0) {
    parts.push(
      `The change contains code that may be dangerous:\n${listOf(findings)}\n` +
        'Write each one in the safe way its line names. If it is safe as it is, leave the code and say why in your handoff: a reviewer decides then. A comment does not silence it.',
    );
  }
  if (open.length > 0) parts.push(`STILL THERE after a fix was asked for, so the reviewer decides:\n${listOf(open)}`);
  if (notChecked.length > 0) parts.push(`NOT CHECKED for dangerous code:\n${notChecked.slice(0, MOST_LINES).map(({ path, reason }) => `- ${path}: ${reason}`).join('\n')}`);
  return parts.join('\n\n') || (mode === 'all' ? 'No dangerous code found in the project.' : 'No new dangerous code in the change.');
}

const askKey = ({ file, rule }) => `${file}|${rule}`;

/**
 * `mode` is changes or all. `skip` lists files (paths from `root`) that were uncommitted before the work began. `asked` is what this
 * function returned as `asked` before: those findings no longer fail the check and are listed in `open`.
 * Returns { kind: ok or fix, exitCode, findings, open, asked, notChecked, text }. What concerns a workflow has `workflow: true`.
 */
export async function checkNewCode({ root, mode = 'changes', skip = [], asked = [], getScanner = () => ensureTool(TOOLS.opengrep, { timeoutMs: DOWNLOAD_TIMEOUT_MS }), run = runProgram }) {
  const { top, prefix } = placeInRepository(root);
  const skipped = new Set(skip.map((path) => posix.join(prefix, path)));
  const listed = (mode === 'all' ? allFiles(top) : changedFiles(top)).filter((path) => !skipped.has(path) && !TEST_FILE.test(path));
  const ofKind = (kind) => [...new Set(listed)].filter((path) => kind.test(extname(path).toLowerCase()));

  const notChecked = [];
  const found = [];
  const folder = mkdtempSync(join(tmpdir(), 'wk-code-'));

  const scan = async (name, paths, scanCopies, mark = {}) => {
    if (paths.length === 0) return;
    try {
      const run = async (place, fill) => {
        const copies = join(folder, name, place, 'files');
        mkdirSync(copies, { recursive: true });
        const unreadable = fill(copies) ?? [];
        const result = await scanCopies(copies);
        const code = ({ file, line, end }) => readFileSync(join(copies, file), 'utf8').split('\n').slice(line - 1, end).join(' ').replace(/\s+/g, ' ').trim();
        return { findings: result.findings.map((finding) => ({ ...finding, code: code(finding) })).sort(inOrder), notChecked: [...unreadable, ...result.notChecked] };
      };
      const now = await run('now', (copies) => copyFromDisk(top, paths, copies));
      notChecked.push(...now.notChecked.map((entry) => ({ ...entry, ...mark })));
      const before = [];
      if (now.findings.length > 0 && mode !== 'all' && hasCommit(top)) {
        before.push(...(await run('before', (copies) => exportFromCommit(top, 'HEAD', paths, copies, join(folder, name, 'index')))).findings);
      }
      found.push(...onlyNew(now.findings, before).map((finding) => ({ ...finding, ...mark })));
    } catch (error) {
      notChecked.push({ path: `${paths.length} ${name} file${paths.length === 1 ? '' : 's'}`, reason: error.message, ...mark });
    }
  };

  try {
    await scan('JavaScript or TypeScript', ofKind(SCRIPT), async (copies) => runOpengrep(await getScanner(), copies, copiedFiles(copies), run));
    await scan('Python', ofKind(PYTHON), async (copies) => runBandit(copies, run));
    const workflows = [...new Set(listed)].filter((path) => WORKFLOW.test(path));
    await scan('GitHub workflow', workflows, async (copies) => runZizmor(copies, copiedFiles(copies), run), { workflow: true });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  const noScanner = [...new Set(listed.map((path) => NO_SCANNER[extname(path).toLowerCase()]).filter(Boolean))];
  if (noScanner.length > 0) notChecked.push({ path: `${noScanner.join(', ')} files`, reason: 'the kit has no code scanner for them' });

  const isAsked = (finding) => asked.includes(askKey(finding));
  const plain = ({ code, end, ...finding }) => finding;
  const findings = found.filter((finding) => !isAsked(finding)).map(plain).sort(inOrder);
  const open = found.filter(isAsked).map(plain).sort(inOrder);
  const kind = mode !== 'all' && findings.length > 0 ? 'fix' : 'ok';
  const result = { mode, kind, exitCode: kind === 'fix' ? 1 : 0, findings, open, asked: [...new Set([...asked, ...findings.map(askKey)])], notChecked };
  return { ...result, text: textOf(result) };
}

/** What was asked for before, since the last commit. */
function readAsked(file, commit) {
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    return saved.commit === commit ? saved.asked : [];
  } catch {
    return [];
  }
}

async function main() {
  const args = process.argv.slice(2);
  const root = process.cwd();
  const askOnce = args.includes('--ask-once');
  const askedFile = join(root, ASKED_FILE);
  try {
    const commit = runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD'])?.trim() ?? 'none';
    const result = await checkNewCode({ root, mode: args.includes('--all') ? 'all' : 'changes', asked: askOnce ? readAsked(askedFile, commit) : [] });
    if (askOnce) {
      mkdirSync(dirname(askedFile), { recursive: true });
      writeFileSync(askedFile, JSON.stringify({ commit, asked: result.asked }));
    }
    console.log(args.includes('--json') ? JSON.stringify(result, null, 2) : result.text);
    process.exitCode = result.exitCode;
  } catch (error) {
    console.log(`NOT CHECKED for dangerous code:\n- ${error.message}`);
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

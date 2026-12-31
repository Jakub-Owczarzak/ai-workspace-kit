#!/usr/bin/env node
// Runs the installed security scans in CI and says which findings fail the run. `.github/workflows/security.yaml` starts it.
//
// Usage: node scripts/security-ci.mjs         what the pull request adds: the difference between the last commit and the files
//                                             in git's index (the workflow makes the target branch the last commit)
//        node scripts/security-ci.mjs --all   the whole project
// Exit code: 1 when something fails the run. In a pull request: a new high or critical package vulnerability, a malicious
//            package, a secret, or a high-severity workflow problem. With --all: a package with a high or critical
//            vulnerability. Everything else is listed only. What could not be checked is named and does not fail the run.
import { appendFileSync, existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const MOST_LINES = 100;

/** The scan scripts beside this one. Each comes with an option of the kit, so one can be missing. */
export async function installedScans() {
  const load = async (name) => (existsSync(join(HERE, name)) ? import(`./${name}`) : null);
  const [scan, changes, secrets, code] = await Promise.all(['security-scan.mjs', 'security-changes.mjs', 'security-secrets.mjs', 'security-code.mjs'].map(load));
  return {
    allPackages: scan?.scanDependencies,
    newPackages: changes?.checkChangedPackages,
    secrets: secrets?.checkNewSecrets,
    history: secrets?.checkHistorySecrets,
    code: code?.checkNewCode,
  };
}

const packageLine = ({ severity, package: name, version, id, fixedIn, malicious, lockfile }) =>
  ({ file: lockfile, text: `${malicious ? 'MALICIOUS' : severity} ${name}@${version} ${id}: ${fixedIn ? `fixed in ${fixedIn}` : 'no fixed version yet'}` });
const secretLine = ({ file, line, rule }) => ({ file, line, text: `looks like a secret (${rule})` });
const codeLine = ({ file, line, rule, message }) => ({ file, line, text: `${message} (${rule})` });

const isSerious = ({ severity, malicious }) => malicious || severity === 'high' || severity === 'critical';

async function packages({ root, all, scans }) {
  const advice = 'Use a version without the vulnerability, or do without the package.';
  if (all) {
    const result = await scans.allPackages({ root });
    return { fails: true, advice, findings: result.findings.filter(isSerious).map(packageLine), notChecked: result.notChecked };
  }
  const result = await scans.newPackages({ root, settingsBlock: false });
  return { fails: true, advice, findings: [...result.malicious, ...result.findings].map(packageLine), notChecked: result.notChecked, settings: result.settings };
}

async function secrets({ root, all, scans }) {
  const result = await scans.secrets({ root, mode: all ? 'all' : 'staged' });
  const advice = 'It has been pushed, so a real one has leaked: revoke it first, then take it out. A false alarm is accepted in .gitleaks.toml or .gitleaksignore, merged before this change.';
  return { fails: !all, advice, findings: result.findings.map(secretLine), notChecked: result.notChecked, settings: result.settings };
}

/** The code scan looks at source files and workflows; they are two sections here, because only the second one fails the run. */
function codeSection(kind, fails, advice) {
  return async ({ scanCode }) => {
    const result = await scanCode();
    const ofKind = (entry) => Boolean(entry.workflow) === (kind === 'workflow');
    return { fails, advice, findings: result.findings.filter(ofKind).map(codeLine), notChecked: result.notChecked.filter(ofKind) };
  };
}

function sections(all) {
  return [
    { title: 'Packages', needs: all ? 'allPackages' : 'newPackages', option: 'check.security-scan', check: packages },
    { title: 'Secrets', needs: 'secrets', option: 'check.secret-scan', check: secrets },
    { title: 'Workflows', needs: 'code', option: 'check.code-scan', check: codeSection('workflow', !all, 'Correct it before the merge. For an action without a pin: use its full commit id, with the version in a comment.') },
    { title: 'Code', needs: 'code', option: 'check.code-scan', check: codeSection('source', false, 'A finding is a reason to look, not proof.') },
  ];
}

/** Returns { failed, sections: [{ title, status, findings, notChecked, settings, advice }] }. */
export async function runSecurityChecks({ root, all = false, scans }) {
  let codeResult;
  const scanCode = () => (codeResult ??= scans.code({ root, mode: all ? 'all' : 'changes' }));
  const results = [];
  for (const { title, needs, option, check } of sections(all)) {
    const empty = { title, findings: [], notChecked: [], settings: [], advice: '' };
    if (!scans[needs]) {
      results.push({ ...empty, status: 'not installed', option });
      continue;
    }
    try {
      const result = { ...empty, ...(await check({ root, all, scans, scanCode })) };
      const status = result.findings.length > 0 ? (result.fails ? 'failed' : 'warning') : result.notChecked.length > 0 ? 'not checked' : 'ok';
      results.push({ ...result, status });
    } catch (error) {
      results.push({ ...empty, status: 'not checked', notChecked: [{ path: 'everything', reason: error.message }] });
    }
  }
  return { failed: results.some(({ status }) => status === 'failed'), sections: results };
}

export const LABELS = { failed: '❌ failed', warning: '⚠️ to look at', 'not checked': '❔ NOT CHECKED', ok: '✅ nothing found', 'not installed': 'not installed' };

const place = ({ file, line }) => (line ? `${file}:${line}` : file);

function linesOf({ status, findings, notChecked, settings, advice, option }) {
  if (status === 'not installed') return [`The kit option ${option} is off.`];
  const lines = findings.slice(0, MOST_LINES).map((finding) => `- ${place(finding)}: ${finding.text}`);
  if (findings.length > MOST_LINES) lines.push(`- and ${findings.length - MOST_LINES} more`);
  if (findings.length > 0 && advice) lines.push(advice);
  if (settings.length > 0) lines.push(`${settings.join(', ')} is changed. It hides findings, and counts once it is merged: check that it hides only what it should.`);
  if (notChecked.length > 0) lines.push('NOT CHECKED:', ...notChecked.slice(0, MOST_LINES).map(({ path, reason }) => `- ${path}: ${reason}`));
  return lines;
}

/** File names and messages come from the pull request. `::` at the start of a line and `##[` are orders to the runner. */
const harmless = (text) => text.replace(/[\r\n]+/g, ' ').replaceAll('::', ': :').replaceAll('##[', '# #[');

export function consoleText({ sections: results }, all, labels = LABELS) {
  const lines = [`Security checks of ${all ? 'the whole project' : 'what the pull request adds'}`];
  for (const section of results) lines.push('', `${section.title}: ${labels[section.status]}`, ...linesOf(section));
  return lines.map(harmless).join('\n');
}

export function summaryMarkdown({ sections: results }, all) {
  const parts = [`## Security checks of ${all ? 'the whole project' : 'what this pull request adds'}`, '| Check | Result |\n|---|---|\n' + results.map(({ title, status }) => `| ${title} | ${LABELS[status]} |`).join('\n')];
  for (const section of results) {
    const lines = linesOf(section);
    // In a code block nothing in a file name is Markdown; a longer fence than any in the text keeps it closed.
    if (lines.length > 0) parts.push(`### ${section.title}\n\n~~~~~~text\n${lines.map((line) => harmless(line).replaceAll('~~~', '~ ~ ~')).join('\n')}\n~~~~~~`);
  }
  return `${parts.join('\n\n')}\n`;
}

const escapeText = (text) => text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
const escapeProperty = (text) => escapeText(text).replaceAll(':', '%3A').replaceAll(',', '%2C');

/** Marks beside the lines of the pull request. GitHub shows ten of a kind for each step. */
export function annotations({ sections: results }) {
  return results.flatMap(({ status, title, findings }) =>
    findings.slice(0, 10).map(({ file, line, text }) => `::${status === 'failed' ? 'error' : 'warning'} file=${escapeProperty(file)}${line ? `,line=${line}` : ''},title=${title}::${escapeText(text)}`),
  );
}

async function main() {
  const all = process.argv.includes('--all');
  const result = await runSecurityChecks({ root: process.cwd(), all, scans: await installedScans() });
  console.log(consoleText(result, all));
  if (process.env.GITHUB_ACTIONS === 'true') console.log(annotations(result).join('\n'));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summaryMarkdown(result, all));
  process.exitCode = result.failed ? 1 : 0;
}

function startedDirectly() {
  try {
    return realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (process.argv[1] && startedDirectly()) await main();

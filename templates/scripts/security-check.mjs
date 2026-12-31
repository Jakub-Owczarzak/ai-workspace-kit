#!/usr/bin/env node
// Checks the whole project for security problems with every scan that is installed, and gives one report. Needs no factory,
// no GitHub and no plan, and changes nothing. The /wk-security-check skill starts it and helps to fix what it finds.
//
// Usage: node scripts/security-check.mjs             packages, secrets, workflows and code of the whole project
//        node scripts/security-check.mjs --history   also looks for secrets in old commits (slow in a big repository)
//        Add --json for data.
// Exit code: 0 everything was checked and nothing was found; 1 something was found; 2 nothing was found, but not everything
//            could be checked. Package problems below high are counted in the text and do not change the exit code.
import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { consoleText, installedScans, LABELS, runSecurityChecks } from './security-ci.mjs';

const HISTORY = { title: 'Git history', findings: [], notChecked: [], settings: [], advice: '' };
const HISTORY_ADVICE = 'It is in old commits, so everyone with a copy of the repository can read it. Revoke a real one: taking it out of the files does not help.';
const SECRET_ADVICE = 'If it was ever pushed or shared, a real one has leaked: revoke it first, then take it out. A false alarm is accepted in .gitleaks.toml or .gitleaksignore, once that is committed.';
const MALICIOUS_ADVICE = 'Do not install, build or run this project. Remove the malicious package, and replace the secrets of every machine that installed it.';
const URGENCY = ['Packages', 'Secrets', 'Git history', 'Workflows', 'Code'];

const isMalicious = ({ text }) => text.startsWith('MALICIOUS');

async function historySection({ root, scans, wanted }) {
  if (!wanted) return { ...HISTORY, status: 'skipped' };
  if (!scans.history) return { ...HISTORY, status: 'not installed', option: 'check.secret-scan' };
  try {
    const { findings, notChecked } = await scans.history({ root });
    const lines = findings.map(({ file, line, rule, commit }) => ({ file, line, text: `looks like a secret (${rule}), in commit ${commit}` }));
    return { ...HISTORY, findings: lines, notChecked, advice: HISTORY_ADVICE, status: lines.length > 0 ? 'failed' : notChecked.length > 0 ? 'not checked' : 'ok' };
  } catch (error) {
    return { ...HISTORY, status: 'not checked', notChecked: [{ path: 'the git history', reason: error.message }] };
  }
}

/** A malicious package is the most urgent, then a secret; the rest follows the order of URGENCY. */
function byUrgency(sections) {
  const rank = ({ title, findings }) => (title === 'Packages' ? (findings.some(isMalicious) ? -1 : 2.5) : URGENCY.indexOf(title));
  return [...sections].sort((one, other) => rank(one) - rank(other));
}

/** Returns { status: clean, found or not-checked, exitCode, sections, canFixPackages }. */
export async function checkProject({ root, scans, history = false, canFixPackages = false }) {
  let below = [];
  const allPackages = scans.allPackages && (async (options) => {
    const result = await scans.allPackages(options);
    below = result.findings.filter(({ severity, malicious }) => !malicious && severity !== 'high' && severity !== 'critical');
    return result;
  });
  const { sections } = await runSecurityChecks({ root, all: true, scans: { ...scans, allPackages } });
  for (const section of sections) {
    if (section.title === 'Secrets') Object.assign(section, { advice: SECRET_ADVICE, status: section.findings.length > 0 ? 'failed' : section.status });
    if (section.title === 'Packages' && section.findings.some(isMalicious)) section.advice = MALICIOUS_ADVICE;
  }
  sections.push(await historySection({ root, scans, wanted: history }));

  const found = sections.some(({ findings }) => findings.length > 0);
  const incomplete = sections.some(({ status, notChecked }) => status === 'not installed' || notChecked.length > 0);
  const status = found ? 'found' : incomplete ? 'not-checked' : 'clean';
  return { status, exitCode: { clean: 0, found: 1, 'not-checked': 2 }[status], sections, below, canFixPackages };
}

function closingLines({ status, sections, below, canFixPackages }) {
  const lines = [];
  const packages = sections.find(({ title }) => title === 'Packages');
  if (below.length > 0) {
    const levels = below.some(({ severity }) => !['low', 'medium', 'moderate'].includes(severity)) ? 'low, medium or unknown' : 'low or medium';
    lines.push(`Packages: ${below.length} more of ${levels} severity: node scripts/security-scan.mjs`);
  }
  if (canFixPackages && packages.findings.length > 0 && !packages.findings.some(isMalicious)) {
    lines.push('To see which packages can be upgraded safely: node scripts/security-fix.mjs --dry-run');
  }
  if (sections.some((section) => section.status === 'skipped')) lines.push('Git history: not searched for secrets. Add --history to do it.');
  lines.push(
    {
      found: 'Result: something was found. Start at the top.',
      'not-checked': 'Result: nothing was found in what was checked, but NOT everything was checked (see above).',
      clean: 'Result: Nothing was found. The scans know common mistakes only, so this is no proof that the project is safe.',
    }[status],
  );
  return lines;
}

export function reportText(result) {
  const sections = byUrgency(result.sections.filter(({ status }) => status !== 'skipped'));
  return `${consoleText({ sections }, true, { ...LABELS, failed: '❌ found' })}\n\n${closingLines(result).join('\n')}`;
}

async function main() {
  const args = process.argv.slice(2);
  const unknown = args.find((argument) => argument !== '--history' && argument !== '--json');
  if (unknown) {
    console.error(`Security check: unknown argument ${unknown}`);
    process.exitCode = 2;
    return;
  }
  const canFixPackages = existsSync(new URL('./security-fix.mjs', import.meta.url));
  const result = await checkProject({ root: process.cwd(), scans: await installedScans(), history: args.includes('--history'), canFixPackages });
  console.log(args.includes('--json') ? JSON.stringify(result, null, 2) : reportText(result));
  process.exitCode = result.exitCode;
}

function startedDirectly() {
  try {
    return realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (process.argv[1] && startedDirectly()) await main();

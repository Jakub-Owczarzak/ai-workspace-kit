#!/usr/bin/env node
// The security step at the start of a factory run: a new run upgrades vulnerable packages first (security-fix.mjs), so
// the plan is built on safe versions. A continued run only looks, so versions never change half way.
//
// Usage: node scripts/security-start.mjs [--root <dir>] [--continued]
// Exit code: 0 the run may go on (the printed text says what was found); 3 a known malicious package: do not go on.
//
// The setting factory.security decides: fix, report or off.
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { recordBaseline } from './factory-guard.mjs';
import { addChangelogEntry, changelogMode, startServices } from './factory-project.mjs';
import { loadWorkflowConfig } from './workflow-config.mjs';

export const PR_TEXT_FILE = '.claude/factory/pr-security.md';

const REVIEW_REQUIRED =
  'review.mode is "required" and nobody reviews this upgrade, so the push hook would refuse it. The run only reports. To fix: node scripts/security-fix.mjs, then review that branch.';

const namesOf = (findings) => [...new Set(findings.map((finding) => `${finding.package}@${finding.version}`))].join(', ');

/** One line for the summary of the run. */
export function summaryOf(result) {
  const left = result.left.length > 0 ? ` Left: ${result.left.length} high or critical (${namesOf(result.left)}).` : '';
  const notChecked = result.notChecked.length > 0 ? ` NOT CHECKED: ${result.notChecked.map(({ path }) => path).join(', ')}.` : '';
  const planned = result.planned.length > 0 ? ` A compatible fix exists for: ${result.planned.map(({ name }) => name).join(', ')}.` : '';
  const what = {
    clean: 'no known high or critical vulnerability in the dependencies.',
    planned: 'vulnerable dependencies were found and not changed.',
    fixed: `${result.fixed?.length} high or critical findings fixed on ${result.branch}.`,
    'nothing-to-fix': 'no compatible fix was available.',
    undone: `the upgrade was undone. ${result.reason}`,
    refused: `NOT CHECKED: ${result.reason}.`,
    'not-checked': 'the dependencies could not be checked.',
    malicious: `MALICIOUS package: ${namesOf(result.malicious ?? [])}.`,
  }[result.status];
  return `Security: ${what.replace(/\s+/g, ' ')}${planned}${left}${notChecked}`;
}

export function pullRequestText(result) {
  const count = `${result.accepted.length} ${result.accepted.length === 1 ? 'package' : 'packages'}`;
  const idsOf = ({ name, lockfile }) => [...new Set(result.fixed.filter((finding) => finding.package === name && finding.lockfile === lockfile).map(({ id }) => id))].join(', ');
  const lines = [
    `## Upgrade ${count} with known vulnerabilities`,
    '',
    'The factory made this upgrade before it built the plan. Only lockfiles changed, and no major version. A script made it; no reviewer has read it.',
    '',
    '| Package | From | To | Fixes |',
    '|---|---|---|---|',
    ...result.accepted.map((item) => `| ${item.name} | ${item.from} | ${item.to} | ${idsOf(item)} |`),
    '',
    `Checks that passed before and after the upgrade: ${result.provenBy.join(', ')}.`,
  ];
  if (result.notProvenBy.length > 0) lines.push('', `Checks that already failed before it, so they prove nothing: ${result.notProvenBy.join(', ')}.`);
  if (result.left.length > 0) lines.push('', 'Still open:', '', ...result.left.map((finding) => `- ${finding.package} ${finding.version}, ${finding.id} (${finding.severity}): ${finding.why}`));
  return `${lines.join('\n')}\n`;
}

/** The package fix comes with an option of its own (check.security-fix), so it can be missing. */
const installedFix = async () => (existsSync(new URL('./security-fix.mjs', import.meta.url)) ? import('./security-fix.mjs') : null);

/** Returns null when the setting is off or the package fix is not installed, otherwise { status, branch?, base?, summary }. */
export async function securityAtStart({ root, env = process.env, out = console.log, continued = false, fix, loadFix = installedFix }) {
  const { controls } = loadWorkflowConfig(root, env);
  const setting = controls['factory.security'].value;
  if (setting === 'off') return null;
  const packageFix = await loadFix();
  if (!packageFix) return null;
  const { formatResult } = packageFix;
  const runFix = fix ?? packageFix.fixDependencies;

  const wantsFix = setting === 'fix' && !continued;
  const mayFix = wantsFix && controls['review.mode'].value !== 'required';
  out('Security: looking for known vulnerabilities in the dependencies...');
  if (wantsFix && !mayFix) out(`note: ${REVIEW_REQUIRED}`);

  const attempt = (dryRun) =>
    runFix({
      root,
      dryRun,
      branchName: 'factory/security',
      log: (line) => out(`  ${line}`),
      runChecks: () => {
        const agents = join(root, 'AGENTS.md');
        const problem = startServices({ root, agentsText: existsSync(agents) ? readFileSync(agents, 'utf8') : '', env, out });
        if (problem) throw new Error(problem);
        return recordBaseline(root);
      },
      beforeCommit: (commitEnv) => {
        if (changelogMode(root) === 'script') addChangelogEntry(root, commitEnv, out, 'security');
      },
    });

  let result = await attempt(!mayFix);
  if (mayFix && result.status === 'refused') {
    out(`note: no upgrade: ${result.reason}. Only looking.`);
    result = await attempt(true);
  }

  for (const line of formatResult(result).split('\n')) out(line);
  if (result.status === 'fixed') {
    mkdirSync(dirname(join(root, PR_TEXT_FILE)), { recursive: true });
    writeFileSync(join(root, PR_TEXT_FILE), pullRequestText(result));
    out(`Pull request text: ${PR_TEXT_FILE}`);
  }
  return { status: result.status, branch: result.branch, base: result.base, notRestored: result.notRestored, summary: summaryOf(result) };
}

async function main() {
  const args = process.argv.slice(2);
  const rootIndex = args.indexOf('--root');
  const root = resolve(rootIndex >= 0 ? args[rootIndex + 1] : '.');
  try {
    const result = await securityAtStart({ root, continued: args.includes('--continued') });
    console.log(result ? result.summary : 'Security: nothing was checked, because factory.security or the kit option check.security-fix is off.');
    if (result?.status === 'malicious') process.exitCode = 3;
  } catch (error) {
    console.log(`Security: NOT CHECKED: ${error.message}`);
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

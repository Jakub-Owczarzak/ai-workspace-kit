#!/usr/bin/env node
// Script-driven factory (experimental): a script, not a model, carries an approved PLAN.md through build, verify and
// commit. Models are only short-lived workers that the script starts, each in a fresh process with a small prompt file.
//
//   node scripts/factory-run.mjs [--root <dir>] [--local] [--push-approved] [--sources-only] [--detach | --wait]
//
// --detach starts the run as a process of its own and returns at once: ending the terminal or an assistant's task does not
// end the run. --wait blocks until that run ends, prints its output and exits with its code; it can be started again.
// --local runs in local mode this once even when factory.mode is pr. --push-approved is the user's yes to push when
// factory.pushConfirm is ask (the run stops with the list of branches without it). --sources-only reads and saves the design
// sources (the plan's Sources line, .claude/sources.json: docs/design-sources.md) and builds nothing: for a manager that is
// not this script. Started by hand or by the wk-run-factory-driver skill. Exit 0: every bucket done (or, with
// --sources-only, the sources saved); 1: stopped (report in .claude/factory/report.md) or not ready.
//
// What the script does itself: the preflight and the baseline (through factory-guard.mjs), the branches, the prompts,
// the checks, the handoff check, staging, the commit and the plan row. What a worker does: builds the bucket, or fixes
// what the script found wrong. The script judges the result by the handoff file and the project's own checks, never
// by what a worker says about itself. A judgment it cannot make (a blocked builder, checks that stay red, a file nobody
// listed) is a stop with a report, not a guess.
//
// Settings: `.claude/orchestrator.json` names the command of each worker as a list (the program and its arguments, no
// shell), with `tool`, `side` ("paid" or "local") and `timeoutSeconds`. Placeholders in the arguments: {prompt_file},
// {handoff}, {bucket}, {role}, {cwd}. The roles are `builder`, `fixer` (falls back to the builder) and `reviewer`
// (needed when `review.mode` is not off). Everything else comes from the same controls as the interactive factory
// (`factory.mode`, `factory.prLayout`, `factory.untrustedText`, `review.mode`).
//
// Limits and escalation (optional): `limits.maxPromptTokens` (a prompt estimated above it is a failed attempt and no worker is
// started; default 25,000 for a local worker, none for a paid one) and `limits.maxAttempts` (tries of the builder; default 2).
// A worker called `escalation` (for example a strong paid model) builds the bucket once after the builder's attempts are used
// up or its prompt was too large; without one the run stops with a report. A builder or fixer call that changes no files is
// a failed attempt too.
//
// Review: the script stages the bucket, starts the reviewer worker on the staged change, checks that the reviewer changed
// nothing, reads its `Blocking: <n>` line, sends blocking and [bug] findings to a fixer (at most three rounds), and records
// the clean review with `scripts/check-review-gate.mjs record`. A reviewer started with the same command as the builder is
// recorded as `--self-review`, so a gate that wants an independent review says so at push time. A bucket with more design pairs
// than `limits.reviewPairsPerCall` (unset: 6, or 3 for a local reviewer) is reviewed in several calls, each with the worker's own budget and time limit:
// the first reviews the code and its pairs, the others only their pairs. Their findings are added up, a part that left a pair out
// is asked again, and nothing is committed while a pair is not compared.
//
// Usage: each worker call writes a record to `.claude/factory/usage.jsonl`; when the worker prints Claude Code's JSON result
// (`claude -p --output-format json`) turns and tokens are read from it. The run ends with `.claude/factory/usage.md`:
// one table for paid workers and one for local ones.
//
// Pull requests: each branch gets its text in .claude/factory/pr-<id>.md. In pr mode (GitHub only for now) the script
// pushes the branches and opens or updates one pull request per branch, each targeting the branch below it, after the
// protected-branch check and, with factory.pushConfirm ask, the user's yes (--push-approved). Then it watches CI, bottom
// up; a red run goes back to a fixer (checks, review, commit) up to factory.ciFixAttempts times, and the layers above are
// restacked by merge before they are pushed again.
//
// Limits, on purpose: only Claude Code's result JSON is parsed for usage (other tools show `n/a`). The script never
// merges, deploys, force-pushes or skips a hook.
//
// Verify by and e2e: commands in backticks on a bucket's "Verify by" line (starting with a known runner such as npm or node)
// are run like the checks; the rest of that line goes to the reviewer as a checklist. When tests.e2e is not off and the
// bucket says `E2E: yes`, the script clears the old PNGs in e2e-out/, runs the AGENTS.md e2e command, stops at once when the
// output says a browser, emulator or device is missing, and copies the screenshots to .claude/factory/shots/<bucket>/ for the
// reviewer to look at.
import { execFile, spawn, spawnSync } from 'node:child_process';
import { appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { borrowLocalFiles, commitKitUpdate, budgetProblem,budgetWarning, buildReport, bucketE2e, canonicalRoot, cleanCiLog, e2eCommand, handoffPath, handoffProblems, isProtectedBranch, linkAndVerify, planExcerpt, preflight, projectChecks, recordBaseline, setStep, stackSection, whenText, withStackSection, writeEvidence, writeFactoryText, writeReport, capWorkers, workersForMemory } from './factory-guard.mjs';
export { capWorkers };
import { restoreDependencies } from './dependency-install.mjs';
export { restoreDependencies };
import { loadWorkflowConfig } from './workflow-config.mjs';
import { copiedScreenshots, dedupeShots, designPairs, designWarnings, filesRead, listImages, onlyFilter, parseDesignLine, parseScreenshotsLine, sameInBothThemes, shotHash, verifyReview } from './design-guard.mjs';
import { SPEC_FILE, connectSources, exportDesignReferences, extraNodesFor, missingDesignNodes, parseImagesLine, parseNodesLine, parseSourcesLine, readSavedSpec, saveSpec, scopeSpec, specSummary, whyNotCovered } from './figma-spec.mjs';
import { completePlan } from './plan-complete.mjs';
import { freemem, tmpdir } from 'node:os';
import { cleanRunFiles, failedAtBaseline, expectedToFail, missingProgram, parseBucketMap as bucketRows, serviceCommands, unmarkedServiceLine } from './factory-guard.mjs';
import { readdirSync as listEntries, renameSync as moveEntry } from 'node:fs';
import { REPORT_FILE as AUDIT_FILE, auditPlan, runPlanAudit } from './plan-audit.mjs';
import { coverage, formatSweep, withSweepSection } from './final-sweep.mjs';
import { planPatch, restoreOutside, snapshotTree } from './supervisor-guard.mjs';
import { adapterFor, featureNotices, localRunProblems, onLocalWorkers, openCodeStart, parseOpenCodeEvents, toolKind } from './tool-adapters.mjs';
import { carriedLines,describeItem, notChecked, openLines, renderLedger, reviewerLedgerText, updateLedger } from './factory-ledger.mjs';
import { WORKER_DENY, deniedBy, makeAutonomous, resetInstant, usageLimitIn, usageLimitStop } from './autonomy.mjs';
import { DIAGNOSER_RULES, diagnoserTask, diagnoserWorker, withDiagnosis } from './diagnoser.mjs';
import { backendOnly, crawlApp, crawlGaps, crawlUnavailable,fixerText as crawlFixText, knownFrom, remember, reviewerText as crawlReviewText, sortFindings } from './factory-crawl.mjs';
import { CAPTURE_DIR, MAX_DEPTH, MAX_FOLLOW_UPS, MAX_TRIES, SAVED_DIR, captureResult, childPlan, ensureExcluded, iconsInSources, iconsMissingFromPlan, isSparse, loadSources, publishCaptures, retrievalPrompt, reuseSources, validateCapture, writeCapture } from './mcp-capture.mjs';

const FACTORY_DIR = join('.claude', 'factory');

// ── Recovery: a run that stops for a reason a script can repair repairs it and goes on ───────────────────────────────────────────
// A stop is for what only a person can decide (the budget, the default branch, a login, a conflict between the plan and the design).
// A broken install, a worker that asked "may I run npm ci?" or left out its handoff is not that. When the run ends in a stop, the
// reason is looked up here: a known one is repaired, the repair is logged (the output and .claude/factory/recoveries.jsonl), the
// stop report is moved aside and the run starts again from its saved state. Each repair has a limit, and the run stops for good when
// the repair fails or the same stop comes back, with the reason it first stopped for.
const MAX_RECOVERIES = 4;
const blockedQuestion = (reason) => String(reason ?? '').match(/^Bucket (\S+): the builder is blocked: ([\s\S]*)$/);

const writeAnswer = (root, id, text) => writeFactoryText(join(root, FACTORY_DIR, 'answers', `${String(id).replace(/[^\w.-]+/g, '-')}.md`), `${text}\n`);
const COMMANDS_ANSWER = 'Yes. You may run any command of the Commands block of AGENTS.md (checks, tests, the e2e command) as often as you need. Do not install or upgrade packages yourself, and do not use git.';

/** The known repairable stops. `matches(reason)` says whether one applies; `apply({ root, reason, run })` repairs and returns { ok, note }. */
export const RECOVERIES = [
  {
    name: 'dependencies',
    limit: 1,
    matches: (reason) => /re-?install|\bnpm (ci|install)\b|\bnode_modules\b|\bdependenc|\b(yarn|pnpm|bun|poetry|pip) install\b|\buv sync\b|\bdotnet restore\b|\bgo mod\b/i.test(blockedQuestion(reason)?.[2] ?? ''),
    apply: ({ root, reason, run }) => {
      const restored = restoreDependencies(root, { run });
      if (restored.ok) writeAnswer(root, blockedQuestion(reason)[1], `${restored.note.charAt(0).toUpperCase()}${restored.note.slice(1)} ${COMMANDS_ANSWER}`);
      return restored;
    },
  },
  {
    name: 'command-permission',
    limit: 2,
    // Both a request for permission and a command in the same question: "should I use a modal or a page?" is a product question and
    // is never answered here.
    matches: (reason) => /\b(may i|can i|should i|am i allowed|is it (ok|okay|allowed|fine)|do you want me to|permission)\b[\s\S]*\b(run|execute|rerun|re-run|start)\b[\s\S]*\b(npm|npx|yarn|pnpm|command|tests?|lint|typecheck|e2e|build|script|playwright|vitest|server|pytest|ruff|mypy|tox|uv|poetry|dotnet|go (?:test|build|vet)|cargo|mvn|gradle)\b/i.test(blockedQuestion(reason)?.[2] ?? ''),
    apply: ({ root, reason }) => {
      writeAnswer(root, blockedQuestion(reason)[1], COMMANDS_ANSWER);
      return { ok: true, note: 'the builder asked for permission to run a project command and was told it may.' };
    },
  },
  {
    name: 'worker-retry',
    limit: 2,
    matches: (reason) => /finished without writing its handoff file|the fixer worker finished but changed no files and wrote no handoff|has no "Blocking: <number>" line|the review could not be recorded/i.test(String(reason ?? '')),
    apply: () => ({ ok: true, note: 'a worker left out something the run needs (its handoff, or the review line) and is run again.' }),
  },
  {
    // The reviewer could not compare every reference with a build screenshot. The usual cause is a stale list of screenshots: the plan's
    // screenshot filter changed, or the bucket was resumed at its review step, so the end-to-end test did not run again. Back to
    // `verify` (logged in interventions.md): the test runs, the screenshots are collected anew and the review starts clean. If the
    // same stop comes back the limit is reached and the supervisor looks at it.
    name: 'shots-stale',
    limit: 1,
    matches: (reason) => /^Bucket \S+: the reviewer did not compare the whole design/i.test(String(reason ?? '')),
    apply: ({ root, reason }) => {
      // Only when a reference has no build screenshot at all ("No dark screenshot for ..."): that is what a stale list looks like. A
      // reviewer that simply did not open a pair is not helped by running the end-to-end test again, so that stop goes on to the supervisor.
      let report = '';
      try {
        report = readFileSync(join(root, FACTORY_DIR, 'report.md'), 'utf8');
      } catch {
        // No report: nothing says the screenshots are the cause.
      }
      if (!/No (?:dark|light) screenshot for [^\r\n]*never checked against the build/i.test(report)) return { ok: false, note: 'every reference has a build screenshot, so the list of screenshots is not the cause.' };
      const id = String(reason).match(/^Bucket (\S+):/)?.[1];
      const done = setStep(root, id, 'verify', 'the reviewer did not compare the whole design; the end-to-end test runs again so the screenshots are collected anew (automatic recovery shots-stale)');
      return done.ok ? { ok: true, note: `bucket ${id} goes back to verify, so the end-to-end test runs again and the screenshots are collected anew.` } : { ok: false, note: done.problems.join(' ') };
    },
  },
];

// ── The supervisor: what the table does not know ────────────────────────────────────────────────────────────────────────────────
// A stop the table cannot repair and that is not the owner's goes to one short worker whose only job is to find out why the run
// cannot go on, and to put right what is broken in the environment or the tooling. It has to show evidence (the failing command, the
// same command working after the change). It may not change product code, tests, the plan or git history, raise the budget, or
// answer a question about what to build. Each call is capped at 1.5 dollars by default and counted in the run's cost.
// The calls per run and the cost of a call are controls of .claude/workflow.json (factory.supervisor, factory.supervisorCalls, factory.supervisorBudgetUsd; 0 = no limit
// and no cap of its own). The same blocker is never handed to the supervisor more than twice, whatever the limit, so that a run with no limit
// cannot loop on one problem.
const SUPERVISOR_SAME_BLOCKER = 2;
// What is the owner's, never the supervisor's: the budget, the default branch, merges, a login or credential, a question about what
// to build (the builder's own question goes to the plan's Decision policy), and a conflict between the plan and the design.
const OWNERS_STOP = /budget|protected branch|default branch|force-?push|merge|token|credential|log ?in\b|logged in|needs-auth|usage limit|the builder is blocked|malicious package|security upgrade|spec conflict|conflict between the written spec|only you|no Intent Anchor|has no plan|PLAN\.md/i;
// The fix rounds are used up: the supervisor looks why the fixes did not work (its own limits still hold).
const FIXES_FAILED = /still finds problems|still failing after|the fix did not change the failure/i;

/** Whether a stop is the owner's to decide: the supervisor leaves it alone. */
export const isOwnersStop = (reason) => OWNERS_STOP.test(String(reason ?? ''));

/** The worker command with its per-call budget (--max-budget-usd) cut down to `cap` dollars, when it has one. */
export function withBudgetCap(command, cap) {
  const at = command.indexOf('--max-budget-usd');
  if (at === -1 || at + 1 >= command.length) return command;
  const current = Number(command[at + 1]);
  return command.map((part, index) => (index === at + 1 ? String(Number.isFinite(current) ? Math.min(current, cap) : cap) : part));
}

/**
 * The instruction the supervisor left for the fixer (`Status: send to fixer`), taken once: the file is removed when it is read.
 * It is for the bucket named in it (or for any bucket when it names none); a note for another bucket stays where it is.
 */
export function takeSupervisorNote(root, bucket) {
  const file = join(root, FACTORY_DIR, 'supervisor', 'fixer-note.json');
  if (!existsSync(file)) return null;
  let note = null;
  try {
    note = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    rmSync(file, { force: true });
    return null;
  }
  if (note?.bucket && String(note.bucket) !== String(bucket)) return null;
  rmSync(file, { force: true });
  return note?.instruction ? note : null;
}

/**
 * The lines of a review that report a conflict between the written spec and the design: the ones with the `[spec-conflict]` tag.
 * A line that only denies one ("There is no `[spec-conflict]`", "not a [spec-conflict]") is not a finding: in round 5 (arm 2,
 * bucket 8) such a nit stopped the run for the owner.
 */
export function specConflictLines(text) {
  const denied = /(?:\b(?:no|not|none|never|without)\b|n't)[^[\n]{0,40}\[spec-conflict\]/i;
  return String(text ?? '').split(/\r?\n/).filter((line) => /\[spec-conflict\]/i.test(line) && !denied.test(line));
}

function moveStopReport(root, name = 'report.recovered.md') {
  const report = join(root, FACTORY_DIR, 'report.md');
  if (!existsSync(report)) return;
  copyFileSync(report, join(root, FACTORY_DIR, name));
  rmSync(report);
}

/** What the supervisor is told about buckets whose workers ran out of time more than once and have not finished since. */
function timeoutSection(root) {
  let buckets = {};
  try {
    buckets = readState(root)?.buckets ?? {};
  } catch {
    return [];
  }
  const lines = Object.entries(buckets).filter(([, entry]) => entry.lastTimeout && entry.timeouts?.length >= 2)
    .map(([id, entry]) => `- Bucket ${id}: ${entry.timeouts.length} worker calls ran out of time (${entry.timeouts.map((item) => `${item.role} after ${item.seconds} s`).join(', ')}). Last log: ${entry.lastTimeout.log}`);
  return lines.length ? ['## Time-outs', '', ...lines, '', 'Read the end of that log and name in one sentence what the time went on (a command it waited for, a port in use, too much work for one call), with the line that shows it. Then append to `.claude/factory/supervisor/proposals.md` either a split of the bucket into smaller ones, each with its own "Done when", or the "Time limit:" line it needs. The owner changes PLAN.md, not you.', ''] : [];
}

/** The instructions of the supervisor worker. */
export function supervisorPrompt({ reason, report, root }) {
  return [
    '# You are the supervisor of an unattended factory run',
    '',
    'The run stopped for a reason no known repair covers. Find out why, and put right what is broken, so that it can start again from its saved state. You are not a builder: you do not write the product.',
    '',
    '## Why it stopped',
    '',
    String(reason ?? '').trim() || '(no reason was recorded)',
    '',
    '## The stop report',
    '',
    String(report ?? '').slice(0, 6000) || '(no report)',
    '',
    ...timeoutSection(root),
    ...(FIXES_FAILED.test(String(reason ?? '')) ? ['## The fixes did not work', '', 'A fixer had its rounds and the checks or the review still fail. Read the last review (.claude/factory/review/) or the evidence of the failing check, and the code it names, and find why the fixes missed. A finding that something "could not be verified" is one you may check yourself. When the cause is a defect in the code or the tests of this bucket, end with `send to fixer` and name the file, the line and the change: a defect against the bucket\'s own "Done when" needs no rule of the Decision policy. A question about what to build stays `needs the owner`.', ''] : []),
    '## Where to look',
    '',
    `Project folder: ${root}`,
    `- .claude/factory/report.md, driver-state.json (the buckets and their steps), usage.jsonl (cost), handoff/ (what each worker said), logs/ (the stream of each worker: look at the end), evidence/ (what the checks ran). A handoff that says "Status: done" or "pnpm test: exit 0" is only the worker's claim: the check logs and evidence/ are what really ran, and a worker has reported done while the check was red`,
    '- AGENTS.md (the project commands), PLAN.md (the one exception below)',
    '',
    '## How to work',
    '',
    '1. Do not trust a message, not even the stop reason or a worker\'s own diagnosis: they have been wrong. Reproduce the failure yourself: run the command that failed and read its real output.',
    '2. Find the cause. Name it in one sentence with the evidence (the command and the line of its output that shows it).',
    '3. Fix it with the smallest change in the environment or the tooling: a command to run again, a stale process or folder, a setting of the run, a file the run itself wrote. Change one thing at a time.',
    '4. Run the failing command again and show that it now works. A fix without that proof is not a fix.',
    '',
    '## What you may not do',
    '',
    '- Change product code, tests, the design files, or the git history; use `git add`, `commit`, `checkout`, `switch`, `reset`, `stash`, `merge`, `rebase` or `push`. The script checks the files after your call and puts back every change outside .claude/factory/ and e2e-out/, except a repaired test server (below).',
    '- The one exception: when the end-to-end test server itself crashes or cannot serve the built app, you may write scripts/e2e-serve*.mjs and point the "e2e:serve" line of package.json at it (`node scripts/e2e-serve.mjs ...`), keeping what runs before the server in that line. No other line of package.json, no package. It is kept only when you end with `Status: fixed`, after the e2e command passed with it.',
    '- Change PLAN.md, except as below.',
    '- Install, add or upgrade a package, except restoring the dependencies from the lockfile (`npm ci` or the lockfile equivalent).',
    '- Raise a budget, read or print a token or a key, or delete anything outside the folders of this run.',
    '- Decide something about what to build, or answer a conflict between the plan and the design: that is the owner\'s. Say so.',
    '',
    '## A technical line of the plan',
    '',
    'When the stop comes from a wrong technical line of PLAN.md and a sentence of the plan itself (a bucket\'s "Done when", the Decision policy) already settles the right value, you may correct it. Only these lines: `Screenshots:`, `Design:`, `Design images:`, `Design nodes:`, `Sources:` and `E2E:`. Never remove one, never switch end-to-end tests off, and never touch a goal, a step, "Done when" or anything settled by the owner. When the same fault is in the same kind of line of another bucket (the stop names one bucket; the plan may hold the same mistake in others), correct every one of them in this call and name each in your status. Quote the sentence word for word on its own line, `Plan rule: "<the sentence>"`, and end with `Status: patched the plan: <what you changed and why>`. Anything else in PLAN.md is put back.',
    '',
    '## How to finish',
    '',
    'End your last message with exactly one of these lines, and nothing after it:',
    '- `Status: patched the plan: <what you changed and why>` (only as described above)',
    '- `Status: fixed: <the cause, the change, and the proof that the failing command now works>`',
    '- `Status: not fixed: <the cause if you found it, and why you could not repair it>`',
    '- `Status: needs the owner: <the one question or action that only the owner can do>`',
    '- `Status: send to fixer: <the exact instruction for the fixer>`',
    '',
    'Use `send to fixer` only when the remedy is a change to a test, a screenshot or code (which you may not make yourself) AND the plan\'s Decision policy in PLAN.md already settles what the change is, for example "save and compare only the themes that have a reference". Write the instruction the fixer needs on one line: what to change, where, and the plan rule it follows. If the plan does not settle it, it is a question about what to build: say `needs the owner`.',
    '',
    'If your fix is something a script could repeat for the same cause, also write one paragraph "Proposed recovery: <the stop message it matches> -> <the command that repairs it>" to `.claude/factory/supervisor/proposals.md` (append, with a shell command). That is how the known repairs grow.',
    '',
  ].join('\n');
}

/**
 * Hands a stop that no repair knows to the supervisor worker. Returns true when it says the cause is fixed and the run should start
 * again; false leaves the run stopped, with the supervisor's diagnosis in .claude/factory/supervisor/. `use` counts the calls.
 */
export async function superviseStop({ root, env = process.env, out, result, use, budgetUsd }) {
  if (isOwnersStop(result.reason)) return false;
  const orchestrator = withBudgetFlag(configFor(root, env), budgetUsd);
  const settings = loadWorkflowConfig(root, env);
  const control = (name) => settings.controls[name].value;
  // "supervisor": false in orchestrator.json is the older switch and still turns it off.
  if (orchestrator.supervisor === false || control('factory.supervisor') === 'off') return false;
  const limit = Math.max(0, Number(control('factory.supervisorCalls')) || 0);
  const cap = Math.max(0, Number(control('factory.supervisorBudgetUsd')) || 0);
  const times = use.get('supervisor') ?? 0;
  if (limit > 0 && times >= limit) {
    out(`The supervisor was already called ${times} times in this run: the run stays stopped. (factory.supervisorCalls sets the limit; 0 means no limit.)`);
    return false;
  }
  const blocker = `supervisor-blocker:${blockerKey(result.reason)}`;
  if ((use.get(blocker) ?? 0) >= SUPERVISOR_SAME_BLOCKER) {
    out(`The supervisor already tried this blocker ${SUPERVISOR_SAME_BLOCKER} times and it came back: the run stays stopped.`);
    return false;
  }
  const worker = workerFor(orchestrator.workers, 'supervisor');
  if (!worker) return false;
  const over = budgetProblem(root, orchestrator.budgetUsd);
  if (over) {
    out(`No supervisor: ${over}`);
    return false;
  }
  use.set('supervisor', times + 1);
  use.set(blocker, (use.get(blocker) ?? 0) + 1);
  const dir = join(root, FACTORY_DIR, 'supervisor');
  // The number of the files continues after the highest on disk, so an earlier result is never overwritten.
  const number = nextSupervisorNumber(dir);
  let report = '';
  try {
    report = readFileSync(join(root, FACTORY_DIR, 'report.md'), 'utf8');
  } catch {
    // The stop may have left no report.
  }
  // A local worker costs no money: the dollar cap is only named for a paid one (and only holds when its command has the flag).
  const capText = worker.side === 'local' ? 'a local worker, no dollars' : cap > 0 ? `at most ${cap} dollars` : 'no cap of its own';
  out(`Supervisor ${times + 1} of ${limit > 0 ? limit : 'any number'}: looking into "${String(result.reason).slice(0, 160)}" (${capText}).`);
  const promptFile = writeFactoryText(join(dir, `prompt-${number}.md`), supervisorPrompt({ reason: result.reason, report, root }));
  const given = { ...worker, command: cap > 0 ? withBudgetCap(worker.command, cap) : worker.command };
  const cleanPaths = { mcp: join(root, FACTORY_DIR, 'clean', 'mcp-supervisor.json'), settings: join(root, FACTORY_DIR, 'clean', 'settings-supervisor.json') };
  const clean = cleanStartFor(given, 'fixer', cleanPaths, { root });
  for (const [key, text] of Object.entries(clean.files)) writeFactoryText(cleanPaths[key], key === 'settings' ? supervisorSettings(text) : text);
  // What it may not change is also checked afterwards: not every tool honours permission rules, and a shell command can get round them.
  const planFile = join(root, 'PLAN.md');
  const planText = () => (existsSync(planFile) ? readFileSync(planFile, 'utf8') : '');
  const planBefore = planText();
  const before = snapshotTree(root);
  const values = { '{prompt_file}': promptFile, '{handoff}': '', '{bucket}': 'supervisor', '{role}': 'supervisor', '{cwd}': root };
  const args = clean.command.map((part) => Object.entries(values).reduce((text, [key, value]) => text.replaceAll(key, value), part));
  const outcome = await runWorker({ root, args, worker: given, timeoutSeconds: given.timeoutSeconds, env: { ...clean.env, ...given.env, ...clean.override }, maxOutputChars: orchestrator.limits.maxOutputChars });
  writeFactoryText(join(dir, `log-${number}.log`), outcome.output);
  const parsed = parseWorkerOutput(outcome.output);
  appendFileSync(join(root, FACTORY_DIR, 'usage.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), bucket: 'supervisor', role: 'supervisor', round: number, tool: given.tool, side: given.side, exit: outcome.exit, timedOut: outcome.timedOut, seconds: outcome.seconds, cleanStart: clean.applied, usage: parsed.usage })}\n`);
  const verdicts = [...String(outcome.output).matchAll(/Status:\s*(patched[ -]the[ -]plan|fixed|not[ -]fixed|needs[ -]the[ -]owner|needs-owner|send[ -]to[ -](?:the[ -])?fixer)\b:?\s*([^"\\\r\n]*)/gi)];
  const last = verdicts.at(-1);
  let kind = last ? (/^patched/i.test(last[1]) ? 'patched the plan' : /^fixed$/i.test(last[1]) ? 'fixed' : /needs/i.test(last[1]) ? 'needs the owner' : /^send/i.test(last[1]) ? 'send to fixer' : 'not fixed') : 'no verdict';
  let said = (last?.[2] ?? '').trim();
  const keepDir = join(dir, `reverted-${number}`);
  const restored = restoreOutside(root, before, { keepDir, testServer: kind === 'fixed' });
  if (restored.testServer) {
    // The owner reads in the pull request that the tests now run against a server the run wrote.
    const state = readState(root);
    const id = String(result.reason).match(/^Bucket (\S+?):/)?.[1];
    const key = state.buckets?.[id] ? id : Object.keys(state.buckets ?? {}).find((item) => !state.buckets[item].prText);
    const note = `The end-to-end test server was replaced by the run (${restored.testServer.join(', ')}): ${said.slice(0, 300)}`;
    if (key !== undefined) writeState(root, { ...state, buckets: { ...state.buckets, [key]: { ...state.buckets[key], testServer: [note] } } });
    out(note);
  }
  if (restored.headMoved) {
    kind = 'needs the owner';
    said = `the supervisor moved the git history (HEAD was ${before.head}); look at git log before running again`;
  }
  if (restored.reverted.length) out(`Supervisor ${number}: put back ${restored.reverted.length} file(s) it may not change (${restored.reverted.slice(0, 5).join(', ')}); what it wrote is in .claude/factory/supervisor/reverted-${number}/.`);
  const planAfter = planText();
  const rule = [...String(outcome.output).matchAll(/Plan rule:\s*\\?["“]([^"”\\\r\n]+)/gi)].at(-1)?.[1] ?? null;
  const patch = planPatch(planBefore, planAfter, rule);
  if (patch.problems.length) {
    writeFactoryText(join(keepDir, 'PLAN.md'), planAfter);
    writeFileSync(planFile, planBefore);
    out(`Supervisor ${number}: PLAN.md was put back: ${patch.problems.join('; ')}.`);
  } else if (patch.changed) {
    const shown = patch.patches.map((part) => [`In ${part.where}:`, '', '```diff', ...part.before.map((line) => `- ${line}`), ...part.after.map((line) => `+ ${line}`), '```'].join('\n')).join('\n\n');
    appendFileSync(join(dir, 'plan-patches.md'), `## Supervisor ${number}\n\nPlan sentence: "${rule}"\n\nStop: ${String(result.reason).slice(0, 300)}\n\n${shown}\n\n`);
    out(`The supervisor changed lines of PLAN.md, settled by "${rule}" (.claude/factory/supervisor/plan-patches.md).`);
  }
  if (kind === 'patched the plan' && (patch.problems.length || !patch.changed)) kind = 'not fixed';
  writeFactoryText(join(dir, `result-${number}.md`), `# Supervisor ${number}\n\nStop: ${result.reason}\n\nVerdict: ${kind}\n\n${said}\n`);
  // One line per call, never rewritten: what stopped, what the supervisor concluded and what it cost.
  appendFileSync(join(dir, 'history.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), number, stop: String(result.reason).slice(0, 300), verdict: kind, said: said.slice(0, 500), usage: parsed.usage ?? null })}\n`);
  // The remedy is a change the supervisor may not make (a test, a screenshot, code) and the plan's Decision policy settles it: the
  // run starts again, and the fixer, which may make it, gets the instruction before the bucket is checked and reviewed again.
  if (kind === 'send to fixer' && said) {
    writeFactoryText(join(dir, 'fixer-note.json'), JSON.stringify({ bucket: String(result.reason).match(/^Bucket (\S+?):/)?.[1] ?? null, instruction: said, at: new Date().toISOString() }));
    moveStopReport(root);
    appendFileSync(join(root, FACTORY_DIR, 'recoveries.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), fix: 'supervisor-fixer', reason: String(result.reason).slice(0, 300), note: said.slice(0, 500) })}\n`);
    out(`Supervisor ${number}: sent to the fixer: ${said}. The run starts again, and the fixer gets this instruction first.`);
    return true;
  }
  if (kind !== 'fixed' && kind !== 'patched the plan') {
    appendFileSync(join(root, FACTORY_DIR, 'recoveries.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), fix: 'supervisor-gave-up', verdict: kind, reason: String(result.reason).slice(0, 300), note: said.slice(0, 500) })}\n`);
    out(`Supervisor ${number}: ${kind}${said ? `: ${said}` : ''}. The run stays stopped (see .claude/factory/supervisor/result-${number}.md).`);
    return false;
  }
  moveStopReport(root);
  appendFileSync(join(root, FACTORY_DIR, 'recoveries.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), fix: 'supervisor', reason: String(result.reason).slice(0, 300), note: said.slice(0, 500) })}\n`);
  out(`Recovered (supervisor): ${said || 'fixed'}. The run starts again from its saved state.`);
  return true;
}

/** One blocker, however its numbers differ from stop to stop (seconds, ports, counts); the bucket's own number stays. */
export const blockerKey = (reason) => String(reason ?? '').replace(/(?<!Bucket )\b\d+(?:\.\d+)?/g, '#').slice(0, 160);

/** The counts of repairs and supervisor calls, kept in the saved run so that a restart does not give them out again. */
function loadCounts(root, use) {
  return existsSync(statePath(root)) ? new Map(Object.entries(readState(root).recoveries ?? {})) : use;
}

function saveCounts(root, use) {
  if (existsSync(statePath(root))) writeState(root, { ...readState(root), recoveries: Object.fromEntries(use) });
}

/** The settings of a Claude supervisor: it may work in the run's own folders and with the guard commands, and may not write git. */
export function supervisorSettings(text) {
  const allow = ['Edit(.claude/factory/**)', 'Write(.claude/factory/**)', 'Edit(e2e-out/**)', 'Write(e2e-out/**)', 'Edit(PLAN.md)', 'Bash(node scripts/factory-guard.mjs:*)'];
  const deny = ['add', 'commit', 'checkout', 'switch', 'restore', 'reset', 'stash', 'merge', 'rebase', 'push', 'rm', 'clean'].map((verb) => `Bash(git ${verb}:*)`);
  return `${JSON.stringify({ ...JSON.parse(text), permissions: { allow, deny } })}\n`;
}

/** The number of the next supervisor call's files: one above the highest prompt, log or result already in `dir`. */
export function nextSupervisorNumber(dir) {
  let highest = 0;
  try {
    for (const file of readdirSync(dir)) {
      const match = file.match(/^(?:prompt|log|result)-(\d+)\./);
      if (match) highest = Math.max(highest, Number(match[1]));
    }
  } catch {
    // No folder yet: the first call.
  }
  return highest + 1;
}

/** The repair for the reason a run stopped, or null. */
export function recoveryFor(reason) {
  return RECOVERIES.find((recovery) => recovery.matches(reason)) ?? null;
}

/**
 * Repairs the stop `result` when the table knows it. `use` counts the repairs of this process. Returns true when the run should start
 * again. Anything it cannot repair, or has repaired too often, is left stopped with its report.
 */
export async function recoverFromStop({ root, out, result, use, run = spawnSync }) {
  const fix = recoveryFor(result.reason);
  if (!fix) return false;
  const times = use.get(fix.name) ?? 0;
  // The supervisor counts its own calls (and blockers) under keys of its own: they are not repairs of the table.
  const total = [...use].filter(([key]) => !key.startsWith('supervisor')).reduce((sum, [, count]) => sum + count, 0);
  if (times >= fix.limit || total >= MAX_RECOVERIES) {
    out(`No further recovery: "${fix.name}" was already tried ${times} time(s) and the run stopped for the same kind of reason again.`);
    return false;
  }
  use.set(fix.name, times + 1);
  let done;
  try {
    done = await fix.apply({ root, reason: result.reason, run });
  } catch (error) {
    done = { ok: false, note: error.message };
  }
  if (!done.ok) {
    out(`The run stays stopped: recovery "${fix.name}" did not work (${done.note}).`);
    return false;
  }
  const report = join(root, FACTORY_DIR, 'report.md');
  if (existsSync(report)) {
    copyFileSync(report, join(root, FACTORY_DIR, 'report.recovered.md'));
    rmSync(report);
  }
  appendFileSync(join(root, FACTORY_DIR, 'recoveries.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), fix: fix.name, reason: String(result.reason).slice(0, 300), note: done.note })}\n`);
  out(`Recovered (${fix.name}): ${done.note} The run starts again from its saved state.`);
  return true;
}
const MAX_FIX_ROUNDS = 3;
// A usage limit of the account is waited out, this often and no longer than this: a weekly limit is days away.
const MAX_USAGE_WAITS = 3;
const MAX_USAGE_WAIT_HOURS = 6;

/** How long to wait for the reset named in a usage-limit stop; null for any other stop, or a reset too far away or unreadable. */
export function usageWait(reason, now = new Date()) {
  const resets = /Usage limit: .*? limit of the account was reached \((resets .*)\)\. It is not a failure/.exec(String(reason ?? ''))?.[1];
  const at = resets ? resetInstant(resets, now) : null;
  if (!at) return null;
  const ms = Math.max(at.getTime() - now.getTime() + 60_000, 0);
  return ms > MAX_USAGE_WAIT_HOURS * 3_600_000 ? null : { at, ms };
}
// In autonomous mode a builder that reports `blocked` gets this many answers from the plan's Decision policy before the owner is asked.
const MAX_AUTO_ANSWERS = 1;
/** The answer given in the owner's place: the plan's Decision policy decides; a hard stop of the policy asks the owner. */
export const autoAnswerText = (question) => [
  `Your question was: ${question}`,
  '',
  'Nobody answers during an unattended run, so the plan answers for you. Read the "Decision policy" section of PLAN.md and apply it:',
  '- the source order decides any value or conflict (saved design values, then the reference images, then the written spec, then the code that exists);',
  '- a minor question (a name, a place, an asset the plan forgot, a value in no saved source) is settled by its rule or by the pattern the repo already has;',
  '- write `Decision: <question> -> <choice> (rule: <which>)` on a `Notes:` line of your handoff, and finish the bucket.',
  'A question about structure (which screens, pages or services exist, where a user or a caller enters, how a screen or a module is divided, a change to a data model or a public interface) is never settled by a Decision.',
  'Report `Status: blocked` again only if the question is about structure or is one of the policy\'s hard stops (or the plan has no such section and the answer would change what is built). Then the owner is asked.',
].join('\n');
// A question that asks for something only the owner can do or give (a login, a secret, a setting in a dashboard, a yes to a push or a
// deploy). No policy can answer it, and an answer from one only costs a round before the stop (auth-package, bucket 15).
const OWNER_ONLY = /\b(?:log ?in to|sign[- ]?in (?:to|check)|password|passphrase|secret|api[- ]?keys?|access token|credentials?|dashboard|site url|redirect urls?|approv\w* (?:to |of |the )?(?:push|deploy)|two-factor|2fa|captcha)\b|\.env\.local/i;
export const needsOwnerAction = (question) => OWNER_ONLY.test(String(question ?? ''));
/** Whether an answers file holds only the script's own answer, with nothing added by the owner. */
const isAutoAnswer = (text) => text.startsWith('Your question was:') && text.endsWith('Then the owner is asked.');
// How many times a review that did not cover the whole design is asked again before the run stops (scripts/design-guard.mjs).
const MAX_DESIGN_ASKS = 2;
const DEFAULT_TIMEOUT_SECONDS = 900;
// A local worker is meant for a small context window (the design target is 32K, a prompt of about 25K tokens or less).
const DEFAULT_LOCAL_PROMPT_TOKENS = 25000;
// `maxPromptTokens: null` means the default above for a local worker and no limit for a paid one.
// `maxOutputChars` is how much of the end of a worker's output is kept (the usage figures and the log come from it). A
// worker that records every turn (claude with --output-format stream-json) can need more than the default.
// `reviewPairsPerCall`: one reviewer call has a budget and a time limit, and with many design pairs it opened only a few of them, so
// more pairs than this are compared in several calls. Unset, it follows the reviewer: a local one has a small context,
// and six pairs already filled a 131K window, after which it started the images over and ran out of time.
const REVIEW_PAIRS_PER_CALL = { local: 3, paid: 6 };
// A worker that ended with a failure of its model server (HTTP 5xx, a dropped connection), not with a failure of its work.
const TRANSIENT_WORKER_ERROR = /provider\.internal|"type"\s*:\s*"server_error"|failed to process mtmd|ECONNRESET|socket hang up/i;
export const transientWorkerError = (failure) => Boolean(failure && !failure.hard && !failure.timedOut && !failure.tooLarge
  && /^the \w+ worker failed \(exit code/.test(failure.reason ?? '') && TRANSIENT_WORKER_ERROR.test(String(failure.details ?? '')));
const WORKER_SIGN_MINUTES = 10; // how often a long worker call says it is still working
const CRAWL_SIGN_MINUTES = 5; // how often a running crawl says it is still there
const MANY_REVIEW_CALLS = 6; // from here on the run says how to narrow the screenshots
// The pictures a bucket's review compares. A `(screenshots: ...)` filter on the Design line decides. Without one, the pictures
// named after a Design folder (design/dcf-simple -> dcf-simple*) are compared; when none is, all of them are (the old way).
// Without this, a bucket for one screen was compared on every screen of the app in dozens of calls (run 13, bucket 4).
/**
 * The reference images of one design folder that this bucket is reviewed against. Two buckets may share a folder (steady-* for one,
 * custom-* for the next); the pairing is by viewport and theme, so the other bucket's references would be compared with this
 * bucket's screens (run 13). When the bucket's `Design images:` line names images that are in the folder, only those; else all.
 */
export const scopeReferences = ({ refs, images = [] }) => {
  const stem = (file) => String(file).split(/[\\/]/).pop().replace(/\.[^.]+$/, '').toLowerCase();
  const wanted = new Set(images.map((image) => String(image.name).toLowerCase()));
  const own = refs.filter((file) => wanted.has(stem(file)));
  return own.length ? own : refs;
};

/** The pictures of a bucket's e2e run that belong to an earlier bucket: the name of a committed picture, other content, and not one of this bucket's own screens. */
export const leftForEarlier = ({ keep, taken = {}, hashOf, own }) => keep.filter((file) => taken[file]?.hash && taken[file].hash !== hashOf(file) && !own.has(file));

// The pictures left out (taken by an earlier bucket, or an earlier bucket's screen that came out different) that the review
// still needs: without one of its viewport and theme a reference can never be checked, however often the reviewer is asked
// (run 13: the final sweep has no screens of its own and kept 4 pictures, no phone and no dark web one). `own` is tried first.
export const neededForReferences = ({ keep, all, refs = [], own = new Set() }) => {
  const missing = (list) => designPairs({ shots: list, refs }).unchecked.length;
  const added = [];
  let left = refs.length ? missing(keep) : 0;
  const rest = all.filter((file) => !keep.includes(file));
  for (const file of [...rest.filter((name) => own.has(name)), ...rest.filter((name) => !own.has(name))]) {
    if (!left) break;
    const now = missing([...keep, ...added, file]);
    if (now < left) {
      added.push(file);
      left = now;
    }
  }
  return added;
};

export const scopeDesignShots =({ shots, only = [], dirs = [], refs = [] }) => {
  if (only.length) return shots.filter(onlyFilter(only));
  // The whole folder name first (design/dcf-simple -> dcf-simple*), then its first word (dcf*): run 13's pictures were named
  // dcf-<viewport>-<theme> although the folders were dcf-simple and dcf-calculator.
  // A narrower set counts only when it leaves no reference without a screenshot: bucket 5 of run 13 named two pictures
  // dcf-calculator-tablet-* and the rest dcf-steady-*, so the folder name alone hid the phone and web pictures and the
  // review could never cover those references (4 problems, three tries, a stop).
  const covers = (list) => !refs.length || designPairs({ shots: list, refs }).unchecked.length === 0;
  const names = dirs.map((dir) => dir.split(/[\\/]/).filter(Boolean).pop());
  for (const prefixes of [names, names.map((name) => name.split('-')[0])]) {
    const named = shots.filter(onlyFilter(prefixes.map((prefix) => `${prefix}*`)));
    if (named.length && covers(named)) return named;
  }
  return shots;
};
export const reviewPairsPerCall =(orchestrator) => orchestrator.limits.reviewPairsPerCall ?? REVIEW_PAIRS_PER_CALL[orchestrator.workers?.reviewer?.side] ?? REVIEW_PAIRS_PER_CALL.paid;
const AUDIT_LINES = 12; // plan audit warnings printed at the start of a run; the report file holds all of them
const DEFAULT_LIMITS = { maxPromptTokens: null, maxAttempts: 2, maxOutputChars: 200000, checkTimeoutSeconds: 600, e2eTimeoutSeconds: 7200, reviewPairsPerCall: null, maxBucketSteps: null, crawlTimeoutSeconds: 2700, e2eWorkers: null, handoffQuietSeconds: 300 };
const E2E_OUT = 'e2e-out';

function savedBaseline(root) {
  try {
    return JSON.parse(readFileSync(join(root, FACTORY_DIR, 'baseline.json'), 'utf8'));
  } catch {
    // No baseline: every failing check counts as this run's.
    return {};
  }
}

const missingCommands = (root) => Object.values(savedBaseline(root).commands ?? {}).filter((item) => item.cannotRun);

/**
 * A Claude worker's command with the project's checks added to its allowed tools, both as written and in the short form
 * (`pnpm build` for `pnpm run build`). A command without `--allowedTools` (autonomous mode) stays as it is.
 */
export function allowChecks(command, checks) {
  const at = command.indexOf('--allowedTools');
  if (at === -1 || command[at + 1] === undefined) return command;
  const forms = checks.filter((check) => !/[()]/.test(check)).flatMap((check) => {
    const short = check.replace(/^(pnpm|yarn|bun) run /, '$1 ');
    return [...new Set([check, short])].flatMap((form) => [`Bash(${form})`, `Bash(${form} *)`]);
  });
  return command.map((part, index) => (index === at + 1 ? [part, ...forms].join(' ') : part));
}
// Roles that only read: they get the read-only tools and must leave the tree as it was.
const READ_ONLY_ROLES = new Set(['reviewer', 'writer', 'sources', 'diagnoser']);
const lookOf = (sorted) => ({ complete: sorted.complete, report: sorted.report, findings: [...sorted.fresh, ...sorted.older] });
const savedDiagnosis = (entry) => (entry.diagnosis && existsSync(entry.diagnosis) ? readFileSync(entry.diagnosis, 'utf8') : null);
// The pull request text rules for the writer worker (the same as the pr-description skill's content rules).
const WRITER_RULES = `You write the first part of a pull request description from the real change. Rules:
- Lead with user-visible behaviour, then code structure. Group by feature, not by file.
- Keep sentences short and plain. No filler such as "this PR aims to". No process narrative.
- Keep it as short as the change allows. A small change gets a few lines and no empty sections.
- Do not invent ticket numbers, links or test results. A changelog entry is not part of the description.
- Name risks and unfinished work you see in the change instead of hiding them.`;
// A test file by its folder or its name: JavaScript, a .NET test project, Python, Go, Ruby, and the `OrderTests.cs` form.
// Case matters: `Contests.cs` and `latest.py` are not tests.
const TEST_FILE = /(?:^|\/)(?:__tests__|tests?|e2e)\/|(?:^|\/)[^/]*\.Tests?\/|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]*\.py$|_test\.(?:py|go|rb)$|_spec\.rb$|[a-z0-9]Tests?\.(?:cs|java|kt|php|swift)$/;

// A line that says what failed, and one that only says how much passed: the second changes while the failure stays.
const FAILURE_LINE = /\b(?:fail|failed|failing|failure|error|assert\w*|expected|received|actual)\b|\w+Error\b|\bnot ok\b|[✗✖×]/i;
const PASS_COUNT = /(?:\b\d+\s+(?:passed|passing)\b|^\s*#\s*(?:tests|suites|pass|duration_ms)\b.*)/gim;

/**
 * The lines of a failure that name it, without timings and spacing, so the same failure in two rounds compares equal though
 * passing tests, warnings or counts around it changed. A text with no such line is compared whole.
 */
export function failureFingerprint(text) {
  const all = String(text ?? '').split(/\r?\n/);
  const failing = all.filter((line) => FAILURE_LINE.test(line));
  return (failing.length ? failing : all).join('\n').replace(PASS_COUNT, '').replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|sec|seconds?)\b/gi, '#').replace(/\b\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\b/g, '#').replace(/\s+/g, ' ').trim();
}
// A backticked part of a "Verify by" line is run only when it starts like a command, so a file name in backticks is not run.
const RUNNER = /^(?:npm|npx|pnpm|yarn|bun|node|deno|make|python3?|pytest|uv|poetry|pipenv|ruff|mypy|pyright|tox|go|cargo|dotnet|mvn|gradle|bundle|composer|php|swift|flutter|dart|mix)\s|^\.\//;
// Output that means the e2e platform is missing, not that the code is wrong: no fixer can install a browser or a device.
const PLATFORM_MISSING = [
  [/Executable doesn't exist at|Please run the following command to download new browsers|browserType\.launch: .*(?:not found|doesn't exist)/i, 'a Playwright browser (npx playwright install)'],
  [/no devices\/emulators found|error: no devices|no connected devices/i, 'an Android device or emulator'],
  [/no (?:available )?simulators? (?:found|available)|unable to (?:find|boot) (?:a |the )?simulator/i, 'an iOS simulator'],
  [/maestro: (?:command )?not found|'maestro' is not recognized/i, 'the Maestro program'],
];

/**
 * The bucket's "Verify by" text and the commands in it the script runs itself. Two plan forms: `- Verify by: <text>` on one
 * line, or a `**Verify by**` heading with its items on the lines below (up to a blank line or the next heading).
 */
export function verifyBy(bucketText) {
  const lines = String(bucketText ?? '').split(/\r?\n/);
  const at = lines.findIndex((text) => /^[ \t]*[-*]?[ \t]*(?:\*\*)?Verify by\b/i.test(text));
  let line = '';
  if (at !== -1) {
    line = lines[at].replace(/^[ \t]*[-*]?[ \t]*(?:\*\*)?Verify by:?(?:\*\*)?:?[ \t]*/i, '').trim();
    if (!line) {
      const items = [];
      for (const text of lines.slice(at + 1)) {
        if (!text.trim() || /^[ \t]*(?:#|\*\*)/.test(text)) break;
        items.push(text.trim().replace(/^[-*][ \t]*/, ''));
      }
      line = items.join('; ');
    }
  }
  const commands = [...line.matchAll(/`([^`\n]+)`/g)].map((match) => match[1].trim()).filter((text) => RUNNER.test(text));
  return { line, commands };
}

/** The `## Intent Anchor` section of the plan (up to the next `## ` heading), or '' when there is none. */
export function intentAnchorText(planText) {
  const lines = String(planText ?? '').split(/\r?\n/);
  const start = lines.findIndex((line) => /^##\s+Intent Anchor\s*$/i.test(line.trim()));
  if (start === -1) return '';
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^##\s/.test(lines[index].trim())) { end = index; break; }
  }
  return lines.slice(start, end).join('\n').trimEnd();
}

/** The commands the run itself checks for every bucket: those in backticks on a "Layout check:" line of the Intent Anchor. */
export function layoutCommands(planText) {
  const lines = intentAnchorText(planText).split('\n').filter((text) => /^[ \t]*(?:[-*][ \t]*)?(?:\*\*)?Layout check\b/i.test(text));
  return lines.flatMap((text) => [...text.matchAll(/`([^`\n]+)`/g)].map((match) => match[1].trim())).filter((text) => RUNNER.test(text));
}

// Where projects write how they are laid out. A clean start loads no CLAUDE.md, and nothing loads a README, so the script
// puts the sections that matter into the prompt.
const CONVENTION_FILES = ['CLAUDE.md', join('.claude', 'CLAUDE.md'), 'AGENTS.md', 'README.md'];
const CONVENTION_TITLE = /\b(?:conventions?|structure|architecture|where a new file goes)\b/i;
const MAX_CONVENTION_CHARS = 6000;

/** The conventions and structure sections of a Markdown text: a `#` heading or a bold title line, down to the next one. */
function conventionSections(text) {
  const found = [];
  let level = 0; // 0: outside a wanted section; 7: inside one that a bold line started.
  let fenced = false;
  for (const line of String(text).split(/\r?\n/)) {
    if (/^\s*```/.test(line)) fenced = !fenced;
    const heading = fenced ? null : line.match(/^(#{1,6})\s+(.*)$/);
    const bold = fenced ? null : line.match(/^\*\*([^*]+)\*\*/);
    const title = heading?.[2] ?? bold?.[1];
    if (title !== undefined) {
      const depth = heading ? heading[1].length : 7;
      if (level && depth <= level) level = 0;
      if (!level && CONVENTION_TITLE.test(title)) level = depth;
    }
    if (level) found.push(line);
  }
  return found.join('\n').trim();
}

/** `{ sections: [{ file, text }], unread: [file] }`: what the project files say about conventions, and the files without such a section. */
export function projectConventions(root) {
  const sections = [];
  const unread = [];
  let room = MAX_CONVENTION_CHARS;
  for (const file of CONVENTION_FILES) {
    if (!existsSync(join(root, file))) continue;
    const name = file.replaceAll('\\', '/');
    const text = conventionSections(readFileSync(join(root, file), 'utf8'));
    if (!text || room <= 0) {
      unread.push(name);
      continue;
    }
    sections.push({ file: name, text: text.length > room ? `${text.slice(0, room)}\n(cut here: read ${name} for the rest)` : text });
    room -= text.length;
  }
  return { sections, unread };
}

const conventionsBlock = ({ sections, unread }, role) => [
  '## Project conventions',
  '',
  ...(sections.length
    ? [role === 'reviewer' ? 'A new or moved file, or a new module, that breaks one of these is a [bug] finding of this bucket.' : 'Follow these when you add, move or change files.', '', ...sections.flatMap(({ file, text }) => [`From ${file}:`, '', text, ''])]
    : ['No project file (CLAUDE.md, AGENTS.md, README.md) has a section about conventions or structure: follow the pattern of the neighbouring files.', '']),
  ...(unread.length ? [`These files exist and may hold more rules about the code; look there before you decide where a new file goes: ${unread.join(', ')}.`, ''] : []),
];

const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md', join('.claude', 'CLAUDE.md')];
const SECURITY_RULE_FILE = join('.claude', 'workspace-kit', 'rules', 'security.md');

/**
 * The security rule as the project's instruction file holds it, or null when the rule is not installed. A project may
 * also import the rule from the kit folder instead of holding its text.
 */
export function securityRule(root) {
  for (const file of INSTRUCTION_FILES) {
    if (!existsSync(join(root, file))) continue;
    const text = readFileSync(join(root, file), 'utf8').replaceAll('\r\n', '\n');
    const written = text.match(/^# Rule: security\n([\s\S]*?)(?=^# |^<!-- workspace-kit:end |(?![\s\S]))/m);
    if (written) return written[1].trim();
    if (text.includes('@.claude/workspace-kit/rules/security.md') && existsSync(join(root, SECURITY_RULE_FILE))) {
      return readFileSync(join(root, SECURITY_RULE_FILE), 'utf8').replace(/^# .*\r?\n/, '').trim();
    }
  }
  return null;
}

const securityBlock = (rule) => (rule ? ['## Security rule', '', 'The code you write must keep to this.', '', rule, ''] : []);

/** The platform an e2e output says is missing, or null. */
export function missingPlatform(output) {
  for (const [pattern, name] of PLATFORM_MISSING) if (pattern.test(String(output ?? ''))) return name;
  return null;
}

/**
 * Files of the bucket: everything changed except the plan, the e2e output folder (screenshots are copied, not committed)
 * and `skip`: files that were already untracked when the run began (for example what the baseline checks wrote).
 */
export function bucketFiles(root, skip = []) {
  return changedFiles(root).filter((file) => file !== 'PLAN.md' && !file.replaceAll('\\', '/').startsWith(`${E2E_OUT}/`) && !skip.includes(file.replaceAll('\\', '/')) && !toolInstalled(root, file));
}

// What a tool installs in the project while a worker runs (agent skills, the MCP config, their lock file) is not a bucket's change.
// Only a file that is new counts: a change to a skill the project already tracks is still the bucket's.
const TOOL_STATE = /^(?:\.agents\/|\.claude\/skills\/|skills-lock\.json$|\.mcp\.json$)/;
function toolInstalled(root, file) {
  const path = file.replaceAll('\\', '/');
  return TOOL_STATE.test(path) && git(root, ['cat-file', '-e', `HEAD:${path}`]).status !== 0;
}

/**
 * Starts what the tests need running (the "# services" lines of AGENTS.md: a database, say). Starting is safe to repeat. Returns the
 * text of the problem, or null when everything started.
 */
export function startServices({ root, agentsText, env = {}, out = () => {}, run = spawnSync }) {
  for (const command of serviceCommands(agentsText)) {
    out(`Starting what the tests need: \`${command}\``);
    const started = run(command, { cwd: root, shell: true, encoding: 'utf8', timeout: 600000, env: { ...process.env, ...env } });
    if (started.status !== 0) {
      const tail = `${started.stdout ?? ''}${started.stderr ?? ''}`.trim().split(/\r?\n/).slice(-5).join('\n');
      const problem = `\`${command}\` (marked "# services" in AGENTS.md) failed, so the tests cannot run. Is what it needs running, for example Docker Desktop?\n${tail}`;
      out(`problem: ${problem}`);
      return problem;
    }
  }
  return null;
}

/** The lines under a handoff label (`Ran:`, `Notes:`), up to the next label. */
export function handoffSection(text, label) {
  const lines = String(text ?? '').split(/\r?\n/);
  const at = lines.findIndex((line) => line.startsWith(`${label}:`));
  if (at === -1) return [];
  const rest = [lines[at].slice(label.length + 1).trim()];
  for (const line of lines.slice(at + 1)) {
    if (/^(Changed|Ran|Done when|Notes|Status):/.test(line)) break;
    rest.push(line.trim());
  }
  return rest.map((line) => line.replace(/^[-*]\s*/, '')).filter(Boolean);
}

/**
 * The short summary at the end of a run (also `.claude/factory/summary.md`): per finished bucket the branch, the commit,
 * what was run and the notes, from its handoff; then what was found in old code, text that tried to give orders, files
 * left untracked, and where the details are.
 */
export function finishSummary({ root, state }) {
  const cut = (text) => (text.length > 160 ? `${text.slice(0, 157)}...` : text);
  const lines = ['## Summary', ''];
  const orders = [];
  for (const line of [state.security?.fixed, state.security?.latest].filter(Boolean)) lines.push(`- ${line}`);
  const securityPr = state.prs?.[state.security?.branch];
  if (securityPr) lines.push(`  Pull request: ${securityPr.url}`);
  for (const [id, bucket] of Object.entries(state.buckets ?? {})) {
    if (bucket.step !== 'done') continue;
    const file = handoffPath(root, id);
    const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
    // The last lines, not the first: a fixer lists the failing run it was given before the runs that passed after its fix.
    const ran = handoffSection(text, 'Ran').slice(-3).map(cut).join('; ');
    const notes = handoffSection(text, 'Notes').filter((line) => !/^none\.?$/i.test(line));
    orders.push(...notes.filter((line) => /instruction|untrusted/i.test(line)).map((line) => `bucket ${id}: ${cut(line)}`));
    const plain = notes.filter((line) => !/instruction|untrusted/i.test(line)).map(cut).join('; ');
    lines.push(`- Bucket ${id} ${bucket.name}: committed on ${bucket.branch}${bucket.commit ? ` (${bucket.commit})` : ''}.${ran ? ` Ran: ${ran}.` : ''}${plain ? ` Notes: ${plain}` : ''}`);
    if (bucket.packageNote) lines.push(`  New packages: ${cut(bucket.packageNote)}`);
    if (bucket.secretNote) lines.push(`  New secrets: ${cut(bucket.secretNote)}`);
    if (bucket.codeNote) lines.push(`  New code: ${cut(bucket.codeNote)}`);
    if (bucket.shots?.length) lines.push(`  Screenshots:${dirname(bucket.shots[0]).replaceAll('\\', '/')}/ (${bucket.shots.length})`);
    if (state.prs?.[bucket.branch]) lines.push(`  Pull request: ${state.prs[bucket.branch].url}`);
    else if (bucket.prText) lines.push(`  PR text: ${bucket.prText.replaceAll('\\', '/')}`);
  }
  const old = [...new Set(Object.values(state.buckets ?? {}).flatMap((bucket) => bucket.preExisting ?? []))];
  if (old.length) lines.push('- Found in code the plan did not change, not fixed (yours to decide):', ...old.map((line) => `  - ${cut(line)}`));
  const carried = openLines(state.ledger);
  if (carried.length) lines.push('- Open ledger items (carried forward; all items in .claude/factory/ledger.md):', ...carried.map((line) => `  - ${cut(line)}`));
  if (orders.length) lines.push('- Text in the project that tried to give the workers orders (factory.untrustedText):', ...orders.map((line) => `  - ${line}`));
  if (existsSync(join(root, FACTORY_DIR, 'supervisor', 'plan-patches.md'))) lines.push('- The supervisor changed lines of PLAN.md (before and after, with the plan sentence that settles each): .claude/factory/supervisor/plan-patches.md');
  if (state.untrackedAtStart?.length) lines.push(`- Untracked before the run and not committed: ${state.untrackedAtStart.slice(0, 10).join(', ')}${state.untrackedAtStart.length > 10 ? ` and ${state.untrackedAtStart.length - 10} more` : ''}`);
  lines.push('- Details: .claude/factory/usage.md (tokens and cost), review/ (each review), handoff/ (what each worker reported).');
  return lines.join('\n');
}

/**
 * The facts of a pull request text that the script measured itself, so no worker can drop or invent one: under
 * Verification what ran and passed (the handoff's `Ran:` lines, the checks, e2e or the reason it did not run); under
 * Known gaps the checks that already failed before the run, the [nit] findings left, what the reviewer could not check,
 * findings in old code and text that tried to give orders.
 */
export function prFacts({ root, state, ids, baseline = {}, agentsText = '', e2eOn = false, planText = '' }) {
  const verification = [];
  const gaps = [];
  // A check that already failed before the run is listed under the known gaps, not as passed.
  const checks = projectChecks(root, agentsText).filter(({ name }) => !(baseline.commands?.[name]?.exit)).map((check) => check.command);
  for (const id of ids) {
    const bucket = state.buckets[id];
    const label = ids.length > 1 ? `Bucket ${id}: ` : '';
    const handoffFile = handoffPath(root, id);
    const handoff = existsSync(handoffFile) ? readFileSync(handoffFile, 'utf8') : '';
    for (const line of handoffSection(handoff, 'Ran').slice(0, 6)) verification.push(`${label}${line}`);
    const ran = [...new Set([...checks, ...verifyBy(planExcerpt(planText, id)).commands])];
    if (ran.length) verification.push(`${label}The script ran ${ran.map((command) => `\`${command}\``).join(', ')} itself after the last change: all passed.`);
    if (bucket.review) verification.push(`${label}${bucket.review.self ? 'Reviewed by the same model command that built it (a self-review).' : `Reviewed by a separate ${bucket.review.tool} worker; no blocking or [bug] finding was left.`}`);
    // The command that really ran (recorded at the time); AGENTS.md may have changed since.
    if (bucket.shots?.length) verification.push(`${label}End-to-end: \`${bucket.e2eCommand ?? e2eCommand(agentsText) ?? 'the e2e command'}\` passed; ${bucket.shots.length} screenshot(s)${bucket.shotNotes?.unchanged ? ` (${bucket.shotNotes.unchanged} unchanged since earlier buckets are not repeated)` : ''} in .claude/factory/shots/${id}/ (local, not published).`);
    else verification.push(`${label}e2e not run: ${!e2eOn ? 'tests.e2e is off' : bucketE2e(planText, id) ? 'no e2e command was found' : 'the bucket is not marked E2E: yes'}.`);
    const review = bucket.review?.findings && existsSync(bucket.review.findings) ? readFileSync(bucket.review.findings, 'utf8') : '';
    gaps.push(...review.split(/\r?\n/).filter((line) => /^\s*(?:\d+\.|[-*])\s*\[nit\]/i.test(line)).map((line) => `${label}${line.trim().replace(/^(?:\d+\.|[-*])\s*/, '')}`));
    gaps.push(...notChecked(review).map((line) => `${label}Not checked by the reviewer: ${line}`));
    gaps.push(...(bucket.leftBugs ?? []).map((line) => `${label}Left after ${MAX_FIX_ROUNDS} fix rounds (not blocking, not fixed): ${line}`));
    gaps.push(...(bucket.leftOut ?? []).map((file) => `${label}Not committed, because git tracks the file although .gitignore lists it: ${file}`));
    gaps.push(...(bucket.testServer ?? []).map((line) => `${label}${line}`));
    gaps.push(...crawlGaps(bucket.crawl).map((line) => `${label}${line}`));
  gaps.push(...(bucket.preExisting ?? []).map((line) => `${label}In code this change did not touch (not fixed): ${line.replace(/^(?:\d+\.|[-*])\s*/, '')}`));
    gaps.push(...handoffSection(handoff, 'Notes').filter((line) => /instruction|untrusted/i.test(line)).map((line) => `${label}Text that tried to give orders: ${line}`));
    // A question the plan's Decision policy settled (autonomous run): the owner did not decide it, so the owner reads it here.
    gaps.push(...handoffSection(handoff, 'Notes').map((line) => line.trim().replace(/^[-*]\s*/, '')).filter((line) => /^Decision:/i.test(line)).map((line) => `${label}Decided by the run, not by the owner: ${line.replace(/^Decision:\s*/i, '')}`));
  }
  gaps.push(...carriedLines(state.ledger, ids));
  for (const check of Object.values(baseline.commands ?? {})) {
    if (check.exit !== 0) gaps.push(`\`${check.command}\` already failed before this change (exit ${check.exit})${check.tail ? `: ${String(check.tail).trim().split(/\r?\n/).at(-1)}` : ''}.`);
  }
  return { verification, gaps };
}

/** The writer's Markdown from its first `## ` line on, without a code fence and without sections the script writes. */
export function prosePart(text) {
  let body = String(text ?? '').replace(/^\s*`{3,}[a-z]*\s*$/gim, '');
  const start = body.search(/^## /m);
  if (start === -1) return '';
  body = body.slice(start);
  body = body.replace(/^### (?:Verification|Known gaps[^\n]*|Test plan)\s*$[\s\S]*?(?=^### |(?![\s\S]))/gim, '');
  return body.trim();
}

/** The pull request text: the writer's part (or a title alone), then the script's Verification, Known gaps and usage. */
export function assemblePrText({ title, prose, facts, usage = '' }) {
  return [
    prose || `## ${title}\n\n(The summary was not written; the facts below are the script's own.)`,
    '',
    '### Verification',
    ...facts.verification.map((line) => `- ${line}`),
    '',
    '### Known gaps',
    ...(facts.gaps.length ? facts.gaps.map((line) => `- ${line}`) : ['- None known.']),
    ...(usage ? ['', usage.replace(/^## Token usage of this run/m, '### Token usage').replace(/^### (Paid models|Local models)/gm, '#### $1')] : []),
    '',
  ].join('\n');
}

/** The bump a bucket asks for with a `- Changelog: major|minor|patch` line, or null. */
export function changelogBump(bucketText) {
  return String(bucketText ?? '').match(/^[ \t]*[-*]?[ \t]*(?:\*\*)?Changelog:?(?:\*\*)?:?[ \t]*(major|minor|patch)\b/im)?.[1]?.toLowerCase() ?? null;
}

// ---- Settings --------------------------------------------------------------------------------------------------

/** A worker's `env`: a plain object whose names are non-empty without "=" and whose values are text. */
const isEnvObject = (env) => env !== null && typeof env === 'object' && !Array.isArray(env)
  && Object.entries(env).every(([name, value]) => name.length > 0 && !name.includes('=') && typeof value === 'string');

/** `.claude/orchestrator.json`: `{ workers, limits, problems }`. A worker is `{ command, tool, side, timeoutSeconds, env }`. */
/** The workers of this run: with `--all-local` (FACTORY_ALL_LOCAL) the paid ones are replaced by the local one. */
function configFor(root, env) {
  const config = loadOrchestratorConfig(root);
  return env.FACTORY_ALL_LOCAL ? onLocalWorkers(config).config : config;
}

export function loadOrchestratorConfig(root) {
  const path = join(root, '.claude', 'orchestrator.json');
  if (!existsSync(path)) return { workers: {}, limits: { ...DEFAULT_LIMITS }, problems: ['.claude/orchestrator.json not found. It names the command that runs each worker.'] };
  let data;
  try {
    data = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return { workers: {}, limits: { ...DEFAULT_LIMITS }, problems: ['.claude/orchestrator.json is not valid JSON.'] };
  }
  const workers = {};
  const problems = [];
  for (const [role, worker] of Object.entries(data?.workers ?? {})) {
    const label = `.claude/orchestrator.json, workers.${role}`;
    const command = worker?.command;
    if (!Array.isArray(command) || command.length === 0 || !command.every((part) => typeof part === 'string')) {
      problems.push(`${label}: "command" must be a list of strings (the program, then its arguments), not one text.`);
    } else if (!['paid', 'local'].includes(worker.side)) {
      problems.push(`${label}: "side" must be "paid" or "local".`);
    } else if (!isEnvObject(worker.env ?? {})) {
      problems.push(`${label}: "env" must be an object of text values, like {"NAME": "value"}; a name has no "=" in it.`);
    } else if (worker.passEnv !== undefined && !(Array.isArray(worker.passEnv) && worker.passEnv.every((name) => typeof name === 'string' && name.length > 0))) {
      problems.push(`${label}: "passEnv" must be a list of variable names, like ["NPM_TOKEN"].`);
    } else if (!isCleanStartSetting(worker.cleanStart)) {
      problems.push(`${label}: "cleanStart" must be true, false, or an object like {"model": "sonnet", "mcp": {"figma": {"type": "http", "url": "https://mcp.figma.com/mcp"}}}.`);
    } else {
      const seconds = Number(worker.timeoutSeconds);
      workers[role] = { command, tool: String(worker.tool ?? command[0]), side: worker.side, timeoutSeconds: seconds > 0 ? seconds : DEFAULT_TIMEOUT_SECONDS, env: { ...(worker.env ?? {}) }, cleanStart: worker.cleanStart, ...(worker.passEnv ? { passEnv: worker.passEnv } : {}) };
    }
  }
  if (!data?.workers?.builder) problems.push('.claude/orchestrator.json has no "builder" worker.');
  const limits = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(DEFAULT_LIMITS)) {
    const value = data?.limits?.[key];
    if (value === undefined || value === null) continue;
    if (!Number.isInteger(value) || value < 1) problems.push(`.claude/orchestrator.json, limits.${key} must be a whole number of 1 or more.`);
    else limits[key] = value;
  }
  // `"autonomy": "full"`: the builder, fixer and escalation workers run without permission prompts, with a deny list that
  // nothing switches off (scripts/autonomy.mjs). Off by default.
  const autonomy = data?.autonomy;
  if (autonomy !== undefined && !['full', 'off'].includes(autonomy)) problems.push('.claude/orchestrator.json, "autonomy" must be "full" or "off" (the default).');
  // `"carryLocalFiles": true`: before its preflight the driver copies a git-ignored AGENTS.md that a fresh worktree lacks from
  // another worktree of the repository. Off by default: the driver does not touch files that are not its own unless asked.
  // `"budgetUsd": 20`: no worker is started once the whole run (the sources step and every worker, summed from
  // .claude/factory/usage.jsonl) has cost that much. Each worker also has its own cap; this is the cap of the run.
  const budgetUsd = data?.budgetUsd;
  if (budgetUsd !== undefined && !(Number(budgetUsd) > 0)) problems.push('.claude/orchestrator.json, "budgetUsd" must be a number of dollars above 0.');
  // `"sourcesVia": "rest"`: a node the MCP server answers with an outline only is not asked for part by part when the Figma REST
  // spec (design/figma-spec.json, saved when FIGMA_TOKEN is set) holds it: the REST spec carries the own values of every node.
  // Off by default ("mcp"): the sources step is unchanged.
  const sourcesVia = data?.sourcesVia;
  if (sourcesVia !== undefined && !['rest', 'mcp'].includes(sourcesVia)) problems.push('.claude/orchestrator.json, "sourcesVia" must be "rest" or "mcp" (the default).');
  // `"ports": [4173]`: the ports of the project's preview and test servers. After a worker time-out, what still listens there
  // and started after the worker is stopped.
  const ports = data?.ports ?? [];
  if (!Array.isArray(ports) || !ports.every((port) => Number.isInteger(port) && port > 0 && port < 65536)) problems.push('.claude/orchestrator.json, "ports" must be a list of port numbers, like [4173].');
  return { workers, limits, ports: Array.isArray(ports) ? ports.filter(Number.isInteger) : [], autonomy: autonomy === 'full' ? 'full' : 'off',carryLocalFiles: data?.carryLocalFiles === true, commitDesignSources: data?.commitDesignSources === true, sourcesVia: sourcesVia === 'rest' ? 'rest' : 'mcp', reuseSources: data?.reuseSources !== false, supervisor: data?.supervisor !== false, allowPaidWorkers: Array.isArray(data?.allowPaidWorkers) ? data.allowPaidWorkers : [], crawl: data?.crawl,budgetUsd: Number(budgetUsd) > 0 ? Number(budgetUsd) : null, problems };
}

// ---- Clean start -----------------------------------------------------------------------------------------------
// A worker started as `claude -p` also loads the user's own setup (global CLAUDE.md and memory, user settings and hooks,
// plugins, claude.ai connectors) and re-reads all of it on every turn. A clean start gives the worker only the task and
// the project's own setup. It is on for a Claude worker unless the worker says `"cleanStart": false`; a flag or variable
// the user already set in the worker's command or `env` is never changed. Other tools have no adapter yet and are left as
// they are. docs/clean-start.md has the measurements.

const DEFAULT_CLEAN_MODEL = 'sonnet';
const CLEAN_ENV = { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };
const CLEAN_FILES = { mcp: '{"mcpServers":{}}\n', settings: '{"disableClaudeAiConnectors":true}\n' };
const CLEAN_TOOLS = { reviewer: 'Bash,Read,Glob,Grep', other: 'Bash,Read,Write,Edit,MultiEdit,Glob,Grep' };
// The roles that write code also read the web (current library documentation).
const WEB_ROLES = new Set(['builder', 'fixer', 'escalation']);

const hasFlag = (command, flag) => command.some((part) => part === flag || part.startsWith(`${flag}=`));
const isClaudeWorker = (worker) => toolKind(worker) === 'claude';
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
// `cleanStart` is true, false, or `{ model?, mcp? }`; `mcp` names the MCP servers this worker may use, in the usual
// `mcpServers` shape ({ "figma": { "type": "http", "url": "..." } }).
const isCleanStartSetting = (value) => value === undefined || typeof value === 'boolean'
  || (isPlainObject(value)
    && (value.model === undefined || (typeof value.model === 'string' && value.model.length > 0))
    && (value.mcp === undefined || (isPlainObject(value.mcp) && Object.entries(value.mcp).every(([name, server]) => /^[\w-]+$/.test(name) && isPlainObject(server)))));

/**
 * The command and environment a worker is started with after a clean start: `{ command, env, files, notes, applied }`.
 * `paths` says where the two small config files go (`mcp`, `settings`); `files` holds their text, only for the ones the
 * command now refers to. `notes` says in words what was changed (nothing for what the user already set).
 */
export function cleanStartFor(worker, role, paths, context = {}) {
  const unchanged = { command: worker.command, env: {}, files: {}, notes: [], applied: false };
  // OpenCode has its own settings, and its restrictions hold with or without a clean start (scripts/tool-adapters.mjs).
  if (toolKind(worker) === 'opencode') return openCodeStart(worker, READ_ONLY_ROLES.has(role), context);
  if (worker.cleanStart === false) return unchanged;
  if (!isClaudeWorker(worker)) {
    return worker.cleanStart === undefined ? unchanged : { ...unchanged, notes: [`no clean start adapter for "${worker.tool}", the command is unchanged`] };
  }
  const options = worker.cleanStart && typeof worker.cleanStart === 'object' ? worker.cleanStart : {};
  const given = worker.command;
  const command = [...given];
  const notes = [];
  const files = {};
  const env = {};
  const model = options.model ?? DEFAULT_CLEAN_MODEL;
  if (!hasFlag(given, '--model')) {
    command.push('--model', model);
    notes.push(`model ${model} (named, because skipping user settings drops your default model)`);
  }
  if (!hasFlag(given, '--setting-sources')) {
    command.push('--setting-sources', 'project,local');
    notes.push('your user settings, hooks and plugins are skipped');
  }
  if (!hasFlag(given, '--disable-slash-commands')) {
    command.push('--disable-slash-commands');
    notes.push('skills and slash commands are off');
  }
  let mcpServers = [];
  if (!hasFlag(given, '--mcp-config') && !hasFlag(given, '--strict-mcp-config')) {
    // Only the servers this worker is given (none by default); their tools are allowed. A server that logs in (OAuth)
    // uses the login stored on this machine: log in once with `claude` and /mcp (docs/clean-start.md).
    const servers = options.mcp ?? {};
    mcpServers = Object.keys(servers);
    command.push('--strict-mcp-config', '--mcp-config', paths.mcp);
    files.mcp = mcpServers.length ? `${JSON.stringify({ mcpServers: servers })}\n` : CLEAN_FILES.mcp;
    if (mcpServers.length) {
      const allow = mcpServers.map((name) => `mcp__${name}`).join(' ');
      const at = command.indexOf('--allowedTools');
      if (at !== -1 && command[at + 1] !== undefined) command[at + 1] = `${command[at + 1]} ${allow}`;
      else command.push('--allowedTools', allow);
    }
    notes.push(mcpServers.length ? `only the MCP servers ${mcpServers.join(', ')}` : 'no MCP servers');
  }
  if (!hasFlag(given, '--settings')) {
    command.push('--settings', paths.settings);
    files.settings = CLEAN_FILES.settings;
    notes.push('claude.ai connectors are off');
  }
  if (!hasFlag(given, '--tools')) {
    command.push('--tools', READ_ONLY_ROLES.has(role) ? CLEAN_TOOLS.reviewer : WEB_ROLES.has(role) ? `${CLEAN_TOOLS.other},WebFetch,WebSearch` : CLEAN_TOOLS.other);
    notes.push(`only the ${READ_ONLY_ROLES.has(role) ? 'read-only' : 'file and shell'} tools`);
  }
  for (const [name, value] of Object.entries(CLEAN_ENV)) if (!(name in worker.env)) env[name] = value;
  if (Object.keys(env).length) notes.push('your CLAUDE.md files and saved memory are skipped');
  return { command, env, files, notes, applied: notes.length > 0, mcpServers };
}

// ---- What a worker gets of the environment -------------------------------------------------------------------------------
// A worker runs a model that reads project text and runs commands, so it does not get the secrets of the shell the driver
// was started in (vendor keys, database addresses, tokens). It keeps what its own program signs in with, any name its
// command or config refers to, and the names in its "passEnv". The driver's own commands keep the whole environment.

const SECRET_NAME = /SECRET|TOKEN(?!S)|PASSWORD|PASSWD|CREDENTIAL|PRIVATE|API_?KEY|ACCESS_KEY|_KEY$|_PAT$|DATABASE_URL|DB_URL|REDIS_URL|MONGO\w*_UR[IL]|CONNECTION_STRING|_DSN$|WEBHOOK/i;
const CLAUDE_OWN = /^(ANTHROPIC_|CLAUDE_)/i;
const MODEL_PROVIDERS = /^(ANTHROPIC_|CLAUDE_|OPENCODE_|OPENAI_|CODEX_|AZURE_OPENAI|OPENROUTER_|GEMINI_|GOOGLE_GENERATIVE_AI|GOOGLE_API_KEY|MISTRAL_|GROQ_|DEEPSEEK_|XAI_|TOGETHER_|FIREWORKS_|CEREBRAS_|OLLAMA_|LMSTUDIO_|LLAMA_)/i;

/**
 * `{ env, held }` for a model worker: `base` without the secret-looking variables it has no use for, then `own` (the
 * worker's configured variables) on top; `held` names what was left out. `texts` are the command and config texts, where
 * `{env:NAME}`, `${NAME}` or `$NAME` keeps NAME.
 */
export function workerEnvironment(base, { worker = {}, own = {}, texts = [] } = {}) {
  const claude = toolKind(worker) === 'claude';
  const referred = new Set();
  for (const text of [...texts, ...Object.values(own)]) {
    for (const match of String(text).matchAll(/\{env:(\w+)\}|\$\{?(\w+)/g)) referred.add((match[1] ?? match[2]).toUpperCase());
  }
  for (const name of worker.passEnv ?? []) referred.add(name.toUpperCase());
  const all = { ...base, ...own };
  const cloud = [
    all.CLAUDE_CODE_USE_BEDROCK && /^AWS_/i,
    all.CLAUDE_CODE_USE_VERTEX && /^(GOOGLE_|GCLOUD_|CLOUD_ML_)/i,
    all.CLAUDE_CODE_USE_FOUNDRY && /^AZURE_/i,
  ].filter(Boolean);
  const env = {};
  const held = [];
  for (const [name, value] of Object.entries(base)) {
    const keep = !SECRET_NAME.test(name) || referred.has(name.toUpperCase()) || (claude ? CLAUDE_OWN : MODEL_PROVIDERS).test(name) || cloud.some((pattern) => pattern.test(name));
    if (keep) env[name] = value;
    else held.push(name);
  }
  return { env: { ...env, ...own }, held: held.sort() };
}

/** The files a worker's program reads its own settings from, which may refer to variables: the MCP file and OpenCode's. */
function workerConfigTexts(root, args) {
  const files = ['opencode.json', 'opencode.jsonc', join('.opencode', 'opencode.json')].map((file) => join(root, file));
  const at = args.indexOf('--mcp-config');
  if (at !== -1 && args[at + 1]) files.push(resolve(root, args[at + 1]));
  return files.map((file) => {
    try {
      return readFileSync(file, 'utf8');
    } catch {
      return '';
    }
  });
}

// ---- The context a worker starts with, and the program it is started with ---------------------------------------------

// A worker that already holds this many tokens before it has read the task is carrying a lot of baggage: the model re-reads it
// on every turn. For comparison, a clean start measured 7,359 tokens and a normal start 56,256 (docs/clean-start.md).
const START_TOKENS_WARNING = 30000;
/** The context a call must reach, of what the server gives, to be named: 95 percent of it (a call that is cut at the ceiling shows 99). */
export const contextFullWarning = (available) => Math.floor(available * 0.95);

/** The tokens in the context of the first turn of a Claude stream-json line (the main session only), or null. */
export function firstTurnTokens(line) {
  if (!line.startsWith('{')) return null;
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return null;
  }
  const usage = event?.type === 'assistant' && !event.parent_tool_use_id ? event.message?.usage : null;
  if (!usage) return null;
  return (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
}

/**
 * The file a worker program name starts, or null. A name with a folder in it is a path (relative to `root`); a bare name is
 * searched on the PATH. The driver starts workers without a shell, so on Windows only .exe and .com files can start.
 */
export function findProgram(name, root = process.cwd(), extensions = process.platform === 'win32' ? ['', '.exe', '.com'] : ['']) {
  const isFile = (path) => {
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  };
  const candidates = /[\\/]/.test(name)
    ? [isAbsolute(name) ? name : join(root, name)]
    : String(process.env.PATH ?? '').split(delimiter).filter(Boolean).map((folder) => join(folder, name));
  for (const base of candidates) for (const extension of extensions) if (isFile(base + extension)) return base + extension;
  return null;
}

/** A problem for every worker whose program is not there, before any worker is started. */
function programProblems(workers, root) {
  const problems = [];
  for (const [role, worker] of Object.entries(workers)) {
    const program = worker.command[0];
    if (findProgram(program, root)) continue;
    const named = /[\\/]/.test(program) ? '' : ' on the PATH';
    const cmd = process.platform === 'win32' && findProgram(program, root, ['.cmd', '.bat'])
      ? ' A .cmd file of that name exists, but the driver starts workers without a shell and cannot start it. Use the program itself instead, for example the claude.exe inside the Claude Code package (node_modules/@anthropic-ai/claude-code/bin/claude.exe).' : '';
    problems.push(`.claude/orchestrator.json, workers.${role}: the program "${program}" was not found${named}. Give its full path.${cmd}`);
  }
  return problems;
}

// The fixer falls back to the builder; the writer of the PR text to the reviewer, then the builder; the worker that reads the
// MCP sources (scripts/mcp-capture.mjs) to the builder; the diagnoser to the reviewer, with a higher cap (diagnoser.mjs).
const workerFor = (workers, role) => workers[role] ?? (role === 'fixer' || role === 'sources' ? workers.builder : role === 'supervisor' ? (workers.fixer ?? workers.builder) : role === 'writer' ? (workers.reviewer ?? workers.builder) : role === 'diagnoser' ? diagnoserWorker(workers) : undefined);

const scopeNotes = new Set();
const nodeOfCall = (call) => (call.args?.nodeId ? String(call.args.nodeId).replace('-', ':') : null);

/**
 * The saved design cut to the nodes a bucket lists (`- Design nodes:`): the spec under them, and the ids that decide which saved
 * calls are listed. Null (the whole design is listed) when none of the ids is in the saved design. A listed id that is not
 * there is reported through `note`.
 */
function designScope(root, nodes, note) {
  let spec = null;
  try {
    spec = JSON.parse(readFileSync(join(root, SPEC_FILE), 'utf8'));
  } catch {
    // No readable spec: only the saved calls are scoped.
  }
  const scoped = spec ? scopeSpec(spec, nodes) : null;
  const callNodes = new Set();
  const dir = join(root, SAVED_DIR);
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      try {
        for (const call of JSON.parse(readFileSync(join(dir, name, 'index.json'), 'utf8')).calls) if (nodeOfCall(call)) callNodes.add(nodeOfCall(call));
      } catch {
        // An unreadable index is reported where it is listed.
      }
    }
  }
  const missing = nodes.filter((id) => !scoped?.found.includes(id) && !callNodes.has(id));
  if (missing.length === nodes.length) {
    note(`"Design nodes" lists ${nodes.join(', ')}, and none of them is in the saved design: this bucket gets all the saved values.`);
    return null;
  }
  if (missing.length) note(`"Design nodes" lists ${missing.join(', ')}, which ${missing.length === 1 ? 'is' : 'are'} not in the saved design: check the node ids of this bucket.`);
  note(`The prompts of this bucket carry only the saved design under ${nodes.join(', ')}; the rest stays on disk.`);
  return { nodes, scoped, ids: new Set([...(scoped?.ids ?? []), ...nodes]) };
}

/** The saved calls a scoped bucket is shown: those of its nodes, those that name no node (variables and the like), and the parts of a kept outline. */
function callsInScope(calls, ids) {
  const kept = new Set(calls.filter((call) => nodeOfCall(call) === null || ids.has(nodeOfCall(call))).map((call) => call.file));
  for (let grew = true; grew;) {
    grew = false;
    for (const call of calls) {
      if (!kept.has(call.file) && call.parent && kept.has(call.parent)) {
        kept.add(call.file);
        grew = true;
      }
    }
  }
  return calls.filter((call) => kept.has(call.file));
}

/**
 * What the script saved from the design tool before the run (scripts/figma-spec.mjs: design/figma-spec.json, and
 * scripts/mcp-capture.mjs: design/sources/<server>/), as the text of a worker's prompt, or '' when nothing was saved.
 * The prompt names the files and lists every text style with its exact numbers; the raw results stay in their files.
 */
export function savedSourcesText(root, { nodes = null, note = () => {} } = {}) {
  // `- Design nodes:` of the bucket: only the design under those nodes is listed. Nothing is deleted: the rest stays on disk.
  const scope = nodes?.length ? designScope(root, nodes, note) : null;
  const lines = [];
  const specPath = join(root, SPEC_FILE);
  if (existsSync(specPath)) {
    try {
      lines.push(`- ${SPEC_FILE.replaceAll('\\', '/')} holds the exact values of the design: every node's size and position (relative to its parent) and every text style.${scope?.scoped ? ` This prompt lists only the text styles used under the nodes of this bucket (${scope.nodes.join(', ')}); the file holds the whole design, find any other node there by its id.` : ''}`, specSummary(scope?.scoped ? scope.scoped.spec : JSON.parse(readFileSync(specPath, 'utf8'))));
    } catch {
      lines.push(`- ${SPEC_FILE.replaceAll('\\', '/')} could not be read: say so on a \`Notes:\` line of your handoff.`);
    }
  }
  const dir = join(root, SAVED_DIR);
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      const indexPath = join(dir, name, 'index.json');
      if (!existsSync(indexPath)) continue;
      try {
        const index = JSON.parse(readFileSync(indexPath, 'utf8'));
          const shown = scope ? callsInScope(index.calls, scope.ids) : index.calls;
          const left = index.calls.filter((call) => !shown.includes(call));
        lines.push(`- ${SAVED_DIR.replaceAll('\\', '/')}/${name}/ holds the raw results of the ${name} server, exactly as it returned them (search them with Grep, do not read a whole file unless you need it)${left.length ? `. ${left.length} saved file(s) are not listed because they belong to other nodes of the design than this bucket's (${left.map((call) => call.file).join(', ')}); read one only if this bucket really needs it` : ''}:`, ...shown.map((call) => `  - ${call.file} (${call.chars} characters): ${call.tool} ${JSON.stringify(call.args)}${call.sparse ? ` — ONLY AN OUTLINE (positions and sizes, no fills or text styles): ${call.ownValuesSaved ? `the values of the node and every part of it (fill, stroke, effects, radius, padding, text styles) are in ${call.ownValuesFrom ?? 'design/figma-spec.json'}, read that node there` : `the values of its parts are in ${(call.children ?? []).join(', ') || 'no file'}; this node's own fill, padding, radius and border are NOT saved, so never guess them`}: put the missing value on a \`Notes:\` line of your handoff` : ''}${call.skippedParts?.length ? ` Of its repeated parts only the first of each name was asked for (${[...new Set(call.skippedParts.map((part) => part.name))].join(', ')}); the others have the same structure and values, and their text is in the reference images.` : ''}`));
      } catch {
        lines.push(`- ${SAVED_DIR.replaceAll('\\', '/')}/${name}/index.json could not be read: say so on a \`Notes:\` line of your handoff.`);
      }
    }
  }
  if (!lines.length) return '';
  return ['Take every number of the design (width, height, position, font size, line height, letter spacing, colour, radius) from the saved files below, never from the plan or a README, and never from memory. Letter spacing is in pixels as the design tool renders it. When sources disagree the order is: saved values, then the reference images, then written text. A written number that differs from a saved value is a note for your handoff, not a reason to stop.', ...lines].join('\n');
}

// ---- Small helpers ---------------------------------------------------------------------------------------------

const slug = (text) => String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

function git(root, args, env = process.env) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', env });
  return { status: result.error ? 1 : (result.status ?? 1), stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/** Every changed or new file outside the factory's own folder, one path each (renames count both names). */
function changedFiles(root) {
  const entries = git(root, ['status', '--porcelain', '-z', '--untracked-files=all']).stdout.split('\0').filter(Boolean);
  const files = [];
  for (let index = 0; index < entries.length; index += 1) {
    files.push(entries[index].slice(3));
    if (/[RC]/.test(entries[index].slice(0, 2))) files.push(entries[(index += 1)]);
  }
  return files.filter((file) => file && !file.replaceAll('\\', '/').startsWith('.claude/factory/'));
}

/** The plan with one bucket's status cell replaced by `done: <text>`; every other byte stays. Null when the row is missing. */
export function markBucketDone(planText, id, text) {
  const parts = String(planText).split(/(\r?\n)/);
  let inMap = false;
  const row = new RegExp(`^\\|\\s*${String(id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\|`);
  for (let index = 0; index < parts.length; index += 2) {
    const line = parts[index];
    if (/^##\s+Bucket map\s*$/i.test(line.trim())) inMap = true;
    else if (inMap && /^#{1,6}\s/.test(line.trim())) inMap = false;
    if (inMap && row.test(line.trim())) {
      parts[index] = line.replace(/\|[^|]*\|(\s*)$/, `| done: ${String(text).replaceAll('|', '/')} |$1`);
      return parts.join('');
    }
  }
  return null;
}

const statePath = (root) => join(root, FACTORY_DIR, 'driver-state.json');

function readState(root) {
  try {
    const state = JSON.parse(readFileSync(statePath(root), 'utf8'));
    return { buckets: {}, ...state };
  } catch {
    return { buckets: {} };
  }
}

function writeState(root, state) {
  mkdirSync(join(root, FACTORY_DIR), { recursive: true });
  writeFileSync(statePath(root), `${JSON.stringify(state, null, 2)}\n`);
}

/**
 * A new PLAN.md in a folder that already ran another one: the saved progress is the old plan's, and its "bucket 1 is done"
 * would skip the new bucket 1. The plan is new when no saved bucket is in it (same number and name), or when only some are and
 * the plan has another title than the copy kept of the last start and lost rows of that copy: two plans often share a first
 * bucket. Then everything saved is moved to `.claude/factory/archive/<time>/` and the run starts clean. A start that saved no
 * bucket yet (`--sources-only`) still saved the old plan's design sources and start point: there the title alone tells the plans
 * apart. Returns that folder, or null.
 */
function setOldPlanAside(root) {
  const saved = Object.entries(readState(root).buckets);
  const planFile = join(root, 'PLAN.md');
  if (!existsSync(planFile)) return null;
  const planText = readFileSync(planFile, 'utf8');
  const rows = bucketRows(planText);
  if (!rows.length) return null;
  const title = (text) => text.match(/^#\s+(.+)$/m)?.[1].trim();
  const last = join(root, PLAN_COPY);
  const lastText = existsSync(last) ? readFileSync(last, 'utf8') : '';
  const before = title(lastText);
  const retitled = Boolean(before && title(planText) && before !== title(planText));
  const inPlan = (id, name) => rows.some((row) => row.id === id && (!name || row.name === name));
  if (saved.length) {
    const kept = saved.filter(([id, bucket]) => inPlan(id, bucket.name)).length;
    const lostRows = () => bucketRows(lastText).some((row) => !inPlan(row.id, row.name));
    if (kept === saved.length || (kept && !(retitled && lostRows()))) return null;
  } else if (!existsSync(statePath(root)) || !retitled) {
    return null;
  }
  const archive = join(FACTORY_DIR, 'archive', new Date().toISOString().replace(/[:.]/g, '-'));
  mkdirSync(join(root, archive), { recursive: true });
  // What belongs to the run that is working now stays: its lock, and the files --wait reads.
  const stays = new Set(['archive', ...[RUN_LOCK, DETACHED_FILE, DETACHED_EXIT, DETACHED_OUTPUT].map((file) => basename(file))]);
  moveAllOrNone(listEntries(join(root, FACTORY_DIR)).filter((name) => !stays.has(name)).map((name) => [join(root, FACTORY_DIR, name), join(root, archive, name)]));
  return archive;
}

/**
 * Renames every `[from, to]`, or none. Windows refuses a folder while a program holds a file in it open (an image viewer,
 * an editor, a virus scanner), mostly for a moment: each move is tried a few times, and when one still fails the ones
 * already made are undone, so no half of a run's state is left in the archive, and the error says which path to free.
 */
export function moveAllOrNone(pairs, { move = moveEntry, tries = 6, pauseMs = 500 } = {}) {
  const done = [];
  for (const [from, to] of pairs) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        move(from, to);
        done.push([from, to]);
        break;
      } catch (error) {
        if (attempt < tries && ['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pauseMs);
          continue;
        }
        for (const [was, now] of done.reverse()) move(now, was);
        throw new Error(`could not move ${from} (${error.code ?? error.message}): a program holds it open. Close what shows or edits files in it (image viewer, editor preview, dev server) and start again; nothing was moved.`);
      }
    }
  }
}

/**
 * The declared sources that were written for another plan: every call of theirs that names a Figma node names one this plan
 * does not have (not a node of its Sources line, not one it mentions, not inside or around them). A source with one call that
 * fits, with no call that names a node, or in a plan whose nodes are not in the saved design, is not judged.
 */
function sourcesOfAnotherPlan(root, sources, planText) {
  const line = parseSourcesLine(planText);
  if (!line?.fileKey || !line.nodes.length) return [];
  const parents = new Map();
  const walk = (node, parent) => {
    parents.set(node.id, parent);
    for (const child of node.children ?? []) walk(child, node.id);
  };
  for (const node of readSavedSpec(root)?.frames ?? []) walk(node, null);
  if (!line.nodes.some((id) => parents.has(id))) return [];
  const within = (id, ids) => {
    for (let at = id; at; at = parents.get(at)) if (ids.has(at)) return true;
    return false;
  };
  const roots = new Set(line.nodes);
  const mentioned = new Set([...planText.matchAll(/(?<![\d.])(\d+)(?::|-(?=\d))(\d+)(?!\d)/g)].map((match) => `${match[1]}:${match[2]}`));
  const fits = ({ fileKey, nodeId }) => {
    if (fileKey && fileKey !== line.fileKey) return false;
    const id = String(nodeId).replace('-', ':');
    // A page (0:1) is around everything, and the saved design does not hold pages.
    return id.startsWith('0:') || mentioned.has(id) || within(id, roots) || line.nodes.some((root) => within(root, new Set([id])));
  };
  return sources.filter((source) => {
    const named = source.calls.filter((call) => call.args?.nodeId);
    return named.length > 0 && !named.some((call) => fits(call.args));
  });
}

/** The instructions of an agent file (`factory-builder`, `reviewer`) without its front matter, or null. */
function agentInstructions(root, name) {
  for (const relative of [join('.claude', 'agents', `${name}.md`), join('.claude', 'workspace-kit', 'templates', 'agents', `${name}.md`)]) {
    const path = join(root, relative);
    if (existsSync(path)) return readFileSync(path, 'utf8').replace(/^---[\s\S]*?\n---\s*/, '').trim();
  }
  return null;
}

// ---- What a worker printed -------------------------------------------------------------------------------------

/**
 * `{ text, usage }` from a worker's output. When the output is Claude Code's JSON result (`--output-format json`, or the last
 * `result` line of stream-json) the text is its `result` and the usage its turns and tokens; otherwise the text is the output
 * and the usage is null (unknown, never guessed).
 */
export function parseWorkerOutput(output) {
  const text = String(output ?? '');
  const candidates = [text.trim(), ...text.split(/\r?\n/).reverse()];
  for (const candidate of candidates) {
    if (!candidate.startsWith('{') && !candidate.startsWith('[')) continue;
    let data;
    try {
      data = JSON.parse(candidate);
    } catch {
      continue;
    }
    const result = Array.isArray(data) ? data.findLast((item) => item?.type === 'result') : data;
    if (result?.type !== 'result' || typeof result.result !== 'string') continue;
    const number = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
    const cost = Number.isFinite(Number(result.total_cost_usd)) ? Number(result.total_cost_usd) : null;
    // `modelUsage` holds the whole run per model (the main session and its subagents). The plain `usage` object covers less:
    // in live runs its output and cache-read counts were 20 to 50 percent below `modelUsage`, while `total_cost_usd` matched the
    // larger numbers. So the tokens come from `modelUsage` (all models added together, a Haiku token counted like any other,
    // as the token watcher does) and only fall back to `usage` when `modelUsage` is missing.
    const models = result.modelUsage && typeof result.modelUsage === 'object' ? Object.values(result.modelUsage).filter((m) => m && typeof m === 'object') : [];
    const u = result.usage;
    let usage = null;
    if (models.length) {
      const sum = (key) => models.reduce((total, model) => total + number(model[key]), 0);
      usage = { turns: number(result.num_turns), input: sum('inputTokens'), cacheWrite: sum('cacheCreationInputTokens'), cacheRead: sum('cacheReadInputTokens'), output: sum('outputTokens'), cost };
    } else if (u && typeof u === 'object') {
      usage = { turns: number(result.num_turns), input: number(u.input_tokens), cacheWrite: number(u.cache_creation_input_tokens), cacheRead: number(u.cache_read_input_tokens), output: number(u.output_tokens), cost };
    }
    return { text: result.result, usage };
  }
  return parseOpenCodeEvents(text) ?? { text, usage: null };
}

/**
 * What the reviewer said: the last `Blocking: <n>` line (null when there is none) and the number of [bug] findings.
 * With `scope` ({ tracked, changed }: the files git tracks and the files of this bucket), a finding that points at a tracked
 * file the bucket did not change, or that the reviewer tagged [pre-existing], is old code: it is listed in `preExisting`
 * and counts neither as blocking nor as a [bug], so it starts no fix round.
 */
export function parseReview(text, scope = null) {
  const body = String(text ?? '');
  const matches = [...body.matchAll(/^\s*Blocking:\s*(\d+)\s*$/gim)];
  const lines = body.split(/\r?\n/);
  const outside = (line) => {
    if (/\[pre-existing\]/i.test(line)) return true;
    if (!scope) return false;
    const where = line.match(/`([^`\s]*[/.][^`\s]*?)(?::\d+(?:-\d+)?)?`/)?.[1]?.replaceAll('\\', '/');
    if (!where) return false;
    const covers = (file) => file === where || file.startsWith(`${where}.`) || file.startsWith(`${where}/`);
    return scope.tracked.some(covers) && !scope.changed.some(covers);
  };
  // The numbered items of the "Blocking findings" section, and the [bug] items anywhere.
  const start = lines.findIndex((line) => /^\s*Blocking findings\b/i.test(line));
  const end = lines.findIndex((line, index) => index > start && /^\s*(Other findings|Not checked)\b/i.test(line));
  const blockingItems = start === -1 ? [] : lines.slice(start + 1, end === -1 ? undefined : end).filter((line) => /^\s*\d+\./.test(line));
  // A [bug] counts only where findings are listed: not in an "Earlier findings" check of the last round (where a fixed
  // finding is repeated) and not under "Not checked".
  let section = 'findings';
  const bugItems = lines.filter((line) => {
    const heading = line.replace(/[*#_]/g, '').trim();
    if (/^Earlier findings\b/i.test(heading)) section = 'earlier';
    else if (/^Not checked\b/i.test(heading)) section = 'not-checked';
    else if (/^(Blocking findings|Other findings)\b/i.test(heading)) section = 'findings';
    return section === 'findings' && /^\s*(?:\d+\.|[-*])\s*\[bug\]/i.test(line);
  });
  const preExisting = [...blockingItems, ...bugItems, ...lines.filter((line) => /^\s*(?:\d+\.|[-*])\s*\[pre-existing\]/i.test(line))]
    .filter((line, index, all) => outside(line) && all.indexOf(line) === index).map((line) => line.trim());
  const said = matches.length ? Number(matches.at(-1)[1]) : null;
  const blocking = said === null ? null : Math.max(0, said - blockingItems.filter(outside).length);
  const bugLines = bugItems.filter((line) => !outside(line)).map((line) => line.trim());
  return { blocking, bugs: bugLines.length, bugLines, preExisting };
}

/** The reports of a review split over several calls as one text. It ends with the sum of their `Blocking:` lines, or with none when a part has none. */
export function joinReviews(texts) {
  if (texts.length === 1) return texts[0];
  // The same blocking finding in two parts (run 13: a picture problem named by both) is one finding, not two.
  const seen = new Set();
  const counts = texts.map((text) => {
    const said = parseReview(text).blocking;
    if (said === null) return null;
    const lines = text.split(/\r?\n/);
    const start = lines.findIndex((line) => /^\s*Blocking findings\b/i.test(line));
    const end = lines.findIndex((line, index) => index > start && /^\s*(Other findings|Not checked)\b/i.test(line));
    const keys = (start === -1 ? [] : lines.slice(start + 1, end === -1 ? undefined : end))
      .filter((line) => /^\s*\d+\./.test(line) && !/\[pre-existing\]/i.test(line))
      .map((line) => line.replace(/^\s*\d+\.\s*/, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 100));
    const repeated = keys.filter((key) => seen.has(key)).length;
    for (const key of keys) seen.add(key);
    return Math.max(0, said - repeated);
  });
  const parts = texts.map((text, index) => `## Part ${index + 1} of ${texts.length}\n\n${text.replace(/^\s*Blocking:\s*\d+\s*$/gim, '').trim()}`);
  if (counts.every((count) => count !== null)) parts.push(`Blocking: ${counts.reduce((sum, count) => sum + count, 0)}`);
  return parts.join('\n\n');
}

/** What the parts of a review found, added up. Each part is read by itself: a heading in one report says nothing about the next. */
function sumReviews(reviews) {
  const bugLines = reviews.flatMap((review) => review.bugLines);
  return {
    blocking: reviews.some((review) => review.blocking === null) ? null : reviews.reduce((sum, review) => sum + review.blocking, 0),
    bugs: bugLines.length,
    bugLines,
    preExisting: [...new Set(reviews.flatMap((review) => review.preExisting))],
  };
}

const EQUIVALENT = { cacheWrite: 1.25, cacheRead: 0.1, output: 5 };
const whole = (value) => Math.round(value).toLocaleString('en-US');

/**
 * The usage tables as text: one for paid workers, one for local ones. Paid tokens also show input-token equivalents with the
 * same assumed ratios as the token watcher (cache write 1.25, cache read 0.1, output 5); local tokens are raw counts only.
 * Calls whose tool printed no usage count as calls and seconds, and the table says how many were not measured.
 */
export function renderUsage(records) {
  const blocks = [];
  for (const side of ['paid', 'local']) {
    const mine = records.filter((record) => record.side === side);
    if (!mine.length) continue;
    const roles = [...new Set(mine.map((record) => record.role))];
    const lines = [`### ${side === 'paid' ? 'Paid models' : 'Local models (cost: electricity only)'}`, '', side === 'paid' ? '| Step | Tool | Calls | Seconds | Turns | Input | Cache write | Cache read | Output | Input-equivalents (assumed ratios) | Cost (USD, as reported) | Not measured |' : '| Step | Tool | Calls | Seconds | Turns | Input | Cache read | Output | Not measured |', side === 'paid' ? '|---|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|' : '|---|---|--:|--:|--:|--:|--:|--:|--:|'];
    // Dollars only where the tool printed them (Claude Code does); a step without any shows a dash, not a guess.
    const dollars = (rows) => (rows.some((record) => typeof record.usage?.cost === 'number') ? `$${rows.reduce((total, record) => total + (record.usage?.cost ?? 0), 0).toFixed(3)}` : '—');
    for (const role of roles) {
      const rows = mine.filter((record) => record.role === role);
      const sum = (key) => rows.reduce((total, record) => total + (record.usage?.[key] ?? 0), 0);
      const unmeasured = rows.filter((record) => !record.usage).length;
      const cells = [role, [...new Set(rows.map((record) => record.tool))].join(', '), rows.length, whole(rows.reduce((total, record) => total + (record.seconds ?? 0), 0)), whole(sum('turns')), whole(sum('input'))];
      if (side === 'paid') cells.push(whole(sum('cacheWrite')), whole(sum('cacheRead')), whole(sum('output')), whole(sum('input') + EQUIVALENT.cacheWrite * sum('cacheWrite') + EQUIVALENT.cacheRead * sum('cacheRead') + EQUIVALENT.output * sum('output')), dollars(rows));
      else cells.push(whole(sum('cacheRead')), whole(sum('output')));
      cells.push(unmeasured);
      lines.push(`| ${cells.join(' | ')} |`);
    }
    if (side === 'paid' && dollars(mine) !== '—') {
      const missing = mine.filter((record) => typeof record.usage?.cost !== 'number').length;
      lines.push('', `Paid total: ${dollars(mine)}${missing ? ` (${missing} call(s) printed no cost and are not in it)` : ''}.`);
    }
    blocks.push(lines.join('\n'));
  }
  return blocks.length ? `## Token usage of this run\n\n${blocks.join('\n\n')}\n\nCounts come from what each tool printed; "Not measured" is the number of calls whose tool printed no usage.\n` : '';
}

/**
 * Context facts of one worker call, from its full output: the largest context any single model turn carried (input plus
 * cache read plus cache write tokens), the number of turns, the explicit compaction events, and the drops (a turn whose
 * context is under 60% of the turn before it: a compaction that printed no event). Claude Code's stream-json counts the main
 * session only; OpenCode's JSON events count each `step_finish`. Needs the whole output (limits.maxOutputChars).
 */
export function contextStats(output) {
  const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
  const sizes = [];
  const seen = new Set();
  const types = {};
  let compactions = 0;
  for (const line of String(output ?? '').split(/\r?\n/)) {
    if (!line.startsWith('{')) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    types[event.type] = (types[event.type] ?? 0) + 1;
    if (/compact/i.test(String(event.subtype ?? '')) || /compact/i.test(String(event.type ?? '')) || /compact/i.test(String(event.part?.type ?? ''))) {
      compactions += 1;
    } else if (event.type === 'assistant' && !event.parent_tool_use_id && event.message?.usage) {
      // One model message arrives as several events (one per content block): count it once.
      const id = event.message.id;
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      const usage = event.message.usage;
      sizes.push(num(usage.input_tokens) + num(usage.cache_creation_input_tokens) + num(usage.cache_read_input_tokens));
    } else if (event.type === 'step_finish' && event.part?.tokens) {
      const tokens = event.part.tokens;
      sizes.push(num(tokens.input) + num(tokens.cache?.read) + num(tokens.cache?.write));
    }
  }
  const drops = sizes.filter((size, index) => index > 0 && size < 0.6 * sizes[index - 1]).length;
  return { maxContext: sizes.length ? Math.max(...sizes) : null, firstContext: sizes[0] ?? null, turns: sizes.length, compactions, drops, eventTypes: types };
}

/** A table of the context sizes per step, from the `context` of the usage records. */
export function renderContext(records) {
  const withContext = records.filter((record) => record.context && record.context.turns > 0);
  if (!withContext.length) return '';
  const roles = [...new Set(withContext.map((record) => record.role))];
  const lines = ['### Context size per model turn', '', '| Step | Calls | Turns | Largest context (tokens) | Compaction events | Suspected compactions (context fell by 40% or more) |', '|---|--:|--:|--:|--:|--:|'];
  for (const role of roles) {
    const rows = withContext.filter((record) => record.role === role);
    const sum = (key) => rows.reduce((total, record) => total + (record.context[key] ?? 0), 0);
    lines.push(`| ${role} | ${rows.length} | ${whole(sum('turns'))} | ${whole(Math.max(...rows.map((record) => record.context.maxContext ?? 0)))} | ${sum('compactions')} | ${sum('drops')} |`);
  }
  return `\n${lines.join('\n')}\n`;
}

function readUsageRecords(root) {
  try {
    return readFileSync(join(root, FACTORY_DIR, 'usage.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

/** The folder git reads hooks from for this worktree, and whether it has a pre-commit hook git can run. */
export function hooksStatus(root) {
  const configured = git(root, ['config', 'core.hooksPath']).stdout.trim();
  const fromGit = git(root, ['rev-parse', '--git-path', 'hooks']).stdout.trim();
  const folder = configured ? (isAbsolute(configured) ? configured : join(root, configured)) : (isAbsolute(fromGit) ? fromGit : join(root, fromGit));
  const file = join(folder, 'pre-commit');
  const hasHook = existsSync(file);
  // Husky keeps its generated shims in `.husky/_` and the real hook beside it in `.husky/pre-commit`: the shim only says
  // `. "$(dirname "$0")/h"`, which runs that real hook. What the hook does is in the real file, so its text is read too.
  const real = basename(folder) === '_' ? join(dirname(folder), 'pre-commit') : null;
  let text = '';
  try {
    text = hasHook ? readFileSync(file, 'utf8') : '';
    if (hasHook && real && existsSync(real)) text += `\n${readFileSync(real, 'utf8')}`;
  } catch {
    text = '';
  }
  return { configured, folder, file, hasHook, text };
}

/**
 * How the changelog entry of a commit gets written: `hook` (the project's pre-commit hook, which git can run, mentions the
 * changelog), `script` (git cannot run such a hook, but the project has a CHANGELOG.md with an Unreleased section and the kit's
 * changelog script: the driver runs the script itself before the commit) or `off` (nothing to write).
 */
export function changelogMode(root) {
  const status = hooksStatus(root);
  if (status.hasHook && /changelog/i.test(status.text)) return 'hook';
  return changelogScript(root) && /^##\s+Unreleased\b/im.test(safeRead(join(root, 'CHANGELOG.md'))) ? 'script' : 'off';
}

const safeRead = (file) => {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
};

/** The path of the project's changelog script (the kit's `changelog.mjs`), or null. */
function changelogScript(root) {
  return ['scripts/changelog.mjs', '.claude/skills/wk-changelog-bump/scripts/changelog.mjs'].map((file) => join(root, file)).find((file) => existsSync(file)) ?? null;
}

const changelogHook = (root) => changelogMode(root) !== 'off';

/**
 * Writes the changelog entry of a commit when git has no hook to do it (mode `script`): the same two calls the kit's hook makes,
 * `should-skip` and `add`, with the bump and the entry in the environment so nothing asks a terminal. The changed file is staged,
 * so it goes into the commit; the review is recorded again for that tree when the changelog line is all that differs.
 */
export function addChangelogEntry(root, env, out, id) {
  const script = changelogScript(root);
  const call = (args) => spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8', env });
  if ((call(['should-skip']).status ?? 1) === 0) return;
  const added = call(['add', '--changelog', 'CHANGELOG.md']);
  if ((added.status ?? 1) !== 0) {
    out(`Bucket ${id}: the changelog entry could not be written (${`${added.stderr ?? ''}${added.stdout ?? ''}`.trim().split(/\r?\n/)[0] || `exit ${added.status}`}); the commit goes on without it.`);
    return;
  }
  git(root, ['add', 'CHANGELOG.md']);
  out(`Bucket ${id}: the changelog entry was written by the script, because git has no hook that writes it.`);
}

/**
 * A project whose `core.hooksPath` names a folder that does not exist (husky generates `.husky/_` in its `prepare` script, which a
 * fresh worktree has not run) has no hooks at all: git skips them without a word, and neither the project's own checks nor the
 * changelog line happen. When the project has a `prepare` script, it is run once; the answer says what happened.
 */
export function repairHooks(root, { run = spawnSync } = {}) {
  const status = hooksStatus(root);
  if (status.hasHook || !status.configured) return { repaired: false, note: null };
  let prepare = null;
  try {
    prepare = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts?.prepare ?? null;
  } catch {
    // No package.json: nothing to run.
  }
  if (!prepare) return { repaired: false, note: `git hooks are not active: core.hooksPath is ${status.configured}, which does not exist, and the project has no prepare script that creates it.` };
  const result = run('npm', ['run', 'prepare'], { cwd: root, encoding: 'utf8', shell: process.platform === 'win32', timeout: 120000 });
  if ((result.status ?? 1) !== 0) return { repaired: false, note: `git hooks are not active: core.hooksPath is ${status.configured}, which does not exist, and "npm run prepare" failed (exit ${result.status ?? 'none'}).` };
  const after = hooksStatus(root);
  return after.hasHook ? { repaired: true, note: `git hooks were not active (${status.configured} did not exist): "npm run prepare" created them.` } : { repaired: false, note: `git hooks are still not active after "npm run prepare": ${after.file} does not exist.` };
}

/** A fingerprint of the working tree and the index, to see whether a read-only worker changed anything. */
function treeFingerprint(root) {
  return [git(root, ['write-tree']).stdout, git(root, ['diff']).stdout, git(root, ['status', '--porcelain', '-z', '--untracked-files=all']).stdout].join('\n--\n');
}

// ---- Workers ---------------------------------------------------------------------------------------------------

/**
 * Ends a process and everything it started. Killing only the process itself leaves test runners and preview servers running
 * (round 6). Windows follows the parent links while the process is still alive; elsewhere a worker leads its own process group.
 */
/** Every worker process that is running, so a dying driver can end their whole trees (Windows leaves them otherwise). */
const liveWorkers = new Set();

export function stopAllWorkers() {
  for (const pid of liveWorkers) killTree(pid);
  liveWorkers.clear();
}

function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    return;
  }
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, 'SIGKILL');
      return;
    } catch {
      // Not a group leader, or already gone.
    }
  }
}

/** The processes listening on a TCP port, each with the time it started (null when unknown). Null when this cannot be asked. */
function portHolders(port) {
  if (process.platform === 'win32') {
    const script = `Get-NetTCPConnection -State Listen -LocalPort ${port} -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique | ForEach-Object { $s = (Get-Process -Id $_ -ErrorAction SilentlyContinue).StartTime; if ($s) { "$_ $($s.ToUniversalTime().ToString('o'))" } else { "$_ ?" } }`;
    const found = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
    if (found.error) return null;
    return found.stdout.split(/\r?\n/).filter(Boolean).map((line) => {
      const [pid, at] = line.trim().split(' ');
      return { pid: Number(pid), started: Date.parse(at) || null };
    });
  }
  const found = spawnSync('lsof', ['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8', timeout: 60000 });
  if (found.error) return null;
  return found.stdout.split(/\s+/).filter(Boolean).map((text) => {
    // etime is [[days-]hours:]minutes:seconds, on Linux and macOS alike.
    const parts = spawnSync('ps', ['-o', 'etime=', '-p', text], { encoding: 'utf8' }).stdout?.trim().split(/[-:]/).map(Number) ?? [];
    const [seconds, minutes = 0, hours = 0, days = 0] = parts.reverse();
    return { pid: Number(text), started: parts.length >= 2 ? Date.now() - (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000 : null };
  });
}

/**
 * After a worker time-out: stops what still listens on the project's listed ports and started after the worker did. Anything
 * older (a server the user runs) is only named. Returns the lines to print.
 */
function freePorts(ports, since) {
  return ports.flatMap((port) => {
    const holders = portHolders(port);
    if (holders === null) return [`Port ${port} could not be checked on this system.`];
    return holders.map(({ pid, started }) => {
      // A second of slack: process start times are not exact to the millisecond.
      if (pid === process.pid || started === null || started < since - 1000) return `Port ${port}: process ${pid} holds it and did not start with this worker, so it was not stopped.`;
      killTree(pid);
      return `Port ${port}: process ${pid}, left behind by the worker, was stopped.`;
    });
  });
}

/**
 * How long one builder or fixer call of a bucket may take: its "Time limit:" line, else the setting, raised (never above
 * twice the setting) when the finished builds of other buckets came close to it. `from` says which rule decided.
 */
export function timeLimitFor({ planText = '', configured, records = [], bucket }) {
  const line = String(planText).match(/^[ \t]*(?:[-*][ \t]*)?(?:\*\*)?Time limit:?(?:\*\*)?:?[ \t]*(\d+(?:\.\d+)?)[ \t]*(h|hours?|min|minutes?|s|sec|seconds?)?\b/im);
  if (line) {
    const unit = (line[2] ?? 's')[0].toLowerCase();
    return { seconds: Math.round(Number(line[1]) * (unit === 'h' ? 3600 : unit === 'm' ? 60 : 1)), from: 'plan' };
  }
  const times = records.filter((record) => record.role === 'builder' && record.exit === 0 && !record.timedOut && record.bucket !== String(bucket) && record.seconds > 0)
    .map((record) => record.seconds).sort((a, b) => a - b);
  if (!times.length) return { seconds: configured, from: 'setting' };
  // One finished build is enough to go on: 1.5 times its time (bucket 2 of the Qwen4 run waited for two).
  const wanted = Math.round(times.length < 2 ? 1.5 * times[0] : Math.max(3 * times[Math.floor((times.length - 1) / 2)], 1.5 * times.at(-1)));
  const seconds = Math.min(2 * configured, Math.max(configured, wanted));
  return { seconds, from: seconds > configured ? 'history' : 'setting' };
}

/** The last things a worker did, read from its JSON event stream (Claude Code or OpenCode), else its last lines of text. */
function lastActions(output) {
  const lines = String(output ?? '').split(/\r?\n/).filter((line) => line.trim());
  const used = [];
  for (const line of lines) {
    if (!line.startsWith('{')) continue;
    try {
      const event = JSON.parse(line);
      const calls = event.type === 'assistant' ? (event.message?.content ?? []).filter((block) => block.type === 'tool_use').map((block) => [block.name, block.input])
        : event.type === 'tool_use' && event.part?.tool ? [[event.part.tool, event.part.state?.input]] : [];
      for (const [name, input] of calls) used.push(`${name}: ${String(input?.command ?? input?.file_path ?? input?.filePath ?? input?.pattern ?? '').replace(/\s+/g, ' ').slice(0, 200)}`);
    } catch {
      // A line cut off at the start of the kept output.
    }
  }
  return used.length ? used.slice(-8) : lines.filter((line) => !line.startsWith('{')).slice(-5).map((line) => line.slice(0, 200));
}

/** Starts one worker as a fresh process (no shell, unless a command line is given) and waits for it, with a time limit. Never throws. */
// What a worker starts can outlive it: a server it ran in the background keeps the call open until the time limit (a local
// builder left `supabase functions serve` running and the run waited an hour), or keeps its port and memory afterwards. The
// run notes a call's processes while it works and ends the ones still there when it is over. Docker, the model server, the
// Android device bridge and the browser extension's host are shared with the user and the next step, so they stay.
const KEEP_RUNNING = /docker|wsl|vmmem|llama-server|^adb(\.exe)?$|chrome-native-host/i;

/**
 * Every process of this machine as { pid, parent, born (ms), name }; null when they cannot be listed, also on a second try
 * (a loaded Windows machine can take longer than the limit to answer).
 */
export function processTable(exec = execFile, tries = 2) {
  const windows = process.platform === 'win32';
  const [program, args] = windows
    ? ['powershell.exe', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "{0}|{1}|{2}|{3}" -f $_.ProcessId, $_.ParentProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds(), $_.Name }']]
    : ['ps', ['-eo', 'pid=,ppid=,lstart=,comm=']];
  const row = windows ? /^(\d+)\|(\d+)\|(-?\d+)\|(.*)$/ : /^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/;
  return new Promise((resolve) => {
    exec(program, args, { maxBuffer: 16 * 1024 * 1024, windowsHide: true, timeout: 30000 }, (error, stdout) => {
      const found = String(stdout ?? '').split(/\r?\n/).map((line) => row.exec(line.trimEnd())).filter(Boolean);
      // A list cut off by the time limit is not the machine's processes: ask again.
      if (error || !found.length) return resolve(tries > 1 ? processTable(exec, tries - 1) : null);
      resolve(found.map(([, pid, parent, born, name]) => ({ pid: Number(pid), parent: Number(parent), born: windows ? Number(born) : Date.parse(born), name })));
    });
  });
}

/** Adds to `seen` (pid -> process) everything the worker, or a process already seen, has started since the call began. */
export function noteStarted(table, rootPid, seen, since) {
  const parents = new Set([rootPid, ...seen.keys()]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const item of table) {
      // A process id is used again after its owner ended: only what was born during the call can be the worker's.
      if (!parents.has(item.parent) || seen.has(item.pid) || item.born < since - 2000 || item.pid === process.pid || KEEP_RUNNING.test(item.name)) continue;
      seen.set(item.pid, item);
      parents.add(item.pid);
      grew = true;
    }
  }
}

/** Ends the noted processes that are still there; returns their names. */
function endStarted(table, seen) {
  const ended = [];
  for (const item of table) {
    if (seen.get(item.pid)?.born !== item.born) continue;
    try {
      process.kill(item.pid, 'SIGKILL');
      if (!/^conhost/i.test(item.name)) ended.push(item.name);
    } catch {
      // Gone in the meantime.
    }
  }
  return ended;
}

/**
 * One worker process. `done` says that its work is written down (the handoff): a worker that then prints nothing for
 * `quietSeconds` and still has not ended is ended, so a process it left running does not hold the run.
 */
function runWorker({ root, args, worker, timeoutSeconds, env = {}, maxOutputChars = DEFAULT_LIMITS.maxOutputChars, shell = false, done = null, quietSeconds = DEFAULT_LIMITS.handoffQuietSeconds }) {
  return new Promise((resolve) => {
    const started = Date.now();
    let settled = false;
    let timedOut = false;
    let output = '';
    let startTokens = null; // the context of the first turn, when the worker prints Claude's stream-json
    let pending = '';
    let lastOutput = started;
    let looking = false;
    let drain;
    let watch;
    const seen = new Map();
    const finish = async (exit, extra = '', leftOpen = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(giveUp);
      clearTimeout(drain);
      clearInterval(watch);
      for (const [signal, forward] of forwards) process.removeListener(signal, forward);
      let ended = [];
      let unlisted = false;
      if (child?.pid && (leftOpen || seen.size)) {
        const table = await processTable();
        unlisted = table === null;
        noteStarted(table ?? [], child.pid, seen, started);
        ended = endStarted(table ?? [], seen);
        // Outside Windows an orphan loses its parent link, but stays in the worker's process group.
        if (leftOpen && process.platform !== 'win32') killTree(child.pid);
      }
      liveWorkers.delete(child?.pid);
      resolve({ exit, timedOut, ended, unlisted, output: output + extra, seconds: Math.round((Date.now() - started) / 100) / 10, startTokens });
    };
    const letGo = () => {
      child?.stdout?.destroy();
      child?.stderr?.destroy();
    };
    const watchStart = (chunk) => {
      if (startTokens !== null) return;
      pending += chunk;
      const lines = pending.split('\n');
      pending = lines.pop().slice(-1000000);
      for (const line of lines) {
        const found = firstTurnTokens(line.trim());
        if (found !== null) {
          startTokens = found;
          pending = '';
          return;
        }
      }
    };
    let child;
    let giveUp;
    const forwards = [];
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child?.pid);
      // A process that got away from the tree can still hold the output pipes: the run does not wait for it.
      giveUp = setTimeout(() => {
        child?.stdout?.destroy();
        child?.stderr?.destroy();
        finish(1);
      }, 5000);
    }, timeoutSeconds * 1000);
    // Outside Windows the worker has its own process group, so a Ctrl+C or a kill of the driver is passed on to it.
    const ownGroup = process.platform !== 'win32';
    try {
      // A model worker gets the driver's environment without the secrets it has no use for, plus the `env` of its config
      // (which wins). Without `worker` this is one of the project's own commands (tests, e2e, the crawl): all of it.
      const childEnv = worker ? workerEnvironment(process.env, { worker, own: env, texts: [...args, ...workerConfigTexts(root, args)] }).env : { ...process.env, ...env };
      child = spawn(args[0], args.slice(1), { cwd: root, env: childEnv, stdio:['ignore', 'pipe', 'pipe'], windowsHide: true, detached: ownGroup, shell });
    } catch (error) {
      finish(1, String(error.message));
      return;
    }
    if (child.pid) liveWorkers.add(child.pid);
    if (ownGroup) {
      for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
        const forward = () => {
          killTree(child.pid);
          process.removeListener(signal, forward);
          process.kill(process.pid, signal);
        };
        forwards.push([signal, forward]);
        process.on(signal, forward);
      }
    }
    const keep = (chunk) => {
      lastOutput = Date.now();
      output = (output + chunk).slice(-maxOutputChars);
    };
    child.stdout.on('data', (chunk) => {
      keep(chunk);
      watchStart(String(chunk));
    });
    child.stderr.on('data', keep);
    child.on('error', (error) => finish(1, String(error.message)));
    child.on('close', (code) => finish(code ?? 1));
    // The worker ended, but something it started still holds its output: "close" would not come before that ends.
    child.on('exit', (code) => {
      drain = setTimeout(() => {
        letGo();
        finish(code ?? 1, '', true);
      }, 3000);
    });
    watch = setInterval(async () => {
      if (looking || settled) return;
      looking = true;
      noteStarted((await processTable()) ?? [], child.pid, seen, started);
      looking = false;
      if (!settled && done?.() && Date.now() - lastOutput >= quietSeconds * 1000) {
        const table = (await processTable()) ?? [];
        noteStarted(table, child.pid, seen, started);
        killTree(child.pid);
        endStarted(table, seen);
        letGo();
        finish(0, '', true);
      }
      // Often enough that a process is noted while the chain that started it is still there to be followed.
    }, Math.min(10, Math.max(1, quietSeconds / 3)) * 1000);
  });
}

// ---- The run ---------------------------------------------------------------------------------------------------

/**
 * Builds every pending bucket of PLAN.md in local mode. Returns `{ status, problems?, reason?, built? }` where status is
 * `done`, `stopped` (a report was written) or `not-ready` (nothing was changed). `out(line)` prints progress.
 */
export async function runFactory({ root, env = process.env, out: print = console.log, pushApproved = false, sourcesOnly = false, ghCommand = ['gh'], ciWaitMs = 60000, ciTimeoutMs = 3600000, recoveryRun = spawnSync, budgetUsd, requireLocalWorkers = false, answers = [], securityCheck = installedSecurityCheck, packageCheck = installedPackageCheck, secretCheck = installedSecretCheck, codeCheck = installedCodeCheck, now = () => new Date(), sleep = (ms) => new Promise((done) => setTimeout(done, ms)) }) {
  // Everything the run prints is also kept in .claude/factory/run-log.txt as UTF-8. A shell redirect of the output (PowerShell's
  // `>`) re-encodes it: the file comes out in UTF-16 or with broken dashes, and other tools cannot read it (the Qwen4 run).
  const logFile = join(root, FACTORY_DIR, 'run-log.txt');
  const out = (line) => {
    print(line);
    try {
      mkdirSync(dirname(logFile), { recursive: true });
      // The file says when each line was written (a long step is otherwise a silent gap); the screen does not repeat it.
      const clock = new Date();
      const hhmmss = [clock.getHours(), clock.getMinutes(), clock.getSeconds()].map((part) => String(part).padStart(2, '0')).join(':');
      appendFileSync(logFile, `[${hhmmss}] ${String(line)}\n`, 'utf8');
    } catch {
      // The log is a convenience; a run never stops for it.
    }
  };
  // One run at a time: two drivers in one folder share the branches, the state file and the supervisor (in a local run an
  // agent started the script twice more while the first was still working).
  const died = deadRun(root);
  const holder = takeRunLock(root);
  if (holder) {
    const problem = `another factory run is already working in this folder (process ${holder.pid}, started ${holder.startedAt}). Wait for it, or stop it first. If no such run exists, delete ${RUN_LOCK.replaceAll('\\', '/')}.`;
    print(`problem: ${problem}`);
    return { status: 'not-ready', problems: [problem] };
  }
  if (died) out(`note: the earlier run (process ${died.pid}, started ${died.startedAt}) ended without finishing${died.lastLine ? `; the last thing it logged was: ${died.lastLine}` : ''}. This run continues where it stopped.`);
  reportPlanChanges(root, out);
  try {
    // A red CI run sends the bucket back through fix, checks, review and commit (status `ci-fix`), then the run goes on.
    // The user's yes to push covers one push: a fix needs its own when factory.pushConfirm is ask.
    let approved = pushApproved;
    const recoveriesUsed = new Map();
    // Only the first pass is a new start: a repair or a CI fix of this process keeps its own reports.
    let newStart = true;
    const warned = new Set();
    // The owner's reply answers one question: the one the last run stopped on, never a later one of this process.
    let reply = answers;
    let waits = 0;
    for (;;) {
      const result = await run({ root, env, out, pushApproved: approved, sourcesOnly, ghCommand, ciWaitMs, ciTimeoutMs, newStart, budgetUsd, warned, requireLocalWorkers, answers: reply, securityCheck, packageCheck, secretCheck, codeCheck });
      reply = [];
      newStart = false;
      if (result.status === 'stopped') {
        const wait = waits < MAX_USAGE_WAITS ? usageWait(result.reason, now()) : null;
        if (wait) {
          waits += 1;
          out(`Waiting for the usage limit to reset (${wait.at.toISOString()}, plus a minute), then the run continues from the saved state (wait ${waits} of ${MAX_USAGE_WAITS}).`);
          await sleep(wait.ms);
          moveStopReport(root);
          continue;
        }
        const use = loadCounts(root, recoveriesUsed);
        const again = await recoverFromStop({ root, out, result, use, run: recoveryRun }) || await superviseStop({ root, env, out, result, use, budgetUsd });
        saveCounts(root, use);
        for (const [key, count] of use) recoveriesUsed.set(key, count);
        if (again) continue;
      }
      // A stop report of an earlier start of this run is not true of a run that finished.
      if (result.status === 'done') moveStopReport(root, 'report.stale.md');
      if (result.status !== 'ci-fix') return result;
      approved = false;
    }
  } catch (error) {
    writeReport(root, { reason: `The driver hit an unexpected error: ${error.message}`, details: String(error.stack ?? '') });
    out(`Stopped: the driver hit an unexpected error: ${error.message}`);
    out(`Time: ${whenText(new Date())}`);
    return { status: 'stopped', reason: error.message };
  } finally {
    keepPlanCopy(root);
    rmSync(join(root, RUN_LOCK), { force: true });
  }
}

/** Who is running the factory in this folder: { pid, startedAt }. */
const RUN_LOCK = join(FACTORY_DIR, 'run.lock');

const processAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

/** The lock a run left behind because it never got to its end, with the last line it logged; null otherwise. */
function deadRun(root) {
  try {
    const lock = JSON.parse(readFileSync(join(root, RUN_LOCK), 'utf8'));
    if (!lock.pid || lock.pid === process.pid || processAlive(lock.pid)) return null;
    let lastLine = '';
    try {
      lastLine = readFileSync(join(root, FACTORY_DIR, 'run-log.txt'), 'utf8').trim().split(/\r?\n/).at(-1);
    } catch {
      // It died before it logged anything.
    }
    return { ...lock, lastLine };
  } catch {
    return null;
  }
}

/**
 * A run that dies says why in run-log.txt: closed window, Ctrl+C, a stop signal, a crash, or the script simply ending
 * with work still open (a real run went quiet with nothing to read). A forced kill cannot be caught; the next start
 * reports that one from the lock it left.
 */
export function watchForDeath(root, proc = process) {
  let said = false;
  const say = (why) => {
    // The test browsers and every other worker of this run end with it.
    stopAllWorkers();
    if (said) return;
    said = true;
    try {
      // Only while this process holds the run: a finished run has already removed its lock.
      if (JSON.parse(readFileSync(join(root, RUN_LOCK), 'utf8')).pid !== proc.pid) return;
      appendFileSync(join(root, FACTORY_DIR, 'run-log.txt'), `[${new Date().toTimeString().slice(0, 8)}] The factory stopped before it finished: ${why}. Start it again to continue.\n`);
    } catch {
      // No lock, no run to report.
    }
  };
  for (const [signal, why] of [['SIGINT', 'it was interrupted (Ctrl+C)'], ['SIGTERM', 'it was told to stop (SIGTERM)'], ['SIGHUP', 'its window or session was closed'], ['SIGBREAK', 'it was interrupted (Ctrl+Break)']]) {
    proc.on(signal, () => {
      say(why);
      proc.exit(1);
    });
  }
  proc.on('uncaughtException', (error) => {
    say(`an unexpected error: ${error?.stack ?? error}`);
    proc.exit(1);
  });
  proc.on('exit', (code) => say(`the script ended with exit code ${code}`));
}

/** Takes the folder for this run. Returns the other run's { pid, startedAt } when one is alive; a dead one is replaced. */
function takeRunLock(root) {
  const file = join(root, RUN_LOCK);
  try {
    const other = JSON.parse(readFileSync(file, 'utf8'));
    if (other.pid && other.pid !== process.pid && processAlive(other.pid)) return other;
  } catch {
    // No lock, or one nobody can read.
  }
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`);
  } catch {
    // A folder that cannot be written fails later with its own message.
  }
  return null;
}

/** PLAN.md as the last start left it, to compare with at the next one. */
const PLAN_COPY = join(FACTORY_DIR, 'plan-last.md');

function keepPlanCopy(root) {
  try {
    if (!existsSync(join(root, 'PLAN.md')) || !existsSync(join(root, FACTORY_DIR))) return;
    copyFileSync(join(root, 'PLAN.md'), join(root, PLAN_COPY));
  } catch {
    // The copy only serves the next start's note.
  }
}

/**
 * The lines of PLAN.md that were added or removed between two starts. Table rows are left out: the script itself marks a
 * bucket done there.
 */
export function planLineChanges(before, now) {
  const lines = (text) => String(text).split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('|'));
  const only = (from, other) => {
    const left = new Map();
    for (const line of other) left.set(line, (left.get(line) ?? 0) + 1);
    return from.filter((line) => {
      if (!left.get(line)) return true;
      left.set(line, left.get(line) - 1);
      return false;
    });
  };
  return { added: only(lines(now), lines(before)), removed: only(lines(before), lines(now)) };
}

/**
 * Says what somebody changed in the plan since the script last ended. The script cannot tell who did it (an agent wrote
 * "owner-approved" into a plan in a local run), so the owner is shown the lines.
 */
function reportPlanChanges(root, out) {
  try {
    if (!existsSync(join(root, PLAN_COPY)) || !existsSync(join(root, 'PLAN.md'))) return;
    const { added, removed } = planLineChanges(readFileSync(join(root, PLAN_COPY), 'utf8'), readFileSync(join(root, 'PLAN.md'), 'utf8'));
    if (!added.length && !removed.length) return;
    const all = [...removed.map((line) => `- ${line}`), ...added.map((line) => `+ ${line}`)];
    appendFileSync(join(root, FACTORY_DIR, 'plan-changes.md'), `\n## Changed before the start of ${new Date().toISOString()}\n\n${all.join('\n')}\n`);
    out(`Warning: PLAN.md was changed since the script last ended (${added.length} line(s) added, ${removed.length} removed). If you did not make or approve these changes, look before you go on; all of them are in .claude/factory/plan-changes.md.`);
    for (const line of all.slice(0, 8)) out(`  ${line.slice(0, 200)}`);
  } catch {
    // A note, never a reason to stop.
  }
}

/**
 * A new start says when and why the run stopped last, and removes the old stop reports, so none of them reads as the state
 * of this run. The newest one stays as report.stale.md.
 */
function setOldStopReportsAside(root, out) {
  const file = (name) => join(root, FACTORY_DIR, name);
  const last = ['report.md', 'report.recovered.md']
    .filter((name) => existsSync(file(name)))
    .map((name) => {
      const text = readFileSync(file(name), 'utf8');
      return { text, time: Date.parse(text.match(/^Time: (\S+)/m)?.[1] ?? '') || 0, reason: text.match(/^Reason: (.*)$/m)?.[1] ?? 'no reason written' };
    })
    .sort((a, b) => b.time - a.time)[0];
  for (const name of ['report.md', 'report.recovered.md', 'report.stale.md']) rmSync(file(name), { force: true });
  if (!last) return;
  writeFactoryText(file('report.stale.md'), last.text);
  out(`The last stop${last.time ? ` was at ${whenText(new Date(last.time))}` : ''}: ${last.reason}`);
}

/** The check.security-fix option brings the script; without it a run does not look at the dependencies. */
async function installedSecurityCheck(options) {
  if (!existsSync(join(options.root, 'scripts', 'security-start.mjs'))) return null;
  const { securityAtStart } = await import('./security-start.mjs');
  return securityAtStart(options);
}

async function installedPackageCheck(options) {
  if (!existsSync(join(options.root, 'scripts', 'security-changes.mjs'))) return null;
  const { checkChangedPackages } = await import('./security-changes.mjs');
  return checkChangedPackages(options);
}

const SECURITY_COMMANDS = {
  'new packages': 'node scripts/security-changes.mjs',
  'new secrets': 'node scripts/security-secrets.mjs',
  'new code': 'node scripts/security-code.mjs',
};

/**
 * What a worker's new packages mean for its bucket: a verdict for `assess` (`fix` or `malicious`), or null to go on. What could not
 * be checked, or is only reported, is kept in `entry.packageNote` for the summary. A check that looked and found nothing adds its name
 * to `clean`, as the two checks below do.
 */
async function assessNewPackages({ root, setting, skip, entry, packageCheck, clean }) {
  entry.packageNote = null;
  if (setting === 'off') return null;
  let result;
  try {
    result = await packageCheck({ root, skip });
  } catch (error) {
    entry.packageNote = `NOT CHECKED: ${error.message}`;
    return null;
  }
  if (!result) return null;
  if (result.kind === 'malicious') return { kind: 'malicious', reason: `a known malicious package was added: ${result.malicious.map((finding) => `${finding.package}@${finding.version}`).join(', ')}.`, details: result.text };
  if (result.kind === 'fix' && setting === 'fix') return { kind: 'fix', summary: 'the new packages', text: result.text };
  if (result.kind === 'fix' || result.notChecked.length) entry.packageNote = result.text.replace(/\s+/g, ' ');
  else clean.push('new packages');
  return null;
}

async function installedSecretCheck(options) {
  if (!existsSync(join(options.root, 'scripts', 'security-secrets.mjs'))) return null;
  const { checkNewSecrets } = await import('./security-secrets.mjs');
  return checkNewSecrets(options);
}

/** A new secret in a worker's change: a `fix` verdict for `assess`, or null. What could not be checked is kept in `entry.secretNote`. */
async function assessNewSecrets({ root, skip, entry, secretCheck, clean }) {
  entry.secretNote = null;
  try {
    const result = await secretCheck({ root, skip });
    if (!result) return null;
    if (result.kind === 'fix') return { kind: 'fix', summary: 'the new secrets', text: result.text };
    if (result.notChecked.length) entry.secretNote = result.text.replace(/\s+/g, ' ');
    else clean.push('new secrets');
  } catch (error) {
    entry.secretNote = `NOT CHECKED: ${error.message}`;
  }
  return null;
}

async function installedCodeCheck(options) {
  if (!existsSync(join(options.root, 'scripts', 'security-code.mjs'))) return null;
  const { checkNewCode } = await import('./security-code.mjs');
  return checkNewCode(options);
}

/**
 * Dangerous code in a worker's change: a `fix` verdict for `assess` the first time a rule fails for a file, or null. What is still there
 * after that is kept in `entry.codeOpen` for the reviewer, and what could not be checked in `entry.codeNote` for the summary.
 */
async function assessNewCode({ root, skip, entry, codeCheck, clean }) {
  entry.codeNote = null;
  entry.codeOpen = null;
  try {
    const result = await codeCheck({ root, skip, asked: entry.codeAsked ?? [] });
    if (!result) return null;
    entry.codeAsked = result.asked;
    if (result.kind === 'fix') return { kind: 'fix', summary: 'the new code', text: result.text };
    if (result.open.length) entry.codeOpen = result.text;
    if (result.open.length || result.notChecked.length) entry.codeNote = result.text.replace(/\s+/g, ' ');
    else clean.push('new code');
  } catch (error) {
    entry.codeNote = `NOT CHECKED: ${error.message}`;
  }
  return null;
}

/**
 * The security step of a start, before the project's own code runs. A new run may upgrade packages and commit that to a branch of its
 * own; a continued one only looks. Returns { status }, null when nothing was checked, and keeps the result in `state.security`.
 */
async function securityStep({ root, env, out, state, startBranch, target, securityCheck }) {
  const isNew = !Object.keys(state.buckets).length && !state.security?.prText && !commitsOfAnotherBranch(root, startBranch, target, env);
  let result;
  try {
    result = await securityCheck({ root, env: { ...process.env, ...env }, out, continued: !isNew });
  } catch (error) {
    result = { status: 'not-checked', summary: `Security: NOT CHECKED: ${error.message}` };
    out(result.summary);
  }
  if (!result) return null;
  if (result.status === 'fixed') state.security = { branch: result.branch, base: result.base, startBranch, prText: join(FACTORY_DIR, 'pr-security.md'), fixed: result.summary };
  else state.security = { ...state.security, latest: result.summary };
  if (result.status !== 'malicious') writeState(root, state);
  return result;
}

/** The commits a first branch started here would carry although they are not this plan's: { base, ahead }, or null. */
function commitsOfAnotherBranch(root, current, target, env) {
  if (current === target || env.FACTORY_START_HERE === '1') return null;
  const base = [`origin/${target}`, target].find((ref) => git(root, ['rev-parse', '--verify', '--quiet', ref]).status === 0);
  const ahead = base ? Number(git(root, ['rev-list', '--count', `${base}..HEAD`]).stdout.trim()) : 0;
  // A branch that was squash-merged has its own commits and nothing of its own in the files.
  return ahead > 0 && git(root, ['diff', '--quiet', base, 'HEAD']).status !== 0 ? { base, ahead } : null;
}

/** The orchestrator settings, with the budget of `--budget` in place of "budgetUsd" when the flag was given. */
function withBudgetFlag(orchestrator, budgetUsd) {
  if (budgetUsd === undefined) return orchestrator;
  if (!(Number(budgetUsd) > 0)) return { ...orchestrator, problems: [...orchestrator.problems, '--budget must be a number of dollars above 0.'] };
  return { ...orchestrator, budgetUsd: Number(budgetUsd) };
}

async function run({ root, env, out, pushApproved, sourcesOnly = false, ghCommand, ciWaitMs, ciTimeoutMs, newStart = false, budgetUsd, warned = new Set(), requireLocalWorkers = false, answers = [], securityCheck, packageCheck, secretCheck, codeCheck }) {
  const settings = loadWorkflowConfig(root, env);
  const control = (name) => settings.controls[name].value;
  const orchestrator = withBudgetFlag(configFor(root, env), budgetUsd);
    // The saved design values are build inputs that every worker searches on disk, not part of the product: they are kept out of git
    // (.git/info/exclude: local, nothing tracked changes, no commit) unless the owner asks to commit them ("commitDesignSources": true).
    const keepOutOfGit = (patterns) => {
      if (orchestrator.commitDesignSources) return;
      const added = ensureExcluded(root, patterns);
      if (added.length) out(`Design inputs are kept out of git (${added.join(', ')} added to .git/info/exclude): the workers read them from disk and they are not part of the product. Set "commitDesignSources": true in .claude/orchestrator.json to commit them.`);
    };
  const archived = setOldPlanAside(root);
  if (archived) out(`PLAN.md is a new plan: the saved progress of the earlier one was moved to ${archived.replaceAll('\\', '/')}.`);
  const state = readState(root);
  // The host CLI (gh) is a command list so tests can put a stand-in in its place; everything else runs as it is.
  const host = (args, timeout) => spawnSync(ghCommand[0], [...ghCommand.slice(1), ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, ...env }, ...(timeout ? { timeout } : {}) });
  const hostRunner = (command, args) => (command === 'gh' ? host(args) : spawnSync(command, args, { cwd: root, encoding: 'utf8' }));
  if (orchestrator.carryLocalFiles) for (const item of borrowLocalFiles(root)) out(`Carried ${item.file} over from ${item.from} (a git-ignored local file this worktree did not have; the preflight reads it).`);
  const checkStart = () => preflight(root, { env, run: hostRunner, complete: (text, options) => completePlan(text, options).planText });
  let pre = checkStart();
  // Only an unedited kit update is uncommitted: it gets its own commit, and the start is checked again.
  if (pre.kitUpdate) {
    const update = commitKitUpdate(root, { env: { ...process.env, ...env } });
    out(update.message);
    if (update.ok) pre = checkStart();
  }
  const inProgress = Object.entries(state.buckets).filter(([, bucket]) => bucket.step && bucket.step !== 'done');
  // Finished buckets whose PR text is missing (a stop after the commit, or a run from before PR texts existed).
  const withoutText = Object.entries(state.buckets).filter(([, bucket]) => bucket.step === 'done' && !bucket.prText);
  // In pr mode, finished buckets whose branch has no pull request yet (for example a stop that waits for a yes to push).
  const unpushed = pre.mode === 'pr' ? Object.values(state.buckets).filter((bucket) => bucket.step === 'done' && !state.prs?.[bucket.branch]) : [];
  // In pr mode, open pull requests whose CI is not known to be green (or absent): a new run goes on watching them.
  const watching = pre.mode === 'pr' && Object.keys(state.prs ?? {}).some((branch) => !['green', 'none'].includes(state.ci?.[branch]));
  const resuming = inProgress.length > 0 || withoutText.length > 0 || unpushed.length > 0 || watching;

  const problems = [...orchestrator.problems, ...programProblems(orchestrator.workers, root)];
  // A run started as local must not pay by accident: the same rule the local model check applies, enforced here too.
  const localOnly = requireLocalWorkers ? localRunProblems(orchestrator) : { problems: [], notes: [] };
  problems.push(...localOnly.problems);
  for (const problem of pre.problems) {
    // A run that stopped half way leaves changes on its branch, and a bucket whose plan row is already done but not committed.
    if (resuming && /^There are uncommitted changes/.test(problem) && inProgress.some(([, bucket]) => bucket.branch === pre.branch)) continue;
    if (resuming && /^Every bucket is done/.test(problem)) continue;
    problems.push(problem);
  }
  if (pre.mode === 'pr' && pre.host === 'github' && control('factory.prLayout') === 'stack' && pre.buckets.length > 1 && !/stack/.test(String(host(['extension', 'list']).stdout ?? ''))) {
    problems.push('factory.prLayout is stack, and the gh stack extension is not installed, so the pull requests could not be linked as a stack. Install it (gh extension install github/gh-stack), or set factory.prLayout to single.');
  }
  if (pre.mode === 'pr' && pre.host === 'gitlab') problems.push('The script-driven factory cannot open GitLab merge requests yet. Run it with --local (or factory.mode local), or use the interactive /wk-run-factory.');
  if (control('review.mode') !== 'off' && !orchestrator.workers.reviewer) {
    problems.push(`review.mode is ${control('review.mode')}, so a reviewer worker is needed (workers.reviewer in .claude/orchestrator.json). Set review.mode to off, or add one.`);
  }
  const instructions = agentInstructions(root, 'factory-builder');
  if (!instructions) problems.push('The builder instructions were not found (.claude/agents/factory-builder.md). Install the factory-core option.');
  const reviewing = control('review.mode') !== 'off';
  const reviewerText = reviewing ? agentInstructions(root, 'reviewer') : null;
  if (reviewing && !reviewerText) problems.push('The reviewer instructions were not found (.claude/agents/reviewer.md). Install the review gate option, or set review.mode to off.');
  if (reviewing && !existsSync(join(root, 'scripts', 'check-review-gate.mjs'))) problems.push('scripts/check-review-gate.mjs was not found, so a review cannot be recorded. Install the review gate option, or set review.mode to off.');
  // An unattended worker is refused these commands whatever the plan says, so a project command on the list would only fail
  // half way through a run.
  if (orchestrator.autonomy === 'full' && orchestrator.workers.builder && isClaudeWorker(orchestrator.workers.builder)) {
    const agents = existsSync(join(root, 'AGENTS.md')) ? readFileSync(join(root, 'AGENTS.md'), 'utf8') : '';
    for (const [name, command] of Object.entries({ ...Object.fromEntries(projectChecks(root, agents).map((check) => [check.name, check.command])), e2e: e2eCommand(agents) })) {
      const rule = command ? deniedBy(WORKER_DENY, command) : null;
      if (rule) problems.push(`The ${name} command in AGENTS.md (\`${command}\`) matches ${rule}, which an unattended worker may never run. Change the command, or run without "autonomy": "full".`);
    }
  }
  if (problems.length) {
    for (const problem of problems) out(`problem: ${problem}`);
    return { status: 'not-ready', problems };
  }
  if (newStart) setOldStopReportsAside(root, out);
  out(`Time: ${whenText(new Date())}`);
  const moved = env.FACTORY_ALL_LOCAL ? onLocalWorkers(loadOrchestratorConfig(root)).moved : [];
  if (moved.length) out(`This run is all local: ${moved.join(', ')} use${moved.length === 1 ? 's' : ''} the local model instead of the paid worker in .claude/orchestrator.json.`);
  for (const line of [...localOnly.notes, ...featureNotices(orchestrator.workers)]) out(line);

  const todo = [...pre.buckets];
  for (const [id, bucket] of inProgress) if (!todo.some((item) => item.id === id)) todo.unshift({ id, name: bucket.name });
  for (const [id, bucket] of withoutText.reverse()) if (!todo.some((item) => item.id === id)) todo.unshift({ id, name: bucket.name });
  let planText = readFileSync(join(root, 'PLAN.md'), 'utf8');
  const planName = slug(planText.match(/^#\s+(?:Plan:\s*)?(.+)$/m)?.[1] ?? 'plan');
  const layout = control('factory.prLayout');
  const untrusted = control('factory.untrustedText');
  const agentsText = existsSync(join(root, 'AGENTS.md')) ? readFileSync(join(root, 'AGENTS.md'), 'utf8') : '';
  const e2eOn = control('tests.e2e') !== 'off';
  // The preflight's notes (what will not happen, what is assumed), once per run.
  for (const note of pre.notes ?? []) out(`note: ${note}`);
  // A run that fills the memory is stopped by the system without a word (three times in one day, during the browser tests).
  const freeGb = freemem() / 1024 ** 3;
  if (freeGb < 6) out(`warning: only ${freeGb.toFixed(1)} GB of memory is free. The browser tests, the build and a model server together need more; close browsers and other programs, or stop the local database and model if nothing needs them. The tests run with ${orchestrator.limits.e2eWorkers ?? workersForMemory(freemem())} browser worker(s), fitted to the free memory unless limits.e2eWorkers in .claude/orchestrator.json sets a number.`);
  // Before anything of the project runs: a known malicious package must not get the chance.
  const stateIsNew = !existsSync(statePath(root)) || (state.security && !state.startCommit);
  const commitAtStart = state.security?.base ?? git(root, ['rev-parse', 'HEAD']).stdout.trim();
  const branchAtStart = state.security?.startBranch ?? pre.branch;
  const security = newStart && !sourcesOnly ? await securityStep({ root, env, out, state, startBranch: pre.branch, target: pre.defaultBranch || 'main', securityCheck }) : null;
  if (security?.status === 'malicious') return { status: 'not-ready', problems: [security.summary] };
  if (security?.notRestored) return { status: 'not-ready', problems: [`The security upgrade was undone, but the old versions could not be installed again: ${security.notRestored}. Install the dependencies, then start the script again.`] };
  // What the tests need running (a database, say) is started before the first check, on every start.
  const serviceProblem = startServices({ root, agentsText, env, out });
  if (serviceProblem) return { status: 'not-ready', problems: [serviceProblem] };
  const unmarked = unmarkedServiceLine(agentsText);
  if (unmarked) out(`warning: AGENTS.md has \`${unmarked}\` but not marked "# services", so the factory does not start it before the checks. If the tests need it running, end that line with "# services".`);
  if (stateIsNew) {
    // The branch the run starts on is the base of the first pull request.
    state.startBranch = branchAtStart;
    state.startCommit = commitAtStart;
    // After an upgrade the checks have just run on the new versions, and their results are saved.
    if (security?.status !== 'fixed') recordBaseline(root);
    for (const item of Object.values(savedBaseline(root).commands ?? {}).filter((check) => check.exit !== 0 && !check.cannotRun)) {
      out(`note: \`${item.command}\` already fails before anything is built, so its failure will not count against a bucket. Fix it first if it should pass.`);
    }
    // Files the baseline checks left untracked (build output, caches) are not any bucket's: never staged, named at the end.
    state.untrackedAtStart = git(root, ['ls-files', '--others', '--exclude-standard']).stdout.split(/\r?\n/).filter(Boolean);
    // As with the other checks, what already fails before the run is not any bucket's fault.
    state.layoutFailsAtStart = layoutCommands(planText).filter((command) => spawnSync(command, { cwd: root, shell: true, encoding: 'utf8', timeout: 600000 }).status !== 0);
    for (const command of state.layoutFailsAtStart) out(`note: the Layout check \`${command}\` already fails before the run, so its failure sends no bucket back. Make it check only new or changed files.`);
  } else if (missingCommands(root).length) {
    // The last start stopped on a command that does not exist: try again, it may be there now.
    recordBaseline(root);
  }
  // With no bucket half way, a file that appeared since the first start is not a bucket's work either.
  // The factory's own files (design exports, review records) are, so they are left in.
  if (state.untrackedAtStart && !inProgress.length) {
    const appeared = git(root, ['ls-files', '--others', '--exclude-standard']).stdout.split(/\r?\n/)
      .filter((file) => file && !/^(design|\.claude)\//.test(file) && !state.untrackedAtStart.includes(file));
    state.untrackedAtStart.push(...appeared);
  }
  const conventions = projectConventions(root);
  out(conventions.sections.length
    ? `note: project conventions are taken from ${conventions.sections.map((section) => section.file).join(', ')}.`
    : 'note: no conventions or structure section in CLAUDE.md, AGENTS.md or README.md; the workers are told to follow the neighbouring files.');
  const baseline = savedBaseline(root);

  // Said once at the start, so a command that needs one of these inside a worker is not a mystery.
  const builder = orchestrator.workers.builder;
  const held = workerEnvironment(process.env, { worker: builder, own: builder.env, texts: builder.command }).held;
  if (held.length) out(`Workers do not get these variables of your shell: ${held.join(', ')}. A worker that needs one names it in "passEnv" in .claude/orchestrator.json.`);

  const writeUsage = () => {
    const records = readUsageRecords(root);
    const table = renderUsage(records);
    const text = table ? `${table}${renderContext(records)}` : '';
    if (text) writeFactoryText(join(root, FACTORY_DIR, 'usage.md'), text);
    return text;
  };
  const NEXT_STEP = 'What to do next: remove the cause named above, then start `node scripts/factory-run.mjs` again. It continues with this bucket where the step stopped (a stop in the build or check step builds the bucket again; the files already changed stay, and the builder is told to continue from them).';
  const stop = (reason, details = '', next = NEXT_STEP) => {
    writeState(root, state);
    writeUsage();
    // The CI fix attempts in the report are the driver's own count (per branch), not the interactive factory's file.
    writeFactoryText(join(root, FACTORY_DIR, 'report.md'), buildReport({ reason, state: { attempts: state.ciAttempts ?? {} }, details: `${next}\n\n${details}`.trim() }));
    out(`Stopped: ${reason}`);
    out(`Report: ${join(FACTORY_DIR, 'report.md')}`);
    out(`Time: ${whenText(new Date())}`);
    return { status: 'stopped', reason };
  };

  // A question for the owner is left as data, so the assistant that started the run can ask it in its chat.
  const askOwner = (bucket, questions) => {
    const answerFile = `${FACTORY_DIR.replaceAll('\\', '/')}/answers/${String(bucket).replace(/[^\w.-]+/g, '-')}.md`;
    writeFactoryText(join(root, FACTORY_DIR, 'question.json'), `${JSON.stringify({ bucket, answerFile, questions }, null, 2)}\n`);
    out(`Question for the owner: ${join(FACTORY_DIR, 'question.json')}`);
  };
  // The reply to that question (--answer) goes into the bucket's answers file; a question not answered is asked again.
  const questionFile = join(root, FACTORY_DIR, 'question.json');
  if (answers.length) {
    try {
      const { answerFile } = JSON.parse(readFileSync(questionFile, 'utf8'));
      const path = join(root, answerFile);
      const before = existsSync(path) ? readFileSync(path, 'utf8').trim() : '';
      writeFactoryText(path, `${[isAutoAnswer(before) ? '' : before, ...answers].filter(Boolean).join('\n')}\n`);
      out(`The owner's answer is saved in ${answerFile}.`);
    } catch {
      out('note: --answer was given, but no question is waiting; it is ignored.');
    }
  }
  rmSync(questionFile, { force: true });

  // A command that does not exist would count as "already failed before the run" and never be checked again: say so now,
  // in the first minute, not after hours of building.
  const missing = missingCommands(root);
  if (missing.length) {
    return stop(`A check of this project cannot run: ${missing.map((item) => `\`${item.command}\``).join(', ')}.`, missing.map((item) => `$ ${item.command}\n${item.tail}`).join('\n\n'), 'What to do next: install what is missing, or correct the line in the Commands block of AGENTS.md, then start `node scripts/factory-run.mjs` again.');
  }

  // Git hooks that cannot run: a worktree whose `core.hooksPath` names a folder that was never generated has no hooks, and git skips
  // them without a word (round 5: no changelog line, and the project's own pre-commit checks never ran). The project's `prepare`
  // script is run once to create them; when that does not work the run says so, and writes the changelog entry itself (`script` mode).
  {
    const hooks = repairHooks(root);
    if (hooks.note) out(`${hooks.repaired ? 'note' : 'warning'}: ${hooks.note}${hooks.repaired ? '' : changelogMode(root) === 'script' ? ' The run writes the changelog entry itself.' : ' No changelog entry will be written.'}`);
  }

  // The design sources the plan names (a `- Sources: figma <key> nodes ...` header line): the exact values are read from Figma
  // once, before any bucket, and saved as design/figma-spec.json for the workers. No model is involved, so no number is retyped.
  // A plan without the line skips this. A missing or rejected token is the one stop the run makes before it starts.
  // The same read happens again, with the missing nodes, when a bucket (added or changed after the first read) names design nodes the
  // saved design does not have: the plan's nodes are one list, so no bucket works without its own values, and a node Figma does not
  // have stops the run here, before any bucket, instead of being a warning that a builder never sees.
  const savedSpec = readSavedSpec(root);
  const lacking = state.sources ? missingDesignNodes(planText, savedSpec) : [];
  if (!state.sources || lacking.length) {
    const sourceEnv = { ...process.env, ...env };
    const connected = await connectSources({ planText, env: sourceEnv, apiBase: sourceEnv.FIGMA_API_BASE, extraNodes: extraNodesFor(planText, savedSpec) });
    if (connected.ok === false) return stop(lacking.length ? `${connected.reason} (${lacking.length} design node${lacking.length === 1 ? '' : 's'} of the plan ${lacking.length === 1 ? 'is' : 'are'} not in the saved design: ${lacking.join(', ')}.)` : connected.reason, '', `What to do next: ${connected.next}`);
    if (connected.ok) {
      const saved = saveSpec(root, connected);
      // `version` and `lastModified` come with the REST answer: they prove a saved copy of the file is still the file (reuseSources).
      state.sources = { spec: saved.spec, fileKey: connected.spec.source.fileKey, readAt: connected.spec.source.fetchedAt, version: connected.spec.source.version, lastModified: connected.spec.source.lastModified };
      writeState(root, state);
      out(`Design values read from Figma: ${saved.spec} (${connected.spec.textStyles.length} text styles).`);
      keepOutOfGit(['design/figma-spec.json']);
    }
  }

  // The MCP sources the project declares (.claude/sources.json): a short worker per call makes the call, and the script saves
  // what the server returned (scripts/mcp-capture.mjs), checks that it is whole and publishes every capture together under
  // design/sources/ before the first bucket. The worker only makes the calls; no number passes through its own words. A call
  // that fails twice stops the run once, before any bucket. A project without the file skips this.
  const declared = loadSources(root);
  if (declared.problems.length) return stop(`Sources: ${declared.problems[0]}`, declared.problems.join('\n'), 'What to do next: fix .claude/sources.json, then start the script again.');
  // sources.json outlives its plan. Left in, its saved results are listed to the builders as this plan's design.
  const otherPlan = sourcesOfAnotherPlan(root, declared.sources, planText);
  if (otherPlan.length || state.otherPlanSources) {
    state.otherPlanSources = otherPlan.map((source) => source.name);
    writeState(root, state);
  }
  for (const source of otherPlan) {
    declared.sources.splice(declared.sources.indexOf(source), 1);
    const folder = join('design', 'sources', source.name);
    let kept = '';
    if (existsSync(join(root, folder)) && !git(root, ['ls-files', '--', folder.replaceAll('\\', '/')]).stdout.trim()) {
      kept = join(FACTORY_DIR, 'other-plan-sources', `${source.name}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
      mkdirSync(dirname(join(root, kept)), { recursive: true });
      moveAllOrNone([[join(root, folder), join(root, kept)]]);
    }
    if (state.mcpSources) {
      delete state.mcpSources;
      writeState(root, state);
    }
    out(`Sources: "${source.name}" in .claude/sources.json names no design node of this plan, so it is left over from another plan and is not used.${kept ? ` Its saved results were moved to ${kept.replaceAll('\\', '/')}.` : ''} Replace or delete the entry if this plan needs MCP sources.`);
  }
  // The state says the sources were saved; only the files prove it. Captures already made are published again without a call.
  if (state.mcpSources && declared.sources.some((source) => !existsSync(join(root, 'design', 'sources', source.name, 'index.json')))) {
    delete state.mcpSources;
    writeState(root, state);
  }
  // `reuseSources` (on unless `"reuseSources": false`): a fresh worktree copies the saved sources of another worktree of the
  // repository instead of asking the design server again, when the Figma file is at the version they were captured at (the version
  // comes with the REST answer, so this needs FIGMA_TOKEN and the Sources line of the plan: without them nothing is copied). It
  // says why when it cannot reuse.
  if (orchestrator.reuseSources && declared.sources.length && !state.mcpSources) {
    const reuse = reuseSources(root, declared.sources, { fileKey: state.sources?.fileKey, version: state.sources?.version });
    if (reuse.reused) {
      state.mcpSources = { dirs: reuse.dirs, at: new Date().toISOString(), outlines: reuse.outlines, reusedFrom: reuse.from };
      writeState(root, state);
      keepOutOfGit(['design/sources/']);
      out(`Sources: reused the saved sources of ${reuse.from} (Figma version ${state.sources.version}): no design server call was made.`);
    } else if (!reuse.quiet) {
      out(`Sources: another worktree could have been reused, but nothing was: ${reuse.reason}. The sources are captured as usual.`);
    }
  }
  if (declared.sources.length && !state.mcpSources) {
    const worker = workerFor(orchestrator.workers, 'sources');
    const adapter = adapterFor(worker);
    const flavor = adapter.kind;
    // The server of the call is given to the worker the way its tool takes it (scripts/tool-adapters.mjs).
    const withServer = (source) => adapter.withMcp(worker, source.server ?? source.name, source.url);
    const retrieve = async (source, call, attempt) => {
      const label = `${source.name}-${call.file.replace(/[^\w.-]+/g, '-')}-${attempt}`;
      const prompt = retrievalPrompt({ source, call, flavor });
      const promptFile = writeFactoryText(join(root, FACTORY_DIR, 'prompts', `sources-${label}.md`), prompt);
      const given = withServer(source);
      const cleanPaths = { mcp: join(root, FACTORY_DIR, 'clean', `mcp-sources.json`), settings: join(root, FACTORY_DIR, 'clean', 'settings.json') };
      const clean = cleanStartFor(given, 'sources', cleanPaths, { root });
      for (const [key, text] of Object.entries(clean.files)) writeFactoryText(cleanPaths[key], text);
      const values = { '{prompt_file}': promptFile, '{handoff}': '', '{bucket}': 'sources', '{role}': 'sources', '{cwd}': root };
      const args = clean.command.map((part) => Object.entries(values).reduce((text, [key, value]) => text.replaceAll(key, value), part));
      // The whole stream is kept (not only its tail): the raw result is in it.
      const overBudget = budgetProblem(root, orchestrator.budgetUsd);
      if (overBudget) return { budget: overBudget, problem: overBudget };
      const result = await runWorker({ root, args, worker: given, timeoutSeconds: given.timeoutSeconds, env: { ...clean.env, ...given.env, ...clean.override }, maxOutputChars: Math.max(orchestrator.limits.maxOutputChars, 5000000) });
      const logFile = join(root, FACTORY_DIR, 'logs', `sources-${label}.log`);
      mkdirSync(dirname(logFile), { recursive: true });
      writeFileSync(logFile, result.output);
      const parsed = parseWorkerOutput(result.output);
      appendFileSync(join(root, FACTORY_DIR, 'usage.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), bucket: 'sources', role: 'sources', round: attempt, tool: given.tool, side: given.side, exit: result.exit, timedOut: result.timedOut, seconds: result.seconds, promptChars: prompt.length, promptTokens: Math.ceil(prompt.length / 4), cleanStart: clean.applied, mcp: clean.mcpServers ?? [], startTokens: result.startTokens, context: contextStats(result.output), usage: parsed.usage })}\n`);
      // A worker cut off by the usage limit of the account fails with an exit code like any other: it is not a login or a server
      // problem, and the same call fails the same way until the reset, so it is not tried a second time.
      const limited = usageLimitIn(result.output);
      if (limited) return { usageLimit: limited, problem: 'the usage limit of the account was reached.' };
      if (result.timedOut) return { problem: `the worker ran past its time limit of ${given.timeoutSeconds} s and was stopped.` };
      if (result.exit !== 0) return { problem: `the worker failed (exit code ${result.exit}).` };
      const captured = captureResult(result.output, call.tool);
      // The worker's own start-up record names a server it could not use: say that, not only "no result".
      const unusable = !captured ? String(result.output).match(/"name":"([^"]+)","status":"(needs-auth|failed)"/) : null;
      if (unusable) return { problem: `the MCP server "${unusable[1]}" is ${unusable[2] === 'needs-auth' ? 'not logged in (needs-auth)' : 'not reachable (failed)'} for this worker, and a headless worker cannot log in. Log in once under that server name (run claude, then /mcp, Authenticate), or name a server that is already logged in with "server" in .claude/sources.json.` };
      if (!captured) return { problem: `the worker did not make the call (no ${call.tool} result in its output).` };
      if (captured.isError) return { problem: `the call failed: ${captured.error ?? captured.text.slice(0, 200)}` };
      const problems = validateCapture(captured.text, call.tool);
      if (problems.length) return { problem: problems.join(' ') };
      return { text: captured.text };
    };
    state.captures ??= {};
    // The follow-up calls of outlines asked for in an earlier start of this run are part of the work to do.
    state.followUps ??= {};
    for (const source of declared.sources) source.calls.push(...(state.followUps[source.name] ?? []));
    for (const source of declared.sources) {
      for (const call of source.calls) {
        const key = `${source.name}:${call.file}`;
        if (state.captures[key]) continue;
        let outcome = { problem: 'no try was made.' };
        for (let attempt = 1; attempt <= MAX_TRIES; attempt += 1) {
          outcome = await retrieve(source, call, attempt);
          if (outcome.text !== undefined) break;
          if (outcome.budget) return stop(`Sources: ${outcome.budget}`, 'The calls already captured are kept.', 'What to do next: raise `budgetUsd` in .claude/orchestrator.json (or remove it) if the run should go on, then start the script again.');
          if (outcome.usageLimit) return stop(`Sources: ${usageLimitStop(outcome.usageLimit)}`, `The call that was cut off: ${source.name} ${call.tool} (${call.file}). The calls already captured are kept.`, 'What to do next: nothing is wrong with the design server or its login. Start the script again after the reset; it continues from the calls already captured.');
          out(`Sources: ${source.name} ${call.tool} try ${attempt} of ${MAX_TRIES} failed: ${outcome.problem}`);
        }
        if (outcome.text === undefined) {
          return stop(`Sources: ${source.name} ${call.tool} (${call.file}) failed ${MAX_TRIES} times: ${outcome.problem}`, `Worker logs: ${join(FACTORY_DIR, 'logs')} (sources-${source.name}-*).`, `What to do next: check that the ${source.server ?? source.name} server is reachable and logged in for the ${worker.tool} worker (Claude Code: run claude, /mcp, Authenticate; OpenCode: opencode mcp auth ${source.server ?? source.name}), then start the script again. The calls already captured are kept.`);
        }
        const record = writeCapture(root, source.name, call, outcome.text);
        // A design node the server calls too large comes back as an outline without fills or text styles. It is not a source
        // of values: the script asks for each part of it on its own (one call each) and stops, once and before any bucket,
        // when that is not possible. The outline itself is kept as returned and marked in the index.
        const restOn = isSparse(outcome.text, call.tool) && orchestrator.sourcesVia === 'rest';
        const restSpec = restOn && existsSync(join(root, SPEC_FILE)) ? (() => {
          try {
            return JSON.parse(readFileSync(join(root, SPEC_FILE), 'utf8'));
          } catch {
            return null;
          }
        })() : null;
        const notCovered = !restOn ? null : restSpec ? whyNotCovered(restSpec, call.args?.nodeId, call.args?.fileKey) : `there is no readable ${SPEC_FILE.replaceAll('\\', '/')} (FIGMA_TOKEN and the Sources line of the plan make it)`;
        if (restOn && notCovered === null) {
          // The REST spec holds this node with every part and its own values: no part-by-part calls, and the index says where the
          // values are.
          record.sparse = true;
          record.children = [];
          record.ownValuesSaved = true;
          record.ownValuesFrom = SPEC_FILE.replaceAll('\\', '/');
          out(`Sources: ${call.file} is only an outline, and ${record.ownValuesFrom} (Figma REST) holds the node with its own values: its parts are not asked for.`);
        } else if (isSparse(outcome.text, call.tool)) {
          if (notCovered) out(`Sources: "sourcesVia" is "rest", but ${notCovered}: the parts of ${call.file} are asked for one by one through MCP.`);
          const used = (state.followUps[source.name] ?? []).length;
          const plan = (call.depth ?? 0) >= MAX_DEPTH ? { calls: [], skipped: [] } : childPlan(outcome.text, call, new Set(source.calls.map((other) => other.file)));
          const children = plan.calls;
          const why = (call.depth ?? 0) >= MAX_DEPTH ? `it is already ${MAX_DEPTH} levels below the node of the plan`
            : !children.length ? 'its outline lists no part to ask for'
              : used + children.length > MAX_FOLLOW_UPS ? `its parts would need more than ${MAX_FOLLOW_UPS} extra calls` : '';
          if (why) {
            return stop(`Sources: ${source.name} ${call.tool} (${call.file}) came back as an outline only (the server says the design is too large), and its parts cannot be asked for: ${why}.`, `The outline is kept in ${join(CAPTURE_DIR, source.name, call.file)}.`, 'What to do next: list smaller nodes (the ids of its parts) as calls in .claude/sources.json, then start the script again. The calls already captured are kept.');
          }
          record.sparse = true;
          record.children = children.map((child) => child.file);
          if (plan.skipped.length) record.skipped = plan.skipped;
          source.calls.push(...children);
          (state.followUps[source.name] ??= []).push(...children);
          out(`Sources: ${call.file} is only an outline (the design is too large); asking for its ${children.length} parts one by one.`);
        }
        state.captures[key] = record;
        writeState(root, state);
        out(`Sources: ${source.name} ${call.tool} captured (${outcome.text.length} characters) as ${call.file}.`);
      }
    }
    // What an earlier list of calls left behind is not part of these sources (an outline of it would be reported as this run's).
    const current = new Set(declared.sources.flatMap((source) => source.calls.map((call) => `${source.name}:${call.file}`)));
    for (const key of Object.keys(state.captures)) if (!current.has(key)) delete state.captures[key];
    const published = publishCaptures(root, declared.sources, state.captures,{ workerTool: worker.tool, figma: state.sources?.version ? { fileKey: state.sources.fileKey, version: state.sources.version, lastModified: state.sources.lastModified } : null });
    const outlines = Object.entries(state.captures).filter(([, record]) => record.sparse && !record.ownValuesSaved).map(([key]) => key.split(':').slice(1).join(':'));
    state.mcpSources = { dirs: published, at: new Date().toISOString(), outlines };
    writeState(root, state);
    out(`Sources saved under ${published.join(', ')}.`);
    keepOutOfGit(['design/sources/']);
    // Icons the design uses and the plan does not name (the plan's icon list is written by hand and misses some): listed once,
    // so the run and the owner know; a builder creates them from the design pack (the Decision policy) and lists them as a gap.
    const iconNames = iconsMissingFromPlan(iconsInSources(root), existsSync(join(root, 'PLAN.md')) ? readFileSync(join(root, 'PLAN.md'), 'utf8') : '');
    if (iconNames.length) {
      state.mcpSources.iconsNotInPlan = iconNames;
      writeState(root, state);
      out(`Sources: the design uses ${iconNames.length} icon(s) the plan does not name: ${iconNames.join(', ')}. (An icon the plan names in other words may be listed too.) A bucket that needs one creates it from the design pack and lists it under Known gaps.`);
    }
    if (outlines.length) out(`Sources: ${outlines.length} node(s) were too large and came back as outlines (${outlines.join(', ')}). The values of their parts are saved; the own fill, padding and radius of the node itself are not, because the server returns them only with the whole node.`);
  }

  // The plan is compared with the design values just read, before any bucket is paid for. It only warns: its guesses about
  // widths and labels are not sure enough to stop a run.
  try {
    const warnings = runPlanAudit(root)?.warnings ?? [];
    for (const warning of warnings.slice(0, AUDIT_LINES)) out(`plan audit: ${warning.text}`);
    if (warnings.length > AUDIT_LINES) out(`plan audit: ${warnings.length - AUDIT_LINES} more warning(s) in ${AUDIT_FILE}.`);
  } catch (error) {
    out(`note: the plan audit did not run (${error.message}).`);
  }

  // `--sources-only`: the design sources are read and saved, and nothing is built. A manager that is not this script (the
  // interactive /wk-run-factory, or another AI orchestrator) runs this once after planning, so every way of running the
  // factory gets the same exact values; it commits design/figma-spec.json and design/sources/ with its first bucket.
  if (sourcesOnly) {
    out(declared.sources.length || state.sources ? 'Design sources are saved; no bucket was built (--sources-only).' : 'Nothing to read: the plan has no Sources line and the project has no .claude/sources.json (--sources-only).');
    return { status: 'done', sourcesOnly: true };
  }

  // A run that must stay local asks its own model server once, at the start: a context smaller than the buckets need made a whole
  // bucket run out of time (the Qwen4 run, restarted at 65536), and nobody reads a check that was not asked for. Notes only; the
  // skill's own check (local-llm-check.mjs) is the one that stops a run. Skipped when the kit's check is not installed.
  let serverContext;
  if (requireLocalWorkers) {
    try {
      const { checkLocalLlm } = await import('./local-llm-check.mjs');
      const check = await checkLocalLlm({ root, env, timeoutSeconds: 15, allLocal: Boolean(env.FACTORY_ALL_LOCAL) });
      for (const note of check.serverNotes ?? []) out(`Warning: ${note}`);
      const sizes = (check.servers ?? []).map((server) => server.context).filter((value) => typeof value === 'number');
      if (sizes.length) serverContext = Math.min(...sizes);
    } catch {
      // No check, no note.
    }
  }

  // The plan says what to build and links its design; the technical lines are filled in here, now that the design is saved,
  // so a missing or badly written one never stops the run.
  const completed = completePlan(planText, { spec: readSavedSpec(root), canCompare: e2eOn && Boolean(e2eCommand(agentsText)), hasImages: (folder) => listImages(join(root, folder)).length > 0 });
  planText = completed.planText;
  for (const note of completed.notes) out(`note: ${note}`);

  const built = [];
  const announced = new Set(); // the roles whose clean start has been announced: once per run each
  const warnedStart = new Set(); // the roles already warned about a large starting context
  const warnedFull = new Set(); // the bucket and role pairs already warned about a call that filled the server's context
  // For a test-first bucket, run its tests on the old code once per version of those tests (see redCheck); the reviewer reads it.
  const proveRed = async (id, entry) => {
    if (!TDD_BUCKET.test(planExcerpt(planText, id))) return;
    const files = bucketFiles(root).filter((file) => TEST_FILE.test(file) && !/(^|\/)e2e\//.test(file) && existsSync(join(root, file)));
    const command = projectChecks(root, agentsText).find((check) => check.name === 'test')?.command;
    if (!files.length || !command || (baseline?.commands?.test?.exit ?? 0) !== 0) return;
    const key = git(root, ['hash-object', '--', ...files]).stdout.trim();
    if (entry.redCheck?.key === key) return;
    out(`Bucket ${id}: running this bucket's new tests against the old code, to see them fail there.`);
    const base = entry.baseCommit ?? git(root, ['rev-parse', 'HEAD']).stdout.trim();
    const { state: result, note, output } = await redCheck({ root, base, files, command, timeoutSeconds: orchestrator.limits.checkTimeoutSeconds });
    const log = join(FACTORY_DIR, 'logs', `${String(id).replace(/[^\w.-]+/g, '-')}-red-check.log`);
    writeFactoryText(join(root, log), `$ ${command}  (in a copy of ${base}, with: ${files.join(', ')})\n${result}: ${note}\n\n${output}`);
    entry.redCheck = { key, state: result, note, files, log };
    out(`Bucket ${id}: red check: ${note}.`);
    writeState(root, state);
  };
  for (const item of todo) {
    const { id, name } = item;
    const firstTime = !state.buckets[id];
    const entry = (state.buckets[id] ??= { name, step: 'build', calls: {}, fixRounds: 0 });
    entry.name = name;
    entry.branch ??= layout === 'single' ? `factory/${planName}` : `factory/${slug(id)}-${slug(name)}`;
    const handoff = handoffPath(root, id);
    // Handoffs are named by bucket id alone, so one that is here already was written for an earlier plan.
    if (firstTime) rmSync(handoff, { force: true });
    const handoffRelative = join(FACTORY_DIR, 'handoff', `${String(id).replace(/[^\w.-]+/g, '-')}.md`);

    // 1. The branch.
    if (isProtectedBranch(entry.branch, pre.defaultBranch)) return stop(`Bucket ${id}: ${entry.branch} is a protected branch name.`);
    if (git(root, ['branch', '--show-current']).stdout.trim() !== entry.branch) {
      const exists = git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${entry.branch}`]).status === 0;
      // The commit a new branch starts from is the base of its pull request text.
      const current = git(root, ['branch', '--show-current']).stdout.trim();
      const target = pre.defaultBranch || 'main';
      const firstBranch = !exists && Object.values(state.buckets).every((other) => !other.baseCommit);
      // The security branch of this run is the one place other than the default branch where a plan starts (checked before it was made).
      const onSecurityBranch = Boolean(current) && current === state.security?.branch;
      const foreign = firstBranch && !onSecurityBranch ? commitsOfAnotherBranch(root, current, target, env) : null;
      if (foreign) {
        const { base, ahead } = foreign;
        delete state.buckets[id];
        writeState(root, state);
        return stop(`Bucket ${id}: the checkout is on ${current || 'a detached commit'}, which has ${ahead} commit${ahead === 1 ? '' : 's'} that ${base} does not. The first branch of this plan would start there and its pull request would carry that work.`, '', `What to do next: switch to ${target} and start the script again. To build on that work on purpose, start it with FACTORY_START_HERE=1.`);
      }
      if (!exists) entry.baseCommit ??= git(root, ['rev-parse', 'HEAD']).stdout.trim();
      const switched = git(root, exists ? ['switch', '--quiet', entry.branch] : ['switch', '--quiet', '-c', entry.branch]);
      if (switched.status !== 0) return stop(`Bucket ${id}: could not switch to ${entry.branch}.`, switched.stderr);
      // One pull request for the whole run: the upgrade stays its own commit on this branch, and its branch is not needed any more.
      if (onSecurityBranch && layout === 'single' && git(root, ['branch', '-d', current]).status === 0) state.security.branch = null;
    }
    writeState(root, state);
    out(`Bucket ${id} ${name}: branch ${entry.branch}`);

    // What the reviewer checks beyond the diff: the prose of "Verify by", the e2e screenshots, which files are this bucket's,
    // the existing tests it changed and, from the second round on, the earlier review.
    let verify = verifyBy(planExcerpt(planText, id));
    // PLAN.md is read again before every check, so a command added during the run (by the owner, or on the diagnoser's advice)
    // is run. Commands can only be added: a worker cannot pass by taking a check out of the plan.
    const addPlanCommands = () => {
      const now = verifyBy(planExcerpt(readFileSync(join(root, 'PLAN.md'), 'utf8'), id));
      const added = now.commands.filter((command) => !verify.commands.includes(command));
      if (!added.length) return;
      verify = { line: now.line, commands: [...verify.commands, ...added] };
      out(`Bucket ${id}: PLAN.md now names ${added.map((command) => `\`${command}\``).join(', ')} under "Verify by"; running it too.`);
    };
    // The design this bucket implements: a `Design: <folder> (screenshots: <prefix*>, ...)` line of its plan block. The script
    // pairs each screenshot with the reference of the same viewport and theme, and the review must compare every pair
    // (scripts/design-guard.mjs); the written spec is checked against the references too.
    const designLine = parseDesignLine(planExcerpt(planText, id));
    // `- Design images: 28:11 = mobile-360-dark, ...`: reference images the plan asks to be exported from Figma are created here, before
    // they are looked for, so a plan that starts from a Figma link needs no hand-made design pack. Images that are there are kept.
    const referenceEnv = { ...process.env, ...env };
    const exportedRefs = await exportDesignReferences({ root, dir: designLine?.dir, dirs: designLine?.dirs, blockText: planExcerpt(planText, id), fileKey: state.sources?.fileKey ?? parseSourcesLine(planText)?.fileKey, env: referenceEnv, apiBase: referenceEnv.FIGMA_API_BASE });
    if (!exportedRefs.ok) return stop(`Bucket ${id}: ${exportedRefs.reason}`, '', `What to do next: ${exportedRefs.next}`);
    if (exportedRefs.created.length) {
      out(`Bucket ${id}: exported ${exportedRefs.created.length} reference image(s) from Figma into ${designLine.dir}: ${exportedRefs.created.join(', ')}.`);
      // The script wrote these, not the builder: the handoff need not list them (the Qwen4 run spent a fix call on it).
      entry.exportedRefs = [...new Set([...(entry.exportedRefs ?? []), ...exportedRefs.created.map((name) => `${designLine.dir}/${name}`.replaceAll('\\', '/'))])];
      writeState(root, state);
    }
    // A Design line may name several folders (a bucket that checks the screens of earlier ones).
    const designAt = designLine?.dirs.join(', ') ?? '';
    const designEmpty = (designLine?.dirs ?? []).filter((folder) => !listImages(join(root, folder)).length);
    const ownImages = parseImagesLine(planExcerpt(planText, id))?.images ?? [];
    const designRefs = (designLine?.dirs ?? []).flatMap((folder) => scopeReferences({ refs: listImages(join(root, folder)), images: ownImages }));
    const designDocs = designLine
      ? [...designLine.dirs.filter((folder) => existsSync(join(root, folder, 'README.md'))).map((folder) => ({ file: `${folder}/README.md`, text: readFileSync(join(root, folder, 'README.md'), 'utf8') })), { file: 'PLAN.md', text: planExcerpt(planText, id) }]
      : [];
    const designShots = () => scopeDesignShots({ shots: entry.shots ?? [], only: designLine?.only ?? [], dirs: designLine?.dirs ?? [], refs: designRefs }).map((file) => join(root, file));
    const designOn = () => Boolean(designLine && designRefs.length && entry.shots?.length);
    // The interaction crawl, for a bucket that changes the user interface (factory-crawl.mjs).
    const crawlWanted = Boolean(designLine || bucketE2e(planText, id));
    const crawlOff = crawlWanted ? crawlUnavailable({ root, e2eControl: control('tests.e2e'), settings: orchestrator.crawl }) : null;
    const crawlDue = crawlWanted && !crawlOff;
    // Said once per run for each reason, and only where a bucket has a user interface to look at.
    if (crawlOff && !announced.has(`crawl-${crawlOff}`)) {
      announced.add(`crawl-${crawlOff}`);
      out(`The interaction crawl is not used in this run: ${crawlOff}.`);
    }
    const runCrawl = async () => {
      out(`Bucket ${id}: the interaction crawl clicks through the running app.`);
      const crawlStarted = Date.now();
      // The crawl can run for up to 45 minutes and prints nothing while it does (run 13: it looked like a hang).
      const sign = setInterval(() => out(`Bucket ${id}: the interaction crawl is still running (${Math.round((Date.now() - crawlStarted) / 60000)} min; limit ${Math.round(orchestrator.limits.crawlTimeoutSeconds / 60)} min).`), CRAWL_SIGN_MINUTES * 60000);
      let crawled;
      try {
        crawled = await crawlApp({ root, id, run: async (args) => {
          const started = Date.now();
          const result = await runWorker({ root, args, timeoutSeconds: orchestrator.limits.crawlTimeoutSeconds });
          if (result.timedOut) for (const line of freePorts(orchestrator.ports ?? [], started)) out(line);
          return result;
        } });
      } finally {
        clearInterval(sign);
      }
      // Say when it ended and where its report is: the log used to show only "still running", so nobody could tell how long a
      // crawl took (run 13: about 20 minutes on a small app, against about 9 in the docs).
      if (!crawled.complete) out(`Bucket ${id}: the interaction crawl did not finish; see ${crawled.report}.`);
      else out(`Bucket ${id}: the interaction crawl finished after ${Math.max(1, Math.round((Date.now() - crawlStarted) / 60000))} min; its report is ${crawled.report}.`);
      return crawled;
    };
    // What is there before the first such bucket is built is old: only what comes after it can be new.
    if (crawlDue && !state.crawlKnown && entry.step === 'build' && !entry.calls.builder) {
      state.crawlKnown = knownFrom(await runCrawl());
      writeState(root, state);
    }
    // A fixer whose model server answered with an error is asked again, twice at most (as the reviewer is: see askReviewer).
    const callFixer = async (text) => {
      let failure = await callWorker('fixer', text);
      for (let again = 0; again < 2 && transientWorkerError(failure); again += 1) {
        out(`Bucket ${id}: the fixer failed with an error of the model server, not of the work; asking again (${again + 1} of 2).`);
        failure = await callWorker('fixer', text);
      }
      return failure;
    };
    let designFeedback = '';
    // The part of a split review that the next reviewer call is for ({ number, of, keys, first }), or null for a review in one call.
    let reviewPart = null;
    const reviewParts = () => {
      const keys = designOn() ? designPairs({ shots: designShots(), refs: designRefs }).compare.map((item) => item.key) : [];
      const size = reviewPairsPerCall(orchestrator);
      const of = Math.ceil(keys.length / size);
      if (of < 2) return [null];
      return Array.from({ length: of }, (_, index) => ({ number: index + 1, of, keys: keys.slice(index * size, (index + 1) * size), first: index === 0 }));
    };
    const partText = () => {
      if (!reviewPart) return '';
      const only = 'Compare only the pairs listed below; the other parts compare the rest, and the script adds up the reports.';
      return reviewPart.first
        ? `\n\nThe pictures of this bucket are compared in several calls; this is part 1 of ${reviewPart.of}. Review the code as usual. ${only}`
        : `\n\nThe pictures of this bucket are compared in several calls; this is part ${reviewPart.number} of ${reviewPart.of}. Part 1 reviews the code: do not review the code again, and report what these pictures show. ${only}`;
    };
    const designText = () => {
      if (!designOn()) return '';
      const all = designPairs({ shots: designShots(), refs: designRefs });
      const pairs = reviewPart ? { compare: all.compare.filter((item) => reviewPart.keys.includes(item.key)), uncovered: reviewPart.first ? all.uncovered : [], unchecked: reviewPart.first ? all.unchecked : [] } : all;
      const warnings = designWarnings({ docs: designDocs, refs: designRefs });
      const names = (files) => files.map((file) => basename(file)).join(', ');
      return [
        `\n\nThe design this bucket implements is in ${designAt}. The script pairs each screenshot with the reference of the SAME viewport and theme. Open BOTH images of every pair, compare them, and list each pair in a block that starts with the line \`Compared:\`, one line each: \`- <screenshot> <-> <reference>: <what you saw>\`. The script checks that list and the files you really opened: a review that leaves a pair out is sent back, and a light screenshot is never compared with a dark reference.`,
        pairs.compare.map((item) => `- ${item.viewport} ${item.theme}: ${names(item.shots)} <-> ${names(item.refs)}`).join('\n'),
        'Compare the WHOLE screenshot with the WHOLE reference, not only the component the bucket is about. Anything the screenshot shows that the reference does not (a second header or navigation, a marketing section, a duplicated control, an extra toolbar, a bottom sheet where the reference has a popover) is a blocking finding, and so is anything the reference shows that the screenshot lacks. A screenshot that was scrolled or cropped to a component, so that the rest of the page cannot be seen, is itself a blocking finding: it must show the route as a user first sees it. A difference you can see is a defect, never a [nit].',
        pairs.uncovered.length ? `No reference exists for ${pairs.uncovered.map((item) => `${item.viewport} ${item.theme}`).join(', ')}: report that as a blocking finding.` : '',
        pairs.unchecked.length ? `The build has no screenshot for ${pairs.unchecked.map((item) => `${item.viewport} ${item.theme}`).join(', ')}: report that as a blocking finding.` : '',
        warnings.length ? `The script found written rules that may contradict the references:\n${warnings.map((warning) => `- ${warning}`).join('\n')}\n` : '',
        'A picture at one width hides what scrolls: for every table or scrolling row, compare its column set (names, order, count) and its scroll width with the children and the width of the design node in design/figma-spec.json (Grep by node id or layer name). A designed column that is missing, or a table that should scroll sideways and does not, is a blocking finding.',
        'If saved design values exist (the "Exact design values" section, design/figma-spec.json, design/sources/), they decide every number: a number in the code that differs from its saved value is a blocking finding (name the file, the saved value and the code line), and a written number that differs from a saved value is only a note, not a `[spec-conflict]`.',
        'If a written rule and a reference image disagree, or two written rules disagree, and no saved value settles it, do not choose between them: report a blocking finding tagged `[spec-conflict]`, naming both. The image is the design; the text is only a description of it.',
      ].filter(Boolean).join('\n');
    };
    const reviewReads = () => {
      try {
        return filesRead(readFileSync(join(root, FACTORY_DIR, 'logs', `${String(id).replace(/[^\w.-]+/g, '-')}-reviewer-${entry.calls.reviewer}.log`), 'utf8'));
      } catch {
        return null;
      }
    };
    const checkDesign = () => verifyReview({ reviewText: lastText, shots: designShots(), refs: designRefs, docs: designDocs, reads: reviewReads(), part: reviewPart });
    const lines = (result) => result.stdout.split(/\r?\n/).filter(Boolean);
    const stagedFiles = () => lines(git(root, ['diff', '--cached', '--name-only']));
    const editedTests = () => lines(git(root, ['diff', '--cached', '--name-status'])).filter((line) => /^[MR]/.test(line)).map((line) => line.split('\t').at(-1)).filter((file) => TEST_FILE.test(file));
    const redText = () => {
      const red = entry.redCheck;
      if (red?.state === 'red') return `\n\nThe script ran this bucket's new and changed tests (${red.files.join(', ')}) against the code from before the bucket, in a separate copy: the test command failed there and passes there without them. So the tests failed before the change: do not list that as unverified or not checked. Read ${red.log} and check they failed for the reason the bucket is about, not for an unrelated one (a missing file of the new code is expected).`;
      if (red?.state === 'green') return `\n\nThe script ran this bucket's new and changed tests (${red.files.join(', ')}) against the code from before the bucket, in a separate copy, and they PASSED there (${red.log}). The plan marks this bucket TDD: unless it changes no behaviour, or the test command does not run these files, no test fails without the change. Report that as a [bug] finding naming what a test must pin down.`;
      return '';
    };
    // Tests the approved plan says this bucket changes (its "Changes tests:" line): their new expectations are intended.
    const plannedTests = () => /^\s*-\s*Changes tests:(.*)$/m.exec(planExcerpt(planText, id) ?? '')?.[1] ?? '';
    const plannedText = () => {
      const planned = editedTests().filter((file) => plannedTests().includes(file));
      return planned.length ? `\n\nThe approved plan says this bucket changes these tests: ${planned.join(', ')} ("Changes tests:${plannedTests()}"). A new expectation that follows that line is right. A removed or skipped test, or a check made looser than the new behaviour needs, is still a blocking finding.` : '';
    };
    // A test this run wrote itself cannot be on the line: it did not exist when the plan was approved.
    const madeByRun = (file) => Boolean(state.startCommit) && git(root, ['cat-file', '-e', `${state.startCommit}:${file}`]).status !== 0;
    const runTestsText = () => {
      const made = editedTests().filter((file) => !plannedTests().includes(file) && madeByRun(file));
      return made.length ? `\n\nAn earlier bucket of this run added these tests and this bucket changed them: ${made.join(', ')}. A new expectation is right only where this bucket's plan changes that behaviour. A removed or skipped test, or a looser check, is a blocking finding.` : '';
    };
    const otherTests = () => editedTests().filter((file) => !plannedTests().includes(file) && !madeByRun(file));
    // What concerns the code and not the pictures is asked of the first part only.
    const reviewChecklist = () => [
      partText(),
      !reviewPart || reviewPart.first ? redText() : '',
      verify.line && (!reviewPart || reviewPart.first) ?`\n\nThe bucket's "Verify by" line: ${verify.line}\nThe script ran ${verify.commands.length ? `these commands from it, and they passed: ${verify.commands.map((command) => `\`${command}\``).join(', ')}` : 'no command from it'}. Check every other item of that line yourself (read the code, run read-only commands). An item about what the product does or how the code is (a screen, a behaviour, a file) that is not met is a blocking finding. An item about what the builder had to show or report (a test seen failing first, an output or count to report) is checked against the handoff's evidence; when the handoff gives none, write it as a [nit] marked "unverified", not as a blocking finding, because nobody can prove it after the fact. An item you cannot check with the tools you have (a visual comparison, a screenshot, a real device or browser) is not "not met": write it as a [nit] marked "unverified", and say what you did check instead (for example the structure, text and values against the design through its tools).` : '',
      layoutCommands(planText).length && (!reviewPart || reviewPart.first) ? `\n\nThe plan's "Layout check" (${layoutCommands(planText).map((command) => `\`${command}\``).join(', ')}) is run by the script${state.layoutFailsAtStart?.length ? `; ${state.layoutFailsAtStart.map((command) => `\`${command}\``).join(', ')} already failed before the run, so check by reading that this bucket adds no new violation` : ' and passed: look for layout rules it cannot check'}.` : '',
      entry.shots?.length ? `\n\nScreenshots of the end-to-end test of this bucket (open one or two and check they show what the bucket promised; one that does not is a blocking finding):\n${entry.shots.map((file) => `- ${file}`).join('\n')}` : '',
      entry.shotNotes?.themes?.length ? `\n\nThe same picture was saved as light and as dark, while other screens differ between the themes:\n${entry.shotNotes.themes.map((line) => `- ${line}`).join('\n')}\nLook at the test that saved each: when this bucket added or changed it and it does not switch the theme, that is a blocking finding; otherwise list it as [pre-existing].` : '',
      entry.shotNotes?.unchanged || entry.shotNotes?.repeated ? `\n\nAlready photographed, so not listed above: ${entry.shotNotes.unchanged} screenshot(s) look exactly as an earlier bucket left them, and ${entry.shotNotes.repeated} are the same picture as a listed one under another name. Their absence is not a finding; do not ask for them again.` : '',
      designText(),
      // A crawl from before the latest fixes says nothing about the change under review.
      (!reviewPart || reviewPart.first) && !entry.crawlDeferred ? crawlReviewText(entry.crawl) : '',
      !reviewPart || reviewPart.first ? reviewerLedgerText(state.ledger, id) : '',
      entry.codeOpen && (!reviewPart || reviewPart.first) ? `\n\nA code scan reported these places, and one fix round did not remove them. Judge each: it is blocking only when you can say who could abuse it, what they would send or do, and what they would get. Otherwise say in one line why it is safe.\n${entry.codeOpen}` : '',
      designFeedback ?`\n\nYour previous report was sent back by the script because:\n${designFeedback}\n${reviewPart ? 'Do this part again, this time opening and comparing every pair listed above, and write its whole report again.' : 'Review the change again, this time opening and comparing every pair, and write the whole report again.'}` : '',
      `\n\nThe files of this bucket (staged): ${stagedFiles().join(', ') || '(none)'}. A problem you find in any other file is old code: list it under Other findings as \`[pre-existing] <file:line> ...\`. It is never blocking and never a [bug] of this bucket, and the script sends it to no fixer; it is reported to the user.`,
      !reviewPart || reviewPart.first ? plannedText() + runTestsText() : '',
      otherTests().length && (!reviewPart || reviewPart.first) ? `\n\nExisting test files this bucket changed: ${otherTests().join(', ')}. Check that each was not weakened (an assertion removed or loosened, a test skipped or deleted, an expected value changed to match wrong output); a weakened test is a blocking finding.` : '',
      entry.lastReview ? `\n\nThis is review round ${entry.reviewRounds + 1}. The earlier review is in ${entry.lastReview}, and the fixer's report is the handoff file. First check that each earlier blocking and [bug] finding is fixed, in a section \`Earlier findings\` with one plain line each, \`- fixed: <finding>\` or \`- not fixed: <finding>\`, without a [bug] or [nit] tag; repeat a finding that is not fixed under Blocking findings or Other findings with its tag. Keep the earlier severities: do not raise an earlier [nit] to [bug] or blocking unless the code it points at changed since. Report new findings for new or changed code, or for a real bug the earlier review missed.` : '',
    ].join('');

    // One worker call: the prompt file, the process, the log and the usage record.
    let lastText = '';
    const callWorker = async (role, problemText) => {
      const worker = workerFor(orchestrator.workers, role);
      entry.calls[role] = (entry.calls[role] ?? 0) + 1;
      const number = entry.calls[role];
      const partly = (role === 'escalation' || (role === 'builder' && number > 1)) ? 'The files of this bucket may already be partly changed by an earlier attempt: run `git status` and `git diff` first and continue from there; do not start over.\n\n' : '';
      // Nobody reads a chat answer or approves a draft in a run (run 14: a builder ran the code-rules skill, wrote its draft into
      // the chat, "waited for approval" and changed nothing; the next attempt only heard "continue from git status").
      const nobodyAnswers = (role === 'builder' || role === 'fixer')
        ? 'Nobody reads your chat answer or approves a draft: do not wait for approval, and do not run a skill that interviews or drafts for approval (code rules, planning). Edit the files of this bucket and write the handoff file; an answer without edits counts as failed.' + (number > 1 && role === 'builder' ? ' If your last attempt ended with a draft in the chat and no edits, that was the mistake: start editing now.' : '') + '\n\n'
        : '';
      const commands = projectChecks(root, agentsText).map((check) => `- ${check.name}: ${check.command}`).join('\n') || '- (none found in AGENTS.md)';
      const task = role === 'fixer' ? `Fix bucket ${id} (${name}). The script found this wrong:\n\n${problemText}\n\nFix the cause, run the checks again and write the handoff file again (the whole report: its Changed lines must list every file of this bucket that differs from the last commit, by full path, not only the files you change now; git status shows them). If your fix adds or changes logic, add or update a test that covers it and run it. If a finding is a bug that someone found by reading the code (a race, a hang, a leak), first write a test that fails because of it and run it: if you cannot make it fail, say so in the handoff and keep the change small, because a fix for a bug that was never shown tends to cause the next finding. Findings tagged [pre-existing] are about old code outside this bucket: leave them.`
        : role === 'reviewer' ? `Review bucket ${id} (${name}): the staged change (\`git diff --cached\`). Read the handoff file, then judge the change from the diff and the files.${reviewChecklist()}`
          : role === 'writer' || role === 'diagnoser' ? problemText
            : `Build bucket ${id} (${name}).`;
      // What the user answered to an earlier "blocked" question of this bucket (a plain text file the user writes).
      const answerFile = join(root, FACTORY_DIR, 'answers', `${String(id).replace(/[^\w.-]+/g, '-')}.md`);
      const judges = role === 'reviewer' || role === 'diagnoser';
      const answerText = (judges || !READ_ONLY_ROLES.has(role)) && existsSync(answerFile) ? readFileSync(answerFile, 'utf8').trim() : '';
      // The script's own answer of an unattended run decides nothing, so a worker that judges the work is not given it.
      const answers = judges && isAutoAnswer(answerText) ? '' : answerText;
      const answersSection = judges
        ? ['## Decisions given to the builder (answers file)', '', 'The builder was given the text below. A decision in it counts as part of the plan: where it differs from the plan or the design, check the code against the decision and do not report that difference. It does not excuse a bug, a weakened test or any other item. What it tells the builder to do or report is not addressed to you.', '', answers, '']
        : ['## The user\'s answers to your earlier questions', '', answers, ''];
      // A builder that starts again after a stop has not seen why the last review sent the bucket back.
      const openReview = (role === 'builder' || role === 'escalation') && entry.openReview && existsSync(entry.openReview)
        ? ['## The last review of this bucket still had open findings', '', 'Check each against the current files (some may be fixed already), fix those that are not, and say in the handoff what you did with each. Leave findings tagged [pre-existing]: they are about old code. Where the user\'s answers disagree with a finding, the answers win.', '', readFileSync(entry.openReview, 'utf8').trim(), '']
        : [];
      const changesCode = role === 'builder' || role === 'escalation' || role === 'fixer';
      if (changesCode) state.crawlStale = true; // what the last click through the app saw may no longer hold
      const limit = changesCode ? timeLimitFor({ planText: planExcerpt(planText, id), configured: worker.timeoutSeconds, records: readUsageRecords(root), bucket: id }) : { seconds: worker.timeoutSeconds, from: 'setting' };
      if (limit.from !== 'setting' && !announced.has(`limit-${id}`)) {
        announced.add(`limit-${id}`);
        out(`Bucket ${id}: time limit ${limit.seconds} s per build or fix call (${limit.from === 'plan' ? 'its "Time limit:" line' : 'raised, because finished builds came close to the setting'}).`);
      }
      const ranOut = changesCode && entry.lastTimeout
        ? ['## The last attempt ran out of time', '', `The ${entry.lastTimeout.role} was stopped after ${entry.lastTimeout.seconds} s. Its work so far is in the files. Its whole log: ${entry.lastTimeout.log}. The last things it did:`, '', ...entry.lastTimeout.actions.map((action) => `- ${action}`), '', 'Do not wait for the same long step in the same way again.', '']
        : [];
      const savedSources = savedSourcesText(root, {
        nodes: parseNodesLine(planExcerpt(planText, id)),
        note: (text) => {
          // Said once per bucket, not once per worker call.
          if (scopeNotes.has(`${root}|${id}|${text}`)) return;
          scopeNotes.add(`${root}|${id}|${text}`);
          out(`Bucket ${id}: ${text}`);
        },
      });
      const prompt = [
        `# Factory worker task: ${task.split('\n')[0]}`,
        '',
        role === 'reviewer' ? reviewerText : role === 'writer' ? WRITER_RULES : role === 'diagnoser' ? DIAGNOSER_RULES : instructions,
        '',
        '## This run',
        `- Project folder: ${root}`,
        `- Branch: ${entry.branch} (do not switch branches and do not change git state)`,
        `- Bucket id: ${id}`,
        `- Handoff file: ${handoffRelative}`,
        `- factory.untrustedText: ${untrusted}`,
        '- Do not edit CHANGELOG.md and do not run git add, git commit or the changelog skill: the script writes the changelog entry and makes the commit.',
        '- In the handoff, write every file you changed or created on a `Changed:` line by its full path from the project folder, for example `src/locale/locales/pl.json`, never as `pl.json` or `en.json, pl.json`. The script compares the paths letter for letter and sends a changed file it cannot find in that list back to a fixer.',
        '- You may run the project commands below (checks, build, e2e) as often as you need, and you never need permission for that. Report `Status: blocked: <question>` only for a question that needs the user (a product decision or information that is not in the plan or the project), never for permission to run a command.',
        '- Stop every server, watcher or other background process you started before you finish (for example `functions serve` or a dev server); never leave one running.',
        ...(changesCode ? [`- This call is stopped after ${limit.seconds} s. Run a long command (an end-to-end suite) for the specs of this bucket first, with a time limit of its own and its output in a file under .claude/factory/logs/, and read that file.`] : []),
        '- Project commands:',
        commands,
        '',
        '## Your task',
        '',
        partly + nobodyAnswers + (role === 'builder' || role === 'escalation' ? 'Build the bucket whose plan follows.' : task),
        '',
        ...(changesCode && designLine ? ['## Structure of the design', '', 'For every table or scrolling row of this design, compare the column set (names, order, count) and the scroll width with the children and the width of its node in design/figma-spec.json, when that file exists. Check both in the end-to-end test: a screenshot shows only what fits.', ''] : []),
        // The numbers the script saved from the design tool: the one place a worker takes a design's numbers from.
        ...(role !== 'writer' && savedSources ? ['## Exact design values (saved from the design tool before the run)', '', savedSources, ''] : []),
        ...(role === 'writer' || role === 'sources' ? [] : conventionsBlock(projectConventions(root), role)),
        // A clean start loads no instruction file, so the rule would not reach the workers that write the code.
        ...(changesCode ? securityBlock(securityRule(root)) : []),
        // The Intent Anchor first: the goal, constraints and anything that holds for every bucket (a design source, a file key).
        // Without it a worker knows only its own bucket and has to ask for what the plan already says.
        '## The plan for this bucket',
        '',
        [intentAnchorText(planText), planExcerpt(planText, id)].filter(Boolean).join('\n\n'),
        '',
        ...ranOut,
        ...openReview,
        ...(answers ? answersSection : []),
      ].join('\n');
      const promptFile = writeFactoryText(join(root, FACTORY_DIR, 'prompts', `${String(id).replace(/[^\w.-]+/g, '-')}-${role}-${number}.md`), prompt);
      const values = { '{prompt_file}': promptFile, '{handoff}': handoff, '{bucket}': String(id), '{role}': role, '{cwd}': root };
      // One MCP file per role: each worker may be given its own servers.
      const cleanPaths = { mcp: join(root, FACTORY_DIR, 'clean', `mcp-${role}.json`), settings: join(root, FACTORY_DIR, 'clean', 'settings.json') };
      // Autonomous mode: no permission prompts for a Claude worker that changes files, and the deny list instead of an allowed list.
      const autonomous = orchestrator.autonomy === 'full' && isClaudeWorker(worker) ? makeAutonomous(worker.command, role) : { applied: false };
      const clean = cleanStartFor(autonomous.applied ? { ...worker, command: autonomous.command } : worker, role, cleanPaths, { root });
      for (const [key, text] of Object.entries(clean.files)) writeFactoryText(cleanPaths[key], text);
      if (clean.notes.length && !announced.has(role)) {
        announced.add(role);
        out(`Clean start (${role}): ${clean.notes.join('; ')}`);
      }
      if (autonomous.applied && !announced.has(`autonomy-${role}`)) {
        announced.add(`autonomy-${role}`);
        out(`Autonomous mode (${role}): no permission prompts; the deny list of scripts/autonomy.mjs still applies.`);
      }
      // A Claude worker may run the project's own checks, whatever package manager or tool they use.
      const allowed = isClaudeWorker(worker) ? allowChecks(clean.command, projectChecks(root, agentsText).map((check) => check.command)) : clean.command;
      const args = allowed.map((part) => Object.entries(values).reduce((text, [key, value]) => text.replaceAll(key, value), part));
      // A prompt over the worker's context budget is a failed attempt before any worker is started: the same prompt would
      // overflow again, so the caller does not retry it with the same worker.
      const promptTokens = Math.ceil(prompt.length / 4);
      const cap = orchestrator.limits.maxPromptTokens ?? (worker.side === 'local' ? DEFAULT_LOCAL_PROMPT_TOKENS : Infinity);
      if (promptTokens > cap) {
        return { tooLarge: true, reason: `the ${role} prompt is about ${promptTokens} tokens, over the limit of ${cap} for this worker, so no worker was started.`, details: `Prompt file: ${promptFile}` };
      }
      writeState(root, state);
      // Watchdog: a worker that is meant to change files (everything but the reviewer) and leaves both the tree and the handoff
      // file as they were has done nothing. (The handoff file is git-ignored, so a retry that only finishes the report counts.)
      const handoffTime = () => (existsSync(handoff) ? statSync(handoff).mtimeMs : null);
      const treeBefore = READ_ONLY_ROLES.has(role) ? null : treeFingerprint(root);
      const handoffBefore = handoffTime();
      // A worker must not commit, reset or switch branches: the script owns git. Checked around every call.
      const gitState = () => `${git(root, ['rev-parse', 'HEAD']).stdout.trim()} ${git(root, ['branch', '--show-current']).stdout.trim()}`;
      const gitBefore = gitState();
      // The budget of the whole run is checked before every worker starts: a run stops at its cap, not after it.
      const overBudget = budgetProblem(root, orchestrator.budgetUsd);
      if (overBudget) return { hard: true, reason: overBudget, details: '' };
      const nearBudget = budgetWarning(root, orchestrator.budgetUsd);
      if (nearBudget && !warned.has('budget')) {
        warned.add('budget');
        out(nearBudget);
      }
      const workerStarted = Date.now();
      // A worker call can run for an hour or more, and its log file exists only when it ends: say now and then that it is there.
      const stillWorking = setInterval(() => out(`Bucket ${id}: the ${role} worker is still working (${Math.round((Date.now() - workerStarted) / 60000)} min of at most ${Math.round(limit.seconds / 60)}).`), WORKER_SIGN_MINUTES * 60000);
      let result;
      try {
        const quietSeconds = orchestrator.limits.handoffQuietSeconds;
        // The handoff is the last thing a worker writes: one that then stays silent and does not end is held by what it started.
        const done = !changesCode ? null : () => {
          const written = handoffTime();
          return written !== null && written !== handoffBefore && Date.now() - written >= quietSeconds * 1000 && /^Status:\s*(done|blocked)/im.test(readFileSync(handoff, 'utf8'));
        };
        result = await runWorker({ root, args, worker, timeoutSeconds: limit.seconds,env: { ...clean.env, ...worker.env, ...clean.override }, maxOutputChars: orchestrator.limits.maxOutputChars, done, quietSeconds });
      } finally {
        clearInterval(stillWorking);
      }
  if (result.ended.length) out(`Bucket ${id}: ended what the ${role} worker left running: ${result.ended.join(', ')}.`);
  if (result.unlisted) out(`Warning: the processes of this machine could not be listed, so what the ${role} worker of bucket ${id} left running was not ended.`);
  if (result.timedOut) for (const line of freePorts(orchestrator.ports ?? [], workerStarted)) out(line);
      const logFile = join(root, FACTORY_DIR, 'logs', `${String(id).replace(/[^\w.-]+/g, '-')}-${role}-${number}.log`);
      mkdirSync(dirname(logFile), { recursive: true });
      writeFileSync(logFile, result.output);
      const parsed = parseWorkerOutput(result.output);
      lastText = parsed.text;
      if (result.startTokens !== null && result.startTokens > START_TOKENS_WARNING && !warnedStart.has(role)) {
        warnedStart.add(role);
        out(`Warning: the ${role} worker started with ${result.startTokens.toLocaleString('en-US')} tokens of context before it read the task, and the model re-reads that on every turn. See docs/clean-start.md.`);
      }
      const reached = contextStats(result.output).maxContext;
      if (serverContext && reached >= contextFullWarning(serverContext) && !warnedFull.has(`${id}:${role}`)) {
        warnedFull.add(`${id}:${role}`);
        out(`Warning: the ${role} worker of bucket ${id} used ${reached.toLocaleString('en-US')} of the server's ${serverContext.toLocaleString('en-US')} tokens of context. A worker that fills it cuts its own history and re-reads the task, and the call runs out of time; start the server with a larger context (--max-seq-length) if the buckets are large.`);
      }
      appendFileSync(join(root, FACTORY_DIR, 'usage.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), bucket: String(id), role, round: number, tool: worker.tool, side: worker.side, exit: result.exit, timedOut: result.timedOut, seconds: result.seconds, promptChars: prompt.length, promptTokens, cleanStart: clean.applied, mcp: clean.mcpServers ?? [], startTokens: result.startTokens, context: contextStats(result.output), usage: parsed.usage })}\n`);
      writeUsage(); // the summary is current after every call, so a run can be watched while it goes
      if (gitState() !== gitBefore) return { hard: true, reason: `the ${role} worker changed git state (a commit, a reset or another branch: now ${gitState()}, before ${gitBefore}); only the script may do that. Look at git log and git status before running again.`, details: parsed.text || result.output };
      // The usage limit of the account is not a failure of the work, and a second attempt meets the same limit: a hard stop with
      // the state kept, and the bucket is built again from where it was when the script is started after the reset.
      const limited = usageLimitIn(result.output);
      if (limited) return { hard: true, usageLimit: true, reason: `${usageLimitStop(limited)} The ${role} worker was cut off. Start the script again after the reset: it builds this bucket again from the saved state.`, details: parsed.text || result.output };
      if (result.timedOut) {
        const log = join(FACTORY_DIR, 'logs', basename(logFile));
        entry.timeouts = [...(entry.timeouts ?? []), { role, seconds: limit.seconds, log }];
        entry.lastTimeout = { role, seconds: limit.seconds, log, actions: lastActions(result.output) };
        writeState(root, state);
        // `progressed`: the call changed files or wrote a handoff before it ran out of time, so the next try builds on real work.
        const progressed = treeBefore !== null && (treeFingerprint(root) !== treeBefore || handoffTime() !== handoffBefore);
        return { reason: `the ${role} worker ran past its time limit of ${limit.seconds} s and was stopped.`, details: result.output, timedOut: true, progressed };
      }
      if (changesCode && result.exit === 0) delete entry.lastTimeout;
      if (result.exit !== 0) return { reason: `the ${role} worker failed (exit code ${result.exit}).`, details: result.output };
      if (treeBefore !== null && treeFingerprint(root) === treeBefore && handoffTime() === handoffBefore) {
        // A builder that is called again for a bucket that is already built (the run was started again after a stop in the fix or
        // review loop, which puts the bucket back to the build step) has nothing to change. That is not a failed try when the tree
        // already holds the bucket's work, a complete handoff of an earlier call says done, and the worker says so itself: the
        // checks and the review that follow decide whether the work is good (round 5, arm 2, buckets 9 and 10).
        const earlier = existsSync(handoff) ? readFileSync(handoff, 'utf8') : '';
        const holdsWork = git(root, ['status', '--porcelain', '--untracked-files=all']).stdout.split(/\r?\n/).some((line) => line.trim() && !line.slice(3).startsWith('.claude/factory/') && line.slice(3).trim() !== 'PLAN.md');
        const alreadyBuilt = (role === 'builder' || role === 'escalation') && number > 1 && Boolean(earlier) && handoffProblems(earlier).length === 0 && /^\s*Status:\s*done\b/im.test(parsed.text || '') && holdsWork;
        if (!alreadyBuilt) return { reason: `the ${role} worker finished but changed no files and wrote no handoff.`, details: parsed.text || result.output };
        out(`Bucket ${id}: the ${role} found nothing left to build (the bucket is already built and its handoff says done); going on to the checks and the review.`);
      }
      return null;
    };

    // A red CI run on this bucket's pull request: a fixer gets the cleaned log, then the usual checks, review and commit.
    // The supervisor found the remedy to be a change it may not make (a test, a screenshot, code) that the plan's Decision policy settles:
    // the fixer gets its instruction first, then the bucket goes through the checks and the review again.
    const fixerNote = ['verify', 'review'].includes(entry.step) || (entry.step === 'build' && entry.judged) ? takeSupervisorNote(root, id) : null;
    delete entry.judged;
    if (fixerNote) {
      out(`Bucket ${id}: the supervisor sent this to the fixer: ${fixerNote.instruction}`);
      const failure = await callFixer(`The supervisor looked into why the run stopped and says the remedy is a change you may make. Do exactly this, and nothing else:\n\n${fixerNote.instruction}\n\nWrite what you changed, and the plan rule you applied, under Notes in your handoff as a \`Decision:\` line.`);
      if (failure) return stop(`Bucket ${id}: ${failure.reason}`, failure.details);
      Object.assign(entry, { step: 'verify', fixRounds: 0, reviewRounds: 0, lastReview: null, lastFailure: null });
      writeState(root, state);
    }
    if (entry.step === 'ci-fix') {
      const failure = await callFixer(entry.ciLog);
      if (failure) return stop(`Bucket ${id}: ${failure.reason}`, failure.details);
      Object.assign(entry, { step: 'verify', fixRounds: 0, reviewRounds: 0, lastReview: null, lastFailure: null, ciFix: true });
      writeState(root, state);
    }

    // 2. Build, then verify and fix.
    if (entry.step === 'build') {
      // The builder gets `limits.maxAttempts` tries (a timeout, a crash or a call that changed no files is a failed try; a
      // prompt that is too large is not tried again, and a blocked handoff is the worker's own decision, judged below).
      // After that the `escalation` worker, when one is configured, builds the bucket once; otherwise the run stops.
      // One call that ran out of time after it had changed files gets one more try on top of the others: it was working, not
      // stuck (bucket 4 of the Qwen4 run needed 2 more minutes after 80, and the run would have stopped had that failed).
      let failure = null;
      let tries = 0;
      let extra = 0;
      for (; tries < orchestrator.limits.maxAttempts + extra; tries += 1) {
        failure = await callWorker('builder', null);
        if (!failure) break;
        out(`Bucket ${id}: builder attempt ${tries + 1} of ${orchestrator.limits.maxAttempts + extra} failed: ${failure.reason}`);
        if (failure.tooLarge) {
          tries += 1;
          break;
        }
        if (failure.hard) return stop(`Bucket ${id}: ${failure.reason}`, failure.details);
        if (failure.timedOut && failure.progressed && extra < 1) {
          extra += 1;
          out(`Bucket ${id}: the builder ran out of time but had changed files, so it gets one more try on top of the ${orchestrator.limits.maxAttempts}; it builds on what is there.`);
        }
      }
      if (failure && orchestrator.workers.escalation) {
        out(`Bucket ${id}: escalating to the ${orchestrator.workers.escalation.tool} worker.`);
        failure = await callWorker('escalation', null);
        if (failure) failure = { ...failure, reason: `${failure.reason} (the escalation worker was tried after ${tries} builder attempt${tries === 1 ? '' : 's'})` };
      } else if (failure && tries > 1) {
        failure = { ...failure, reason: `${failure.reason} (after ${tries} attempts)` };
      }
      if (failure) return stop(`Bucket ${id}: ${failure.reason}`, failure.details);
      entry.step = 'verify';
      writeState(root, state);
    }
    // A stop in this loop means the last attempt cannot be judged again as it is: the next run builds the bucket afresh.
    const stopAndRestart = (reason, details, next) => {
      // The work is there and was judged: the supervisor may send it to the fixer instead of having it built again.
      entry.judged = entry.step !== 'build';
      entry.step = 'build';
      entry.fixRounds = 0;
      entry.reviewRounds = 0;
      entry.crawlFixed = false;
      return stop(reason, details, next);
    };
    // The plan row and the staging come before the review: the review record is tied to the staged content, which must be
    // exactly what is committed.
    const stageBucket = () => {
      const changed = bucketFiles(root, state.untrackedAtStart ?? []);
      // A file the project tracks although its .gitignore lists it is a local setting as a rule (round 6: an edited
      // .claude/orchestrator.json): it stays out of the bucket's commit. `git add` refuses it outright when its folder is ignored.
      const ignoredTracked = new Set(git(root, ['ls-files', '-z', '--cached', '--ignored', '--exclude-standard']).stdout.split('\0').filter(Boolean));
      const leftOut = changed.map((file) => file.replaceAll('\\', '/')).filter((file) => file !== 'PLAN.md' && ignoredTracked.has(file));
      const files = changed.filter((file) => !leftOut.includes(file.replaceAll('\\', '/')));
      if (leftOut.length && leftOut.join() !== entry.leftOut?.join()) out(`Bucket ${id}: changed but not committed, because git tracks ${leftOut.length === 1 ? 'this file' : 'these files'} although .gitignore lists ${leftOut.length === 1 ? 'it' : 'them'}: ${leftOut.join(', ')}. If the change belongs to the bucket, commit it yourself.`);
      entry.leftOut = leftOut;
      // A CI fix leaves the plan row as it is: the bucket was marked done with its first commit.
      const planNow = readFileSync(join(root, 'PLAN.md'), 'utf8');
      const marked = entry.ciFix ? planNow : markBucketDone(planNow, id, `built by the driver, ${files.length} file${files.length === 1 ? '' : 's'}`);
      if (marked === null) return { reason: `Bucket ${id}: its row was not found in the bucket map of PLAN.md.`, details: '' };
      writeFileSync(join(root, 'PLAN.md'), marked);
      // A project that keeps its plan out of git (PLAN.md git-ignored) gets the row marked in its local file only.
      const planTracked = git(root, ['check-ignore', '-q', 'PLAN.md']).status !== 0;
      const paths = [...(planTracked ? ['PLAN.md'] : []), ...files];
      if (!paths.length) return { reason: `Bucket ${id}: there is nothing of this bucket to stage.`, details: '' };
      // A file the worker removed with `git rm` is already a staged deletion: its path is in neither the tree nor the
      // index any more, and `git add` would reject it ("pathspec did not match"). It is staged already, so leave it out.
      // Without --no-renames a moved file is listed as a rename and its old path is not seen as deleted (round 6, bucket 16).
      const stagedDeletions = new Set(git(root, ['diff', '--cached', '--name-only', '--no-renames', '--diff-filter=D']).stdout.split(/\r?\n/).filter(Boolean));
      const addable = paths.filter((file) => !stagedDeletions.has(file.replaceAll('\\', '/')));
      const staged = addable.length ? git(root, ['add', '-A', '--', ...addable]) : { status: 0, stderr: '' };
      if (staged.status !== 0) return { reason: `Bucket ${id}: git add failed.`, details: staged.stderr };
      // Only this bucket's files may be staged: anything else in the index (staged earlier by someone else) would be committed too.
      const expected = new Set(paths.map((file) => file.replaceAll('\\', '/')));
      const inIndex = git(root, ['diff', '--cached', '--name-only']).stdout.split(/\r?\n/).filter((file) => file && !expected.has(file));
      // What a tool installed while the worker ran (agent skills, MCP config) is not the bucket's: it leaves the index and stays untracked.
      const installed = inIndex.filter((file) => toolInstalled(root, file));
      if (installed.length) {
        git(root, ['restore', '--staged', '--', ...installed]);
        out(`Bucket ${id}: ${installed.length} file${installed.length === 1 ? '' : 's'} a tool installed while the worker ran (for example ${installed[0]}) ${installed.length === 1 ? 'is' : 'are'} not committed with the bucket; ${installed.length === 1 ? 'it stays' : 'they stay'} in the folder, untracked.`);
      }
      const extra = inIndex.filter((file) => !installed.includes(file));
      if (extra.length) return { reason: `Bucket ${id}: the index holds files that are not this bucket's, so they would be committed with it: ${extra.join(', ')}.`, details: 'Unstage them (git restore --staged <file>) and start the script again.' };
      return null;
    };
    entry.reviewRounds ??= 0;
    // What the ledger is brought up to date with: this review and the answers files (not the autonomy rule's own).
    const ledgerInput = (bucket, reviewText) => {
      const answersDir = join(root, FACTORY_DIR, 'answers');
      const ownerText = (existsSync(answersDir) ? readdirSync(answersDir).filter((file) => file.endsWith('.md')) : [])
        .map((file) => readFileSync(join(answersDir, file), 'utf8').trim())
        .filter((text) => !isAutoAnswer(text));
      return { bucket: id, reviewText, leftBugs: bucket.leftBugs, preExisting: bucket.preExisting, ownerText, autonomy: orchestrator.autonomy };
    };
    // Records a clean review of the staged content (the review gate ties a record to the staged tree).
    const recordReview = (review, suffix) => spawnSync('node', ['scripts/check-review-gate.mjs', 'record', '--blocking', '0', '--summary', `Reviewed by the ${review.tool} worker (script-driven factory)${suffix}`, '--findings-file', review.findings, ...(review.self ? ['--self-review'] : [])], { cwd: root, encoding: 'utf8' });
    // Click through the app. What this bucket brought goes to one fixer round; the rest is for the reviewer and the pull
    // request. Null when nothing went to the fixer, else what the fixer call returned.
    const crawlAndFix = async () => {
      entry.crawl = sortFindings(await runCrawl(), state.crawlKnown);
      state.lastCrawl = lookOf(entry.crawl);
      state.crawlStale = false;
      entry.crawlDeferred = false;
      if (entry.crawl.complete && entry.crawl.fresh.length && !entry.crawlFixed) {
        entry.crawlFixed = true;
        writeState(root, state);
        out(`Bucket ${id}: the interaction crawl found ${entry.crawl.fresh.length} new with this bucket; a fixer gets them (once).`);
        return { failure: await callFixer(crawlFixText(entry.crawl)) };
      }
      state.crawlKnown = remember(state.crawlKnown, entry.crawl);
      return null;
    };
    while (entry.step === 'verify' || entry.step === 'review') {
      if (entry.step === 'verify') {
        // The commit hook writes the changelog line; a line a worker wrote by hand would make the hook refuse the commit.
        if (changelogHook(root) && changedFiles(root).includes('CHANGELOG.md')) {
          git(root, ['checkout', 'HEAD', '--', 'CHANGELOG.md']);
          out(`Bucket ${id}: CHANGELOG.md was changed by a worker; put back to its committed text, because the commit hook writes the entry.`);
        }
        addPlanCommands();
        const clean = [];
        const newPackages = () => assessNewPackages({ root, setting: control('factory.security'), skip: state.untrackedAtStart ?? [], entry, packageCheck, clean });
        const newSecrets = () => assessNewSecrets({ root, skip: state.untrackedAtStart ?? [], entry, secretCheck, clean });
        const newCode = () => assessNewCode({ root, skip: state.untrackedAtStart ?? [], entry, codeCheck, clean });
        const verdict = await assess({ newPackages, newSecrets, newCode, clean, verifyCommands: verify.commands, env, limits: orchestrator.limits, ports: orchestrator.ports ?? [], out, root, handoff, agentsText, baseline, planText, id, e2eOn, skip: [...(state.untrackedAtStart ?? []), ...(entry.exportedRefs ?? [])], layoutFailsAtStart: state.layoutFailsAtStart ?? [], only:[...(designLine?.only ?? []), ...parseScreenshotsLine(planExcerpt(planText, id))], taken: takenShots(root, entry.branch), references: designRefs, design: Boolean(designLine), designDirs: designLine?.dirs ?? [] });
        // The platform is missing (or the e2e command is): nothing a worker can fix, and the build is fine, so the next run
        // checks again from here instead of building the bucket afresh.
        if (verdict.kind === 'halt') return stop(`Bucket ${id}: ${verdict.reason}`, verdict.details, 'What to do next: provide what is named above, then start `node scripts/factory-run.mjs` again. It runs the checks and the end-to-end test of this bucket again; the build is kept.');
        if (verdict.kind === 'malicious') return stop(`Bucket ${id}: ${verdict.reason}`, verdict.details, 'What to do next: do not install, build or run the project. Remove the package from the manifest and the lockfile, delete the installed packages, and replace secrets that were on this machine. Then start `node scripts/factory-run.mjs` again.');
        if (entry.packageNote) out(`Bucket ${id}: new packages: ${entry.packageNote}`);
        if (entry.secretNote) out(`Bucket ${id}: new secrets: ${entry.secretNote}`);
        if (entry.codeNote) out(`Bucket ${id}: new code: ${entry.codeNote}`);
        if (verdict.kind === 'ok') {
          entry.shots = verdict.shots;
          entry.shotNotes = verdict.shotNotes ?? null;
          entry.e2eCommand = verdict.e2eCommand;
          entry.lastFailure = null;
          await proveRed(id, entry);
          // The checks passed: click through the app. The findings never stop the run.
          // A design line declares a user interface. Without one, a bucket that changed only backend files brings nothing to click.
        const crawlIdle = crawlDue && !entry.ciFix && !designLine && backendOnly(changedFiles(root), (file) => TEST_FILE.test(file));
        if (crawlIdle) out(`Bucket ${id}: the interaction crawl is skipped: this bucket changed only backend files.`);
        // A review fix round that is not the last one does not click through the app (about 20 minutes each, run 15): the
          // crawl runs once the review is clean, or before the last review.
          entry.crawlDeferred = Boolean(crawlDue && !crawlIdle && !entry.ciFix && entry.reviewRounds > 0 && entry.reviewRounds < MAX_FIX_ROUNDS);
          if (entry.crawlDeferred) out(`Bucket ${id}: the interaction crawl waits until the review is clean or the last fix round.`);
          if (crawlDue && !crawlIdle && !entry.ciFix && !entry.crawlDeferred) {
            const sent = await crawlAndFix();
            if (sent?.failure) return stopAndRestart(`Bucket ${id}: ${sent.failure.reason}`, sent.failure.details);
            if (sent) continue;
          }
          const problem = stageBucket();
          if (problem) return stop(problem.reason, problem.details);
          entry.step = reviewing ? 'review' : 'commit';
          writeState(root, state);
          continue;
        }
        if (verdict.kind === 'blocked') {
          const answerFile = join(FACTORY_DIR, 'answers', `${String(id).replace(/[^\w.-]+/g, '-')}.md`);
          // Autonomous mode: the plan's Decision policy answers once, the builder goes on from the tree it has; a second
          // block (a hard stop of the policy, or a question it does not cover) is the owner's.
          if (orchestrator.autonomy === 'full' && (entry.autoAnswers ?? 0) < MAX_AUTO_ANSWERS && !needsOwnerAction(verdict.question)) {
            entry.autoAnswers = (entry.autoAnswers ?? 0) + 1;
            writeFactoryText(join(root, answerFile), autoAnswerText(verdict.question));
            writeState(root, state);
            out(`Bucket ${id}: the builder asked "${verdict.question}"; the plan's Decision policy answers it (autonomous mode). The owner is asked only if it asks again.`);
            const again = await callWorker('builder', null);
            if (again) return stopAndRestart(`Bucket ${id}: ${again.reason}`, again.details);
            entry.fixRounds = 0;
            continue;
          }
          if (orchestrator.autonomy === 'full' && needsOwnerAction(verdict.question)) out(`Bucket ${id}: the builder asks for something only the owner can do or give, so the Decision policy does not answer it.`);
          askOwner(id, [{ text: verdict.question }]);
          return stopAndRestart(`Bucket ${id}: the builder is blocked: ${verdict.question}`, verdict.details, `What to do next: the builder asked a question that needs you. The assistant that started the run asks you in its chat and starts the run again with your reply. By hand: \`node scripts/factory-run.mjs --answer "<your answer>"\`; the script puts it into the worker's prompt. If you are an AI agent that started this run: ask the user now with your question tool and pass on only what they reply; never answer for them. (If the question was only about running a project command, the answer may say that it may run the command as often as it needs.)`);
        }
        if (verdict.kind === 'stop') return stopAndRestart(`Bucket ${id}: ${verdict.reason}`, verdict.details);
        if (entry.fixRounds >= MAX_FIX_ROUNDS) return stopAndRestart(`Bucket ${id}: still failing after ${MAX_FIX_ROUNDS} fix rounds: ${verdict.summary}`, verdict.text);
        // A fix that leaves the failure exactly as it was will not do better a second time: stop instead of spending rounds.
        const fingerprint = failureFingerprint(verdict.text);
        if (entry.fixRounds > 0 && entry.lastFailure === fingerprint) return stopAndRestart(`Bucket ${id}: the fix did not change the failure (${verdict.summary} failed the same way twice).`, verdict.text);
        entry.lastFailure = fingerprint;
        entry.fixRounds += 1;
        // fixRounds counts the tries at this failure; `fixes` every fix of the bucket, those a review asked for included.
        entry.fixes = (entry.fixes ?? 0) + 1;
        out(`Bucket ${id}: ${verdict.summary}; check fix ${entry.fixRounds} of ${MAX_FIX_ROUNDS}.`);
        const failure = await callFixer(verdict.text);
        if (failure) return stopAndRestart(`Bucket ${id}: ${failure.reason}`, failure.details);
        continue;
      }

      // The review of the staged change by a fresh worker that must not change anything.
      const before = treeFingerprint(root);
      // A bucket that names a design must be able to be checked against it: references to compare with, screenshots to compare.
      if (designLine && designEmpty.length) return stop(`Bucket ${id}: its plan says "Design: ${designAt}", but ${designLine.dirs.length === 1 ? 'that folder' : designEmpty.join(', ')} has no reference images, so the build cannot be checked against the design.`, '', `What to do next: put the reference images (named like web-1440-light.png) in ${designEmpty.join(', ')}, or correct the Design line, then start the script again.`);
      if (designLine && !entry.shots?.length) return stop(`Bucket ${id}: its plan says "Design: ${designAt}", but the bucket produced no screenshots to compare with it.`, '', 'What to do next: mark the bucket `E2E: yes` with tests.e2e on, and make the e2e test save one screenshot per viewport and theme (named like home-web-1440-light.png) in e2e-out/, then start the script again.');
      const parts = reviewParts();
      const reports = [];
      // The parts that finished are kept in the run state, so a time-out or a stop in part 4 of 9 does not make the next start
      // compare parts 1-3 again (run 13: each part took up to 50 minutes on a local model). They count only for the same split
      // of the same change; after the review ends, the change is fixed or done and they are dropped.
      const split = JSON.stringify(parts.map((part) => part?.keys ?? null));
      if (entry.reviewDone?.split === split && entry.reviewDone.change === before) {
        reports.push(...entry.reviewDone.reports);
        out(`Bucket ${id}: review parts 1-${reports.length} of ${parts.length} were finished before the stop; they are kept.`);
      } else delete entry.reviewDone;
      const askReviewer = async (index) => {
        reviewPart = parts[index];
        designFeedback = (reports[index]?.check?.problems ?? []).map((problem) => `- ${problem}`).join('\n');
        let failure = await callWorker('reviewer', null);
        // A local model server that answers one call with an error (run 13: HTTP 500 "failed to process mtmd chunk" on a picture)
        // is asked again, twice at most, instead of stopping the whole run.
        for (let again = 0; again < 2 && transientWorkerError(failure); again += 1) {
          out(`Bucket ${id}: the reviewer failed with an error of the model server, not of the work; asking again (${again + 1} of 2).`);
          failure = await callWorker('reviewer', null);
        }
        if (failure) return stop(`Bucket ${id}: ${failure.reason}`, failure.details);
        if (treeFingerprint(root) !== before) return stopAndRestart(`Bucket ${id}: the reviewer changed files or the index; a reviewer must only read. Look at git status before running again.`, lastText);
        // The design check: the review must have compared every viewport and theme, and really opened the pictures.
        reports[index] = { text: lastText, check: designOn() ? checkDesign() : null };
        if (parts.length > 1) {
          entry.reviewDone = { split, change: before, reports: [...reports] };
          writeState(root, state);
        }
        return null;
      };
      // The reports so far as one: its text is what the fixer reads and what is recorded.
      const allReports = () => {
        lastText = joinReviews(reports.map((report) => report.text));
        if (!designOn()) return null;
        const checks = reports.map((report) => report.check);
        return { ...checks[0], ok: checks.every((check) => check.ok), problems: checks.flatMap((check) => check.problems) };
      };
      if (parts.length > 1) out(`Bucket ${id}: the design pairs are compared in ${parts.length} reviewer calls (limits.reviewPairsPerCall: ${reviewPairsPerCall(orchestrator)}).`);
      if (parts.length >= MANY_REVIEW_CALLS) out(`Warning: that is a long review. If the bucket did not change all those screens, end its "Design:" line with (screenshots: <prefix>*).`);
      // The pictures of one part (its screenshots and references, byte for byte): what its report was about.
      const partPrint = (index) => {
        const keys = parts[index]?.keys ?? [];
        const items = designPairs({ shots: designShots(), refs: designRefs }).compare.filter((item) => keys.includes(item.key));
        return JSON.stringify(items.map((item) => [item.key, item.shots.map(shotHash), item.refs.map(shotHash)]));
      };
      for (let index = reports.length; index < parts.length; index += 1) {
        // From the second review on (after a fix), a part that only compares pictures is not asked again when its pictures are
        // the same as when it was reviewed clean: nothing it looked at has changed. Part 1 reviews the code, so it always runs.
        const kept = entry.partCache?.[index];
        if (index > 0 && parts.length > 1 && kept && kept.print === partPrint(index) && kept.report.check?.ok && parseReview(kept.report.text).blocking === 0) {
          reports[index] = kept.report;
          out(`Bucket ${id}: review part ${index + 1} of ${parts.length}: the pictures are the same as in its clean review, so it is not asked again.`);
          continue;
        }
        const halted = await askReviewer(index);
        if (halted) return halted;
      }
      delete entry.reviewDone;
      if (parts.length > 1) entry.partCache = parts.map((part, index) => (index > 0 && reports[index] ? { print: partPrint(index), report: reports[index] } : null));
      else delete entry.partCache;
      let designCheck = allReports();
      // A screenshot with no reference is not for the reviewer to repair: the bucket's e2e test saves a viewport or theme the design does
      // not have (round 5, arm 2, bucket 5: light Polish shots, the design has only a dark Polish frame). The fixer takes those
      // screenshots out once; if the same problem is still there after that, it is the owner's.
      if (designCheck && !designCheck.ok && designCheck.pairs.uncovered.length && !entry.designFixes) {
        entry.designFixes = 1;
        const uncoveredNames = designCheck.pairs.uncovered.map((item) => `${item.viewport} ${item.theme} (${item.shots.map((file) => basename(file)).join(', ')})`).join('; ');
        out(`Bucket ${id}: the build saves screenshots that have no reference in ${designAt} (${designCheck.pairs.uncovered.map((item) => `${item.viewport} ${item.theme}`).join(', ')}); the fixer takes them out of the e2e test.`);
        const fixed = await callFixer(`The design folder ${designAt} has no reference image for: ${uncoveredNames}. The plan's Decision policy says what to do when a theme or viewport has no reference: save and compare only the themes and viewports that have a reference, and list the others under Notes as a Known gap. Change this bucket's e2e test so it saves screenshots only for the viewports and themes that have a reference in ${designAt}, and delete the screenshot files named above from e2e-out/ (that folder is not committed). Do not add reference images and do not change ${designAt}. Run the bucket's e2e command again and write the Known gap in your handoff Notes.`);
        if (fixed) return stopAndRestart(`Bucket ${id}: ${fixed.reason}`, fixed.details);
        entry.step = 'verify';
        entry.fixRounds = 0;
        writeState(root, state);
        continue;
      }
      let designAsks = 0;
      while (designCheck && !designCheck.ok && designAsks < MAX_DESIGN_ASKS) {
        designAsks += 1;
        out(`Bucket ${id}: the review did not cover the design (${designCheck.problems.length} problem(s)); asking the reviewer again (${designAsks} of ${MAX_DESIGN_ASKS}).`);
        // What was missing, so a watcher can tell a reviewer that left pairs out from a script that expects the wrong pairs.
        for (const problem of designCheck.problems.slice(0, 6)) out(`  - ${String(problem).replace(/\s+/g, ' ').slice(0, 240)}`);
        if (designCheck.problems.length > 6) out(`  - ... and ${designCheck.problems.length - 6} more (all of them go to the reviewer).`);
        // Only the parts that fell short are asked again.
        for (const index of reports.flatMap((report, at) => (report.check.ok ? [] : [at]))) {
          const halted = await askReviewer(index);
          if (halted) return halted;
        }
        designCheck = allReports();
      }
      if (designCheck && !designCheck.ok) {
        writeFactoryText(join(root, FACTORY_DIR, 'review', `${String(id).replace(/[^\w.-]+/g, '-')}-${entry.calls.reviewer}.md`), lastText);
        return stop(`Bucket ${id}: the reviewer did not compare the whole design after ${MAX_DESIGN_ASKS} more tries, so the review cannot be trusted.`, designCheck.problems.map((problem) => `- ${problem}`).join('\n'), 'What to do next: look at the screenshots and the design images yourself, or start the script again to have the reviewer try once more.');
      }
      for (const warning of designCheck?.warnings ?? []) out(`Bucket ${id}: design warning: ${warning}`);
      const scope = { tracked: lines(git(root, ['ls-files'])), changed: stagedFiles() };
      const review = sumReviews(reports.map((report) => parseReview(report.text, scope)));
      // A conflict between the written spec and the design is for the user to decide, never for a fixer.
      const conflicts = specConflictLines(lastText);
      if (conflicts.length) {
        writeFactoryText(join(root, FACTORY_DIR, 'review', `${String(id).replace(/[^\w.-]+/g, '-')}-${entry.calls.reviewer}.md`), lastText);
        askOwner(id, conflicts.map((line) => ({ text: line.trim() })));
        return stop(`Bucket ${id}: the reviewer found a conflict between the written spec and the design, which only you can decide.`, conflicts.map((line) => line.trim()).join('\n'), 'What to do next: decide which is right, the design image or the text. The assistant that started the run asks you in its chat and starts the run again with your reply (by hand: `--answer "<which is right>"`). Or correct the wrong one yourself (the design pack or PLAN.md) and start the script again.');
      }
      if (review.blocking === null) return stop(`Bucket ${id}: the reviewer's report has no "Blocking: <number>" line, so it cannot be recorded.`, lastText);
      const findings = writeFactoryText(join(root, FACTORY_DIR, 'review', `${String(id).replace(/[^\w.-]+/g, '-')}-${entry.calls.reviewer}.md`), lastText);
      // Findings in old code are kept for the user (the finish summary, later the PR text), never sent to a fixer.
      // The latest review's list stands (old code is never fixed here, and each round words the same finding anew).
      if (review.preExisting.length) entry.preExisting = review.preExisting.map((line) => line.replace(/^(?:\d+\.|[-*])\s*/, ''));
      if (review.preExisting.length) out(`Bucket ${id}: ${review.preExisting.length} finding(s) in code this bucket did not change; listed for you, not fixed.`);
      // After the fix rounds, [bug] findings that are not blocking do not end the run: the change is committed and they are listed under
    // Known gaps of the pull request, for the owner to read at the merge. A blocking finding still stops it.
    const leftOver = review.blocking === 0 && review.bugs > 0 && entry.reviewRounds >= MAX_FIX_ROUNDS;
    if (leftOver) {
      entry.leftBugs = review.bugLines.map((line) => line.replace(/^(?:\d+\.|[-*])\s*/, ''));
      out(`Bucket ${id}: ${review.bugs} [bug] finding(s) are not blocking and stay after ${MAX_FIX_ROUNDS} fix rounds: they go to Known gaps of the pull request.`);
    }
    if ((review.blocking > 0 || review.bugs > 0) && !leftOver) {
        entry.lastReview = findings;
        entry.openReview = findings;
        if (entry.reviewRounds >= MAX_FIX_ROUNDS) return stopAndRestart(`Bucket ${id}: the review still finds problems after ${MAX_FIX_ROUNDS} fix rounds (${review.blocking} blocking, ${review.bugs} [bug]).`, [savedDiagnosis(entry) && `## The diagnosis before the last fix round\n\n${savedDiagnosis(entry).trim()}\n\n## The last review`, lastText].filter(Boolean).join('\n\n'));
        entry.reviewRounds += 1;
        out(`Bucket ${id}: review found ${review.blocking} blocking and ${review.bugs} [bug] finding(s); fix round ${entry.reviewRounds}`);
        const reviewText = lastText;
        // Two fix rounds have not settled it: before the last one, a worker that only reads looks for the cause. Once per bucket.
        if (entry.reviewRounds === MAX_FIX_ROUNDS && !entry.diagnosisAsked && workerFor(orchestrator.workers, 'diagnoser')) {
          const folderName = String(id).replace(/[^\w.-]+/g, '-');
          const styles = join(FACTORY_DIR, 'crawl', folderName, 'styles.json');
          const before = treeFingerprint(root);
          out(`Bucket ${id}: asking the diagnoser why the findings survived two fix rounds`);
          const failure = await callWorker('diagnoser', diagnoserTask({ id, name, reviewText, handoff: handoffRelative, shots: entry.shots, references: designRefs, styles: existsSync(join(root, styles)) ? styles : null }));
          if (treeFingerprint(root) !== before) {
            entry.diagnosisAsked = true;
            return stopAndRestart(`Bucket ${id}: the diagnoser changed files or the index; it must only read. Look at git status before running again.`, lastText);
          }
          if (failure?.hard) return stopAndRestart(`Bucket ${id}: ${failure.reason}`, failure.details);
          entry.diagnosisAsked = true;
          if (failure || !lastText.trim()) out(`Bucket ${id}: no diagnosis (${failure ? failure.reason : 'the diagnoser printed nothing'}); the last fix round goes on without one.`);
          else entry.diagnosis = writeFactoryText(join(root, FACTORY_DIR, 'diagnosis', `${folderName}.md`), lastText);
          writeState(root, state);
        }
        entry.fixes = (entry.fixes ?? 0) + 1;
        const fixed = await callFixer(withDiagnosis(`A reviewer read the staged change and found problems (blocking findings and [bug] findings must be fixed; [nit] ones may stay):\n\n${reviewText}`, savedDiagnosis(entry)));
        if (fixed) return stopAndRestart(`Bucket ${id}: ${fixed.reason}`, fixed.details);
        entry.step = 'verify';
        entry.fixRounds = 0;
        writeState(root, state);
        continue;
      }
      delete entry.openReview;
      // The fixes of this review have not been clicked through yet.
      if (entry.crawlDeferred) {
        const sent = await crawlAndFix();
        if (sent?.failure) return stopAndRestart(`Bucket ${id}: ${sent.failure.reason}`, sent.failure.details);
        if (sent) {
          entry.step = 'verify';
          entry.fixRounds = 0;
          writeState(root, state);
          continue;
        }
      }
      // With full autonomy a bug an earlier bucket left is fixed here instead of holding the commit: one try, on a copy of the
      // ledger to see which would hold it. What is still open after its review is the owner's.
      if (orchestrator.autonomy === 'full' && !entry.ledgerFix) {
        const { overdue } = updateLedger(structuredClone(state), ledgerInput(entry, lastText));
        if (overdue.length) {
          entry.ledgerFix = true;
          entry.fixes = (entry.fixes ?? 0) + 1;
          out(`Bucket ${id}: earlier buckets left ${overdue.length} bug(s) open (${overdue.map((item) => item.id).join(', ')}); a fixer gets them now.`);
          const fixed = await callFixer(`Earlier buckets left these bugs in the code and they are still open. Fix each one, with a test that fails without the fix, and change nothing else:\n\n${overdue.map((item) => `- ${describeItem(item)}`).join('\n')}`);
          if (fixed) return stopAndRestart(`Bucket ${id}: ${fixed.reason}`, fixed.details);
          delete entry.leftBugs;
          Object.assign(entry, { step: 'verify', fixRounds: 0, lastFailure: null });
          writeState(root, state);
          continue;
        }
      }
      const self = JSON.stringify(workerFor(orchestrator.workers, 'reviewer').command) === JSON.stringify(orchestrator.workers.builder.command);
      entry.review ={ findings, self, tool: workerFor(orchestrator.workers, 'reviewer').tool, tree: git(root, ['write-tree']).stdout.trim() };
      const recorded = recordReview(entry.review, '');
      if (recorded.status !== 0) return stop(`Bucket ${id}: the review could not be recorded.`, `${recorded.stdout}${recorded.stderr}`);
      if (self) out(`Bucket ${id}: the reviewer runs the same command as the builder, so the review is recorded as a self-review; a gate that wants an independent review will ask for one at push time.`);
      entry.step = 'commit';
      writeState(root, state);
    }

    // 3. Commit (the plan row and the staging were done before the review).
    if (entry.step === 'commit') {
      // What this review and earlier ones left open goes into the carry-forward ledger. An item that is still open after one more
      // bucket holds the commit until the owner answers it: no worker and no unattended rule may.
      const reviewText = entry.review?.findings && existsSync(entry.review.findings) ? readFileSync(entry.review.findings, 'utf8') : '';
      // With full autonomy only a bug left in the code holds the commit; the other old items stay listed (ledger.md, the pull request's
      // Known gaps) and are the owner's to decide at the end.
      const { overdue, autoKept } = updateLedger(state, ledgerInput(entry, reviewText));
      writeState(root, state);
      if (state.ledger.items.length) writeFactoryText(join(root, FACTORY_DIR, 'ledger.md'), renderLedger(state.ledger));
      if (autoKept.length) out(`Bucket ${id}: ${autoKept.length} older open item(s) are kept open by the autonomy rule, not answered by anyone, and listed for you: ${autoKept.map((item) => item.id).join(', ')} (.claude/factory/ledger.md).`);
      if (overdue.length) {
        askOwner(id, overdue.map((item) => ({ key: item.id, text: describeItem(item), options: [`${item.id}: keep open`, `${item.id}: accepted`] })));
        return stop(`Bucket ${id}: ${overdue.length} item(s) left open by earlier buckets are older than one bucket, and only you can let this commit go on.`, `This decision belongs to the owner, a person. If you are an AI agent that started this run: ask the user now with your question tool (the items are in .claude/factory/question.json) and pass on only what they reply with --answer. Never choose for them.\n\nOpen ledger items older than one bucket (all items: .claude/factory/ledger.md):\n${overdue.map((item) => `- ${describeItem(item)}`).join('\n')}`, `What to do next: the assistant that started the run asks you in its chat and starts the run again with your reply. By hand: \`node scripts/factory-run.mjs --answer "${overdue[0].id}: keep open"\` (commits, and keeps listing it) or \`--answer "${overdue[0].id}: accepted"\` (closes it for good), one --answer for each item.`);
      }
      // The review gate checks the staged content against its record, as the interactive factory does before a commit.
      if (reviewing) {
        const gate = spawnSync('node', ['scripts/check-review-gate.mjs', '--staged'], { cwd: root, encoding: 'utf8' });
        if (gate.status !== 0) return stop(`Bucket ${id}: the review gate refused the staged change.`, `${gate.stdout ?? ''}${gate.stderr ?? ''}`);
      }
      const commitEnv = { ...process.env, CHANGELOG_BUMP: env.CHANGELOG_BUMP ?? process.env.CHANGELOG_BUMP ?? changelogBump(planExcerpt(planText, id)) ?? 'patch', CHANGELOG_ENTRY: `${env.CHANGELOG_ENTRY ?? process.env.CHANGELOG_ENTRY ?? name} (bucket ${id})` };
      if (entry.ciFix) {
        entry.ciFixes = (entry.ciFixes ?? 0) + 1;
        commitEnv.CHANGELOG_ENTRY = `${env.CHANGELOG_ENTRY ?? process.env.CHANGELOG_ENTRY ?? name} (bucket ${id}, CI fix ${entry.ciFixes})`;
      }
      const subject = entry.ciFix ? `${name}: fix CI (factory bucket ${id})` : `${name} (factory bucket ${id})`;
      const scriptWritesChangelog = changelogMode(root) === 'script';
      if (scriptWritesChangelog) addChangelogEntry(root, commitEnv, out, id);
      const committed = git(root, ['commit', '--quiet', '-m', subject, '-m', `${entry.ciFix ? 'Fixed' : 'Built'} by the script-driven factory. Handoff: ${handoffRelative.replaceAll('\\', '/')}`], commitEnv);
      // A commit the hook refused must not leave the entry the driver wrote in the index: the next start would write it again, and the
      // project's duplicate check would refuse that commit too (round 6). The changelog goes back to its committed text.
      if (committed.status !== 0 && scriptWritesChangelog) git(root, ['checkout', 'HEAD', '--', 'CHANGELOG.md']);
      if (committed.status !== 0) return stop(`Bucket ${id}: git commit failed (a commit hook refused, or git reported an error).`, `${committed.stdout}${committed.stderr}`);
      // The commit hook may add a changelog line, so the committed tree is not the reviewed one. When that line is the only
      // difference, the same review is recorded for the committed tree (the index now equals HEAD); any other difference gets no record.
      if (reviewing && entry.review?.tree) {
        const committedTree = git(root, ['rev-parse', 'HEAD^{tree}']).stdout.trim();
        const differing = committedTree === entry.review.tree ? [] : git(root, ['diff', '--name-only', entry.review.tree, committedTree]).stdout.split(/\r?\n/).filter(Boolean);
        if (differing.length && differing.every((file) => file === 'CHANGELOG.md')) {
          const again = recordReview(entry.review, ', plus the changelog line the commit hook added');
          if (again.status !== 0) out(`Bucket ${id}: the review of the committed tree could not be recorded: ${again.stderr.trim()}`);
        }
      }
      entry.step = 'done';
      // The run moved on, so the repairs of the table are available again. The supervisor's counts stay with the saved run.
      if (state.recoveries) state.recoveries = Object.fromEntries(Object.entries(state.recoveries).filter(([key]) => key.startsWith('supervisor')));
      if (entry.ciFix) entry.ciFix = false;
      else entry.commit = git(root, ['rev-parse', '--short', 'HEAD']).stdout.trim();
      recordShots(root, state, entry);
      writeState(root, state);
      built.push({ id, name, branch: entry.branch });
      out(`Bucket ${id} ${name}: built and committed on ${entry.branch}`);
    }

    // 4. The pull request text (local mode: a file; nothing is pushed). One per branch: per bucket in a stack, one for the
    // whole plan on a single branch, written after its last bucket.
    const lastOfSingle = layout === 'single' && item === todo.at(-1) && Object.values(state.buckets).every((bucket) => bucket.step === 'done');
    if (entry.step === 'done' && !entry.prText && (layout !== 'single' || lastOfSingle)) {
      const ids = layout === 'single' ? Object.keys(state.buckets).filter((key) => state.buckets[key].branch === entry.branch) : [id];
      const first = state.buckets[ids[0]];
      const base = first.baseCommit ?? `${first.commit}^`;
      const facts = prFacts({ root, state, ids, baseline, agentsText, e2eOn, planText });
      const fileKey = layout === 'single' ? slug(entry.branch.replace(/^factory\//, '')) : String(id).replace(/[^\w.-]+/g, '-');
      const before = treeFingerprint(root);
      const failure = await callWorker('writer', [
        `Write the first part of the pull request text for branch ${entry.branch}: the change from \`${base}\` to HEAD.`,
        `Read it with \`git log --oneline ${base}..HEAD\` and \`git diff ${base}..HEAD\`, and the handoff file. Output only Markdown, with no code fence around it: a first line \`## <title>\`, then two to four plain sentences on what changed for the user, then only the sections that have something real to say: \`### What's new\`, \`### Behaviour changes\`, \`### Code organisation\`, \`### Dependencies\`.`,
        'Do not write a Verification, Known gaps, Test plan or token section: the script adds those from what it measured. Change no files.',
      ].join('\n\n'));
      if (treeFingerprint(root) !== before) return stop(`Bucket ${id}: the PR text writer changed files; it must only read. Look at git status before running again.`, lastText);
      const prose = failure ? '' : prosePart(lastText);
      if (failure || !prose) out(`Bucket ${id}: the PR text summary was not written (${failure?.reason ?? 'the writer printed no "## " title'}); the file has the script's facts only.`);
      const records = readUsageRecords(root).filter((record) => ids.includes(String(record.bucket)));
      const text = assemblePrText({ title: ids.map((key) => state.buckets[key].name).join(', '), prose, facts, usage: renderUsage(records) });
      writeFactoryText(join(root, FACTORY_DIR, `pr-${fileKey}.md`), text);
      for (const key of ids) state.buckets[key].prText = join(FACTORY_DIR, `pr-${fileKey}.md`);
      writeState(root, state);
      out(`Bucket ${id}: PR text in ${join(FACTORY_DIR, `pr-${fileKey}.md`)}`);
    }
  }
  // After the last bucket, one look over the whole result: every design frame as built or not, and what a click through
  // the app finds. The last look is used again when nothing was built after it. It reports and stops nothing.
  if (built.length) {
    const finalPlan = readFileSync(join(root, 'PLAN.md'), 'utf8');
    const rows = coverage({ frames: auditPlan({ planText: finalPlan, spec: readSavedSpec(root) }).frames, planText: finalPlan, shots: Object.fromEntries(Object.entries(state.buckets).map(([key, bucket]) => [key, bucket.shots ?? []])) });
    if (state.lastCrawl && state.crawlStale && crawlUnavailable({ root, e2eControl: control('tests.e2e'), settings: orchestrator.crawl }) === null) {
      out('Final sweep: the interaction crawl clicks through the finished app.');
      const crawled = await crawlApp({ root, id: 'final', run: async (args) => {
        const started = Date.now();
        const result = await runWorker({ root, args, timeoutSeconds: orchestrator.limits.crawlTimeoutSeconds });
        if (result.timedOut) for (const line of freePorts(orchestrator.ports ?? [], started)) out(line);
        return result;
      } });
      state.lastCrawl = lookOf(sortFindings(crawled, null));
      state.crawlStale = false;
    }
    const sweepFile = join(root, FACTORY_DIR, 'final-sweep.md');
    const sweep = formatSweep({ rows, crawl: state.lastCrawl ?? null });
    rmSync(sweepFile, { force: true });
    if (sweep) {
      writeFactoryText(sweepFile, `# Final sweep\n\n${sweep}\n`);
      out(`Final sweep: ${sweep.split('\n')[0]} Report: ${join(FACTORY_DIR, 'final-sweep.md')}`);
      const top = state.buckets[built.at(-1).id]?.prText;
      if (top && existsSync(join(root, top))) writeFactoryText(join(root, top), withSweepSection(readFileSync(join(root, top), 'utf8'), sweep));
    }
    writeState(root, state);
  }
  // 5. In pr mode: push the branches and open (or update) one pull request per branch, bottom up.
  let pushed = [];
  if (pre.mode === 'pr') {
    const outcome = pushAndOpen({ root, state, pre, control, pushApproved, host, out });
    if (outcome.stop) return stop(outcome.stop.reason, outcome.stop.details, outcome.stop.next);
    pushed = outcome.pushed;
    // 6. Watch CI, bottom layer first; a red layer goes back to a fixer (the loop in runFactory starts the run again).
    const ci = await watchCi({ root, state, control, host, out, ciWaitMs, ciTimeoutMs });
    writeState(root, state);
    if (ci.stop) return stop(ci.stop.reason, ci.stop.details, ci.stop.next);
    if (ci.fix) {
      const [id, entry] = Object.entries(state.buckets).filter(([, bucket]) => bucket.branch === ci.fix.branch).at(-1);
      Object.assign(entry, { step: 'ci-fix', ciLog: ci.fix.text });
      writeState(root, state);
      out(`Bucket ${id}: CI is red on ${ci.fix.branch}; fix attempt ${state.ciAttempts[ci.fix.branch]} of ${control('factory.ciFixAttempts')}.`);
      return { status: 'ci-fix' };
    }
    // Said after CI, so the pull requests are watched either way; the run is not complete without its stack.
    if (outcome.unstacked) return stop(`The pull requests are open and chained by their base branches, but they are not a GitHub stack: ${outcome.unstacked.why}.`, '', `What to do next: run \`${outcome.unstacked.byHand}\` (or fix what it reports), then start the script again: it checks the stack on GitHub.`);
  }
  const table = writeUsage();
  if (table) out(`\n${table}`);
  const summary = finishSummary({ root, state });
  writeFactoryText(join(root, FACTORY_DIR, 'summary.md'), `${summary}\n`);
  out(`\n${summary}\n`);
  // Only in pr mode: the screenshots are on the pull requests by now. In local mode these files are the only copy of the result.
  if (pre.mode === 'pr') {
    const cleaned = cleanRunFiles(root);
    if (cleaned.removed) out(`Deleted ${cleaned.removed} file(s) the run had left on disk (reference images, saved design values, screenshots).`);
  }
  out(`Done: ${built.map((item) => `${item.id} ${item.name}`).join(', ') || 'nothing new'}. ${pushedSentence(pushed, state)}`);
  return { status: 'done', built, pushed };
}

/**
 * Pushes every finished branch and opens or updates its pull request on GitHub, bottom up: the first branch targets the
 * DEFAULT branch (main), each next one the branch below it. A stack whose first pull request targets the branch the run started
 * on folds into that branch when it is merged bottom up, and nothing reaches main (round 5). The commits of the start branch that
 * the default branch lacks (the kit and the run's settings) travel with the first pull request, and the run says how many. Before
 * any push: the protected-branch check for each branch, and with factory.pushConfirm `ask` the run stops with the list until it is
 * started again with --push-approved. Screenshots are published first when scripts/e2e-shots.mjs is there. Returns
 * `{ pushed }` or `{ stop: { reason, details, next } }`.
 */
export function pushAndOpen({ root, state, pre, control, pushApproved, host, out }) {
  const branches = [];
  for (const bucket of Object.values(state.buckets)) if (bucket.step === 'done' && !branches.includes(bucket.branch)) branches.push(bucket.branch);
  if (!branches.length) return { pushed: [] };
  // The first pull request targets the default branch: merging a stack from the bottom up must end in it.
  const target = pre.defaultBranch || 'main';
  const plan = branches.map((branch, index) => {
    const buckets = Object.entries(state.buckets).filter(([, bucket]) => bucket.branch === branch);
    const file = buckets.map(([, bucket]) => bucket.prText).find(Boolean);
    const text = file && existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8') : '';
    return { branch, base: index === 0 ? target : branches[index - 1], file, text, title: text.match(/^## (.+)$/m)?.[1]?.trim() || buckets.map(([, bucket]) => bucket.name).join(', '), shots: buckets.flatMap(([id, bucket]) => (bucket.shots?.length ? [{ id, branch }] : [])) };
  });
  if (state.security?.prText) {
    const file = state.security.prText;
    const text = existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8') : '';
    const { branch } = state.security;
    if (branch) {
      plan[0].base = branch;
      plan.unshift({ branch, base: target, file, text, title: text.match(/^## (.+)$/m)?.[1]?.trim() ?? 'Security upgrades', shots: [] });
    } else {
      plan[0].text = `${plan[0].text.trimEnd()}\n\n${text}`;
    }
  }
  const missingText = plan.find((item) => !item.text);
  if (missingText) return { stop: { reason: `The pull request text of ${missingText.branch} is missing, so it cannot be opened.`, details: '' } };
  for (const item of plan) {
    if (isProtectedBranch(item.branch, pre.defaultBranch)) return { stop: { reason: `Push refused: ${item.branch} is a protected branch.`, details: '' } };
  }
  // The commits of the branch the run started on that the default branch lacks (the kit and the run's settings) are part of the
  // first pull request, because its base is the default branch. Say so, so nobody is surprised by the diff.
  if (state.startCommit && state.startBranch && state.startBranch !== target) {
    const ahead = Number(git(root, ['rev-list', '--count', `origin/${target}..${state.startCommit}`]).stdout.trim());
    if (ahead > 0) out(`The first pull request targets ${target} and also carries the ${ahead} commit${ahead === 1 ? '' : 's'} of ${state.startBranch} that ${target} does not have (the run's start).`);
  }
  const shotsScript = existsSync(join(root, 'scripts', 'e2e-shots.mjs'));
  state.prs ??= {};
  // Restack: every upper branch must contain the branch below it (after a CI fix on a lower layer). By merge, never by force.
  for (const item of plan.slice(1)) {
    if (git(root, ['merge-base', '--is-ancestor', item.base, item.branch]).status === 0) continue;
    // With no branch checked out (a detached HEAD) the way back is the commit.
    const branch = git(root, ['branch', '--show-current']).stdout.trim();
    const back = branch ? [branch] : ['--detach', git(root, ['rev-parse', 'HEAD']).stdout.trim()];
    git(root, ['switch', '--quiet', item.branch]);
    const merged = git(root, ['merge', '--no-edit', '--quiet', item.base]);
    if (merged.status !== 0) {
      git(root, ['merge', '--abort']);
      git(root, ['switch', '--quiet', ...back]);
      return { stop: { reason: `Restacking ${item.branch} on ${item.base} gives a merge conflict.`, details: `${merged.stdout}${merged.stderr}`, next: `What to do next: merge ${item.base} into ${item.branch} yourself, then start the script again.` } };
    }
    out(`${item.branch}: merged ${item.base} into it (restack by merge, no force-push).`);
  }
  // Only branches that differ from the remote are pushed; each push needs the user's yes when factory.pushConfirm is ask.
  const remoteSha = (branch) => git(root, ['ls-remote', 'origin', `refs/heads/${branch}`]).stdout.split(/\s/)[0] || null;
  const toPush = plan.filter((item) => remoteSha(item.branch) !== git(root, ['rev-parse', item.branch]).stdout.trim());
  if (!toPush.length && plan.every((item) => state.prs[item.branch])) {
    const stacked = stackPass({ root, state, plan, host, out, start: target });
    return { pushed: [], unstacked: unstackedOf(control, stacked) };
  }
  if (toPush.length && control('factory.pushConfirm') === 'ask' && !pushApproved) {
    const list = toPush.map((item) => (state.prs[item.branch]
      ? `- ${item.branch}: new commits on pull request #${state.prs[item.branch].number} (last: "${git(root, ['log', '-1', '--format=%s', item.branch]).stdout.trim()}")`
      : `- ${item.branch} -> ${item.base}: "${item.title}"`)).concat(toPush.some((item) => item.shots.length && !state.prs[item.branch]) && shotsScript ? ['- factory-screenshots (the screenshots branch)'] : []).join('\n');
    return { stop: { reason: 'Waiting for your yes to push (factory.pushConfirm is ask).', details: `These branches would be pushed:\n${list}`, next: 'What to do next: if you agree, start `node scripts/factory-run.mjs --push-approved` (the skill does this after your yes). Nothing has been pushed.' } };
  }
  const pushed = [];
  for (const item of plan) {
    if (toPush.includes(item)) {
      const push = git(root, ['push', '-u', 'origin', item.branch]);
      if (push.status !== 0) return { stop: { reason: `git push of ${item.branch} failed (a pre-push hook refused, or the remote did).`, details: `${push.stdout}${push.stderr}` } };
      pushed.push(item.branch);
    }
    if (state.prs[item.branch]) {
      if (toPush.includes(item)) out(`${item.branch}: pushed the new commits to pull request ${state.prs[item.branch].url}`);
      continue;
    }
    let body = item.text;
    // The description is capped once the screenshots are in: GitHub refuses a body over 65,536 characters.
    const replaced = Object.values(state.buckets).filter((bucket) => bucket.branch === item.branch).reduce((sum, bucket) => sum + (bucket.superseded ?? 0), 0);
    // Screenshots: published to their own branch, linked in the text; without the script they stay local and the text says so.
    for (const shot of item.shots) {
      const dir = join(FACTORY_DIR, 'shots', String(shot.id).replace(/[^\w.-]+/g, '-'));
      if (!shotsScript) {
        body = body.replace('(local, not published).', `(local, not published: scripts/e2e-shots.mjs is missing; they are in ${dir.replaceAll('\\', '/')}/).`);
        continue;
      }
      const published = spawnSync('node', ['scripts/e2e-shots.mjs', 'publish', '--dir', dir, '--subdir', slug(item.branch)], { cwd: root, encoding: 'utf8' });
      if (published.status !== 0) return { stop: { reason: `Publishing the screenshots of ${item.branch} failed.`, details: `${published.stdout ?? ''}${published.stderr ?? ''}` } };
      body = body.replace('(local, not published).', `(published to the screenshots branch; not seen in a browser):\n\n${String(published.stdout).trim()}\n`);
    }
    if (replaced) body = `${body.replace('(local, not published).', '(none left here).').trimEnd()}\n\n_${replaced} screenshot(s) of this layer were replaced by newer ones in a later layer of the stack._\n`;
    const bodyFile = writeFactoryText(join(root, FACTORY_DIR, `pr-body-${slug(item.branch)}.md`), capPrBody(body));
    const listed = host(['pr', 'list', '--head', item.branch, '--state', 'open', '--json', 'number,url']);
    let existing = null;
    try {
      existing = JSON.parse(listed.stdout || '[]')[0] ?? null;
    } catch {
      existing = null;
    }
    if (existing) {
      const edited = host(['pr', 'edit', String(existing.number), '--base', item.base, '--body-file', bodyFile]);
      if (edited.status !== 0) return { stop: { reason: `Updating pull request #${existing.number} of ${item.branch} failed.`, details: `${edited.stdout ?? ''}${edited.stderr ?? ''}` } };
      state.prs[item.branch] = { number: existing.number, url: existing.url };
    } else {
      const created = host(['pr', 'create', '--base', item.base, '--head', item.branch, '--title', item.title, '--body-file', bodyFile]);
      const url = String(created.stdout ?? '').match(/https?:\/\/\S+\/pull\/(\d+)/);
      if (created.status !== 0 || !url) return { stop: { reason: `Opening the pull request of ${item.branch} failed.`, details: `${created.stdout ?? ''}${created.stderr ?? ''}` } };
      state.prs[item.branch] = { number: Number(url[1]), url: url[0] };
    }
    writeState(root, state);
    out(`${item.branch}: pushed; pull request ${state.prs[item.branch].url} (base ${item.base})`);
  }
  const stacked = stackPass({ root, state, plan, host, out, start: target });
  return { pushed, unstacked: unstackedOf(control, stacked) };
}

/**
 * The longest description a pull request is opened with. GitHub refuses one over 65,536 characters (294 screenshot links did
 * that in a local run); the rest of the room is for the Stack section added afterwards.
 */
export const PR_BODY_LIMIT = 60000;

/** The body cut to the limit: screenshot links go first, from the last one, and the body says how many were left out. */
export function capPrBody(body, limit = PR_BODY_LIMIT) {
  const text = String(body);
  if (text.length <= limit) return text;
  const lines = text.split('\n');
  const note = (count) => `_${count} more screenshot(s) are not listed here (a pull request description has a size limit); they are on the screenshots branch._`;
  let length = text.length + note(99999).length + 2;
  let removed = 0;
  let last = -1;
  for (let index = lines.length - 1; index >= 0 && length > limit; index -= 1) {
    if (!/^!\[[^\]]*\]\([^)]*\)\s*$/.test(lines[index])) continue;
    length -= lines[index].length + 1;
    lines.splice(index, 1);
    removed += 1;
    last = index;
  }
  if (removed) lines.splice(last, 0, note(removed));
  const cut = lines.join('\n');
  const tail = '\n\n_The description was cut here: it is longer than a pull request allows._\n';
  return cut.length <= limit ? cut : `${cut.slice(0, limit - tail.length)}${tail}`;
}

/** What the last line of a run says about the remote: a run that pushed nothing new may still have open pull requests. */
export function pushedSentence(pushed, state) {
  if (pushed.length) return `Pushed ${pushed.length} branch${pushed.length === 1 ? '' : 'es'} and opened or updated their pull requests; nothing was merged.`;
  const open = Object.keys(state.prs ?? {}).length;
  return open ? `Nothing new to push; ${open} pull request${open === 1 ? ' of this run is' : 's of this run are'} on the remote, and nothing was merged.` : 'Nothing was pushed.';
}

/** The failed stack of a run whose layout asks for one, or null. */
const unstackedOf = (control, stacked) => (control('factory.prLayout') === 'stack' && !stacked.linked ? stacked : null);

// The stack section of a pull request body lives in factory-guard.mjs (`stackSection`, `withStackSection`, `stackLink`), so that the
// driver and the manager write the same text. They are re-exported here for the callers and tests that import them from this file.
export { stackSection, withStackSection };

/**
 * After the pull requests exist: puts the stack section into each body and links the branches into a GitHub stack
 * (`gh stack link`, which takes the open pull requests of those branches and corrects their bases), then reads the stack back
 * from GitHub. The script does this, so it does not depend on what a worker's model knows about stacks. The sections are best
 * effort; the stack is not: returns `{ linked: false, why, byHand }` when GitHub does not show it.
 */
function stackPass({ root, state, plan, host, out, start }) {
  if (plan.length < 2 || !plan.every((item) => state.prs[item.branch])) return { linked: true };
  const layers = plan.map((item) => ({ number: state.prs[item.branch].number, title: item.title }));
  const merged = new Set();
  plan.forEach((item, index) => {
    const number = state.prs[item.branch].number;
    const viewed = host(['pr', 'view', String(number), '--json', 'body,state']);
    let current = '';
    try {
      const data = JSON.parse(viewed.stdout || '{}');
      current = data.body ?? '';
      if (data.state === 'MERGED') merged.add(item.branch);
    } catch {
      current = '';
    }
    if (viewed.status !== 0) return out(`${item.branch}: could not read pull request #${number}, so its stack section was not added.`);
    const next = withStackSection(current, stackSection(layers, index));
    if (next === String(current).replace(/\r\n/g, '\n')) return;
    const file = writeFactoryText(join(root, FACTORY_DIR, `pr-body-${slug(item.branch)}.md`), next);
    const edited = host(['pr', 'edit', String(number), '--body-file', file]);
    if (edited.status !== 0) out(`${item.branch}: could not add the stack section to pull request #${number}.`);
  });
  // gh links open pull requests: a layer that is merged already has left the stack, and naming its branch fails the whole link.
  const open = plan.filter((item) => !merged.has(item.branch));
  if (open.length < 2) return { linked: true };
  const branches = open.map((item) => item.branch);
  if (state.stack?.linked && state.stack.number && JSON.stringify(state.stack.branches) === JSON.stringify(branches)) return { linked: true };
  const result = linkAndVerify({ host, start, branches, numbers: open.map((item) => state.prs[item.branch].number) });
  const byHand = `gh stack link --base ${start} ${branches.join(' ')}`;
  if (result.linked) {
    state.stack = { linked: true, branches, number: result.stack };
    writeState(root, state);
    out(`Linked ${branches.length} pull requests into a GitHub stack (gh stack link). GitHub shows them as stack ${result.stack}.`);
    return { linked: true };
  }
  out(`The pull requests are stacked by their base branches but not linked as a GitHub stack: ${result.why}. To link them by hand: ${byHand}`);
  return { linked: false, why: result.why, byHand };
}

// Words in a CI log that mean a person outside the run has to approve something (a protected environment, a first-time
// contributor's workflow): no fixer can do that.
const OUTSIDE_APPROVAL = /waiting for (?:an? )?approval|requires? approval|approval (?:is )?required|awaiting approval|review deployments/i;

/** How many times, `ciWaitMs` apart, the first pull request without checks is looked at again before the repository has none. */
export const CI_APPEAR_LOOKS = 3;

/**
 * Watches the CI of every pull request, bottom up, with `gh pr checks --watch`, judged by the exit code. No checks: wait
 * `ciWaitMs` and look again, CI_APPEAR_LOOKS times; still none means there is no CI to watch. Red: count one attempt for that branch
 * (cap: factory.ciFixAttempts; 0 = report only), read the failed log (`gh run view <id> --log-failed`, cleaned) and return
 * `{ fix: { branch, text } }` for the lowest red layer. Returns `{}` when everything is green or has no CI, or `{ stop }`.
 */
export async function watchCi({ root, state, control, host, out, ciWaitMs = 60000, ciTimeoutMs = 3600000 }) {
  const securityBranch = state.security?.branch;
  const order = state.prs?.[securityBranch] ? [securityBranch] : [];
  for (const bucket of Object.values(state.buckets)) if (state.prs?.[bucket.branch] && !order.includes(bucket.branch)) order.push(bucket.branch);
  // No worker built the security upgrade, so none can fix it: the other pull requests are watched first, then the run says so.
  let securityStop = null;
  state.ci ??= {};
  state.ciAttempts ??= {};
  const noChecks = (result) => /no checks reported/i.test(`${result.stdout ?? ''}${result.stderr ?? ''}`);
  // The wait for checks that have not started yet is paid once: when a pull request still has none after it, the repository has no CI
  // and the pull requests after it are looked at once, without waiting (12 pull requests used to wait 12 minutes for nothing).
  let noCiSeen = false;
  for (const branch of order) {
    const { number, url } = state.prs[branch];
    let result = host(['pr', 'checks', String(number), '--watch', '--interval', '10'], ciTimeoutMs);
    // Checks can take minutes to appear after the first push (a new pull request into the default branch did in a local run).
    for (let look = 0; look < CI_APPEAR_LOOKS && noChecks(result) && !noCiSeen; look += 1) {
      await new Promise((resolve) => { setTimeout(resolve, ciWaitMs); });
      result = host(['pr', 'checks', String(number), '--watch', '--interval', '10'], ciTimeoutMs);
    }
    if (noChecks(result)) {
      noCiSeen = true;
      state.ci[branch] = 'none';
      out(`${branch}: no CI checks reported for ${url}, so there is no CI to watch.`);
      continue;
    }
    if (result.error?.code === 'ETIMEDOUT' || result.signal) return { stop: { reason: `The CI of ${url} did not finish within ${Math.round(ciTimeoutMs / 60000)} minutes.`, details: '', next: 'What to do next: look at the run on GitHub, then start the script again; it goes on watching.' } };
    if (result.status === 0) {
      state.ci[branch] = 'green';
      out(`${branch}: CI is green (${url}).`);
      continue;
    }
    state.ci[branch] = 'red';
    // The failed log: the run id comes from the link of a failing check.
    let log = '';
    try {
      const checks = JSON.parse(host(['pr', 'checks', String(number), '--json', 'name,state,link']).stdout || '[]');
      const failing = checks.filter((check) => /fail|error|cancel/i.test(check.state ?? ''));
      const runId = failing.map((check) => String(check.link ?? '').match(/\/actions\/runs\/(\d+)/)?.[1]).find(Boolean);
      log = `Failing checks: ${failing.map((check) => check.name).join(', ') || '(not named)'}\n\n`;
      if (runId) log += cleanCiLog(host(['run', 'view', runId, '--log-failed']).stdout ?? '', { lines: 60 });
    } catch {
      log += cleanCiLog(`${result.stdout ?? ''}${result.stderr ?? ''}`, { lines: 60 });
    }
    if (OUTSIDE_APPROVAL.test(log) || OUTSIDE_APPROVAL.test(`${result.stdout ?? ''}`)) return { stop: { reason: `The CI of ${url} waits for an approval from outside the run.`, details: log, next: 'What to do next: approve or start the run on GitHub yourself, then start the script again; it goes on watching.' } };
    if (branch === securityBranch) {
      out(`${branch}: CI is red (${url}). This is the security upgrade, so it is left for you.`);
      securityStop = { reason: `CI is red on the security upgrade ${url}, although the project's checks passed here.`, details: log, next: 'What to do next: read the log above and commit a fix on that branch, then start the script again. It pushes the fix and merges it into the branches above.' };
      continue;
    }
    const cap = Number(control('factory.ciFixAttempts'));
    const used = state.ciAttempts[branch] ?? 0;
    if (!(cap > 0) || used >= cap) {
      return { stop: { reason: cap > 0 ? `CI is still red on ${url} after ${used} fix attempt${used === 1 ? '' : 's'} (factory.ciFixAttempts is ${cap}).` : `CI is red on ${url}; factory.ciFixAttempts is 0, so the script only reports it.`, details: log, next: 'What to do next: read the log above and fix it yourself, or raise factory.ciFixAttempts, then start the script again.' } };
    }
    state.ciAttempts[branch] = used + 1;
    return { fix: { branch, text: `The CI of pull request ${url} (branch ${branch}) is red. Fix the cause on this branch so the checks pass; the log below is cleaned and shortened.\n\n${log}` } };
  }
  return securityStop ? { stop: securityStop } : {};
}

/**
 * The script's own verdict on a bucket after a worker call: `ok`, `blocked` (the worker asked a question), `fix` (send a
 * fixer the text) or `stop` (nothing a worker can fix).
 */
/**
 * The proof of a test-first bucket that does not rest on what the builder says: its new and changed tests, copied into a fresh
 * checkout of the commit the bucket started from (outside the project, so the working tree is never touched). The test command
 * failing there, while it passes there without them, means a test of the bucket fails without the bucket's change.
 * Returns { state, note, output }: 'red' (proven), 'green' (they pass on the old code too), 'unknown' (could not be shown).
 */
export async function redCheck({ root, base, files, command, timeoutSeconds, restore = restoreDependencies }) {
  const directory = join(tmpdir(), `factory-red-${process.pid}-${Date.now().toString(36)}`);
  const added = git(root, ['worktree', 'add', '--quiet', '--detach', directory, base]);
  if (added.status !== 0) return { state: 'unknown', note: `no copy of the old code could be made: ${added.stderr.trim().slice(0, 200)}`, output: '' };
  try {
    const installed = restore(directory);
    const run = () => runWorker({ root: directory, args: [command], shell: true, timeoutSeconds, maxOutputChars: 500000 });
    for (const file of files) {
      mkdirSync(dirname(join(directory, file)), { recursive: true });
      copyFileSync(join(root, file), join(directory, file));
    }
    const withTests = await run();
    if (withTests.timedOut) return { state: 'unknown', note: `the test command on the old code ran past ${timeoutSeconds} s`, output: withTests.output };
    if (withTests.exit === 0) return { state: 'green', note: 'the test command passes on the old code with the new tests in it', output: withTests.output };
    // A failure says something only when the same copy passes without the new tests.
    git(directory, ['reset', '--quiet', '--hard']);
    git(directory, ['clean', '--quiet', '-fd']);
    const without = await run();
    if (without.exit !== 0 || without.timedOut) return { state: 'unknown', note: `the old code does not pass its own tests in a fresh copy${installed.ok ? '' : ` (${installed.note})`}`, output: without.output };
    return { state: 'red', note: 'the new tests fail on the old code, which passes without them', output: withTests.output };
  } finally {
    // Removed by Node, which unlinks the links a package manager makes; `git worktree remove` can follow them on Windows.
    try {
      rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // A file still held open stays in the temporary folder.
    }
    git(root, ['worktree', 'prune']);
  }
}

const TDD_BUCKET = /^[ \t]*(?:[-*][ \t]*)?(?:\*\*)?TDD(?:\*\*)?:(?:\*\*)?[ \t]*yes\b/im;

async function assess({ newPackages = async () => null, newSecrets = async () => null, newCode = async () => null, clean = [], verifyCommands, root, handoff, agentsText, env = {}, baseline, planText, id, e2eOn, skip = [], only = [], designDirs = [], taken = {}, references = [], design = false, layoutFailsAtStart = [], limits = DEFAULT_LIMITS, ports = [], out = () => {} }) {
  if (!existsSync(handoff)) return { kind: 'stop', reason: `the worker finished without writing its handoff file (${handoff}).`, details: '' };
  const text = readFileSync(handoff, 'utf8');
  const blocked = text.match(/^Status:\s*blocked:?\s*(.*)$/im);
  if (blocked) return { kind: 'blocked', question: blocked[1].trim() || '(no question given)', details: text };
  const flaws = handoffProblems(text);
  if (flaws.length) return { kind: 'fix', summary: 'the handoff file', text: `The handoff file is not usable:\n${flaws.join('\n')}` };

  const failing = [];
  // What really ran, kept as evidence (.claude/factory/evidence/<id>.md) whatever the outcome, so a reviewer never has to say
  // "cannot verify" because a worker did not call the guard's verify command.
  const ran = [];
  const tailOf = (output) => output.trimEnd().split(/\r?\n/).slice(-12).join('\n').slice(-1500);
  let ranShots = 0;
  const finish = (verdict) => {
    // Without this a clean run would not show that the security checks ran at all.
    const looked = clean.map((name) => ({ name, command: SECURITY_COMMANDS[name], exit: 0, tail: 'nothing found', preExisting: false }));
    try {
      writeEvidence(root, id, { results: [...looked, ...ran], e2e: Boolean(verdict.e2eCommand) || ran.some((item) => item.name === 'e2e'), shots: ranShots, by: 'factory-run.mjs (the driver)' });
    } catch {
      // The evidence is a record: a failure to write it never changes the verdict.
    }
    return verdict;
  };
  // A check with a limit of its own, whose whole output is kept in a log a worker can read. A time-out ends its whole tree.
  const check = async (label, command, seconds = limits.checkTimeoutSeconds) => {
    const started = Date.now();
    // A check prints nothing until it ends, and an end-to-end suite takes many minutes.
    const sign = setInterval(() => out(`Bucket ${id}: ${label} is still running (${Math.round((Date.now() - started) / 60000)} min; limit ${Math.round(seconds / 60)} min).`), CRAWL_SIGN_MINUTES * 60000);
    let result;
    try {
      result = await runWorker({ root, args: [command], shell: true, timeoutSeconds: seconds, maxOutputChars: 5000000 });
    } finally {
      clearInterval(sign);
    }
    const exit = result.timedOut ? 1 : result.exit;
    const note = result.timedOut ? `stopped after ${seconds} s, past its limit` : '';
    // A script name like `check:tarballs` holds a colon, which a file name on Windows cannot.
    const log = join(FACTORY_DIR, 'logs', `${String(id).replace(/[^\w.-]+/g, '-')}-check-${label.replace(/[^\w.-]+/g, '-')}.log`);
    writeFactoryText(join(root, log), `$ ${command}\n${result.output}${note ? `\n(${note})\n` : ''}`);
    if (result.ended.length) out(`Bucket ${id}: ended what ${label} left running: ${result.ended.join(', ')}.`);
    if (result.timedOut) for (const line of freePorts(ports, started)) out(line);
    return { exit, output: result.output, note, log };
  };
  // New packages are looked at before anything runs them.
  const packageProblem = await newPackages();
  if (packageProblem) {
    ran.push({ name: 'new packages', command: SECURITY_COMMANDS['new packages'], exit: 1, tail: packageProblem.text ?? packageProblem.details, preExisting: false });
    return finish(packageProblem);
  }
  const secretProblem = await newSecrets();
  if (secretProblem) {
    ran.push({ name: 'new secrets', command: SECURITY_COMMANDS['new secrets'], exit: 1, tail: secretProblem.text, preExisting: false });
    return finish(secretProblem);
  }
  const codeProblem = await newCode();
  if (codeProblem) {
    ran.push({ name: 'new code', command: SECURITY_COMMANDS['new code'], exit: 1, tail: codeProblem.text, preExisting: false });
    return finish(codeProblem);
  }
  if (clean.length) out(`Bucket ${id}: security checks found nothing: ${clean.join(', ')}.`);
  // What the tests need running is started again before every round of checks: a fixer, a crash or a closed Docker Desktop can
  // have left it down, and "not running" is no reason for a fix round (auth-package, bucket 16). Starting is safe to repeat.
  const serviceProblem = startServices({ root, agentsText, env, out });
  if (serviceProblem) return { kind: 'stop', reason: 'what the tests need running could not be started.', details: serviceProblem };
  // Every check the project has, whatever the plan says; one that was there at the start and is gone now still runs.
  const checks = projectChecks(root, agentsText);
  for (const [name, saved] of Object.entries(baseline?.commands ?? {})) {
    if (!checks.some((item) => item.name === name)) checks.push({ name, command: saved.command });
  }
  for (const { name, command } of checks) {
    let { exit, output, note, log } = await check(name, command);
    const before = expectedToFail(agentsText, { name, command }) || failedAtBaseline(baseline?.commands?.[name]) ? 1 : 0;
    // A test that fails once is run again, as `factory-guard.mjs verify` does: passing then makes it flaky, not broken.
    let flaky;
    if (exit !== 0 && before === 0 && /test/i.test(name)) {
      const first = { exit, tail: tailOf(output) };
      ({ exit, output, note, log } = await check(name, command));
      if (exit === 0) {
        flaky = first;
        out(`Bucket ${id}: ${name} is flaky: it failed (exit ${first.exit}) and passed on a second run.`);
      }
    }
    const missing = missingProgram(command, exit, output);
    ran.push({ name, command, exit, tail: tailOf(output), preExisting: exit !== 0 && before !== 0 && !missing, flaky, ...(missing ? { missing } : {}) });
    // A program the shell cannot find is no work for a fixer: the run stops before a round is spent.
    if (missing) return finish({ kind: 'halt', reason: `the program \`${missing}\` was not found, so \`${command}\` never ran. Put it on PATH and start the run again.`, details: tailOf(output) });
    if (exit !== 0 && before === 0) failing.push({ command, exit, output, note, log });
  }
  // The commands of the bucket's "Verify by" line (the rest of that line is the reviewer's checklist). A command the script
  // already ran as a check, or runs below as the e2e test, is not run twice.
  const e2eRuns = e2eOn && bucketE2e(planText, id);
  // `pnpm build` in the plan is the same command as the check's `pnpm run build`.
  const sameForm = (command) => command.trim().replace(/^(npm|pnpm|yarn|bun) run /, '$1 ');
  const already = new Set([...checks.map((item) => item.command), e2eRuns ? e2eCommand(agentsText) : null].filter(Boolean).map(sameForm));
  const planCommands = verifyCommands ?? verifyBy(planExcerpt(planText, id)).commands;
  for (const command of planCommands) {
    if (failing.length) break;
    if (already.has(sameForm(command))) continue;
    const { exit, output, note, log } = await check(`verify-${ran.length}`, command);
    ran.push({ name: `verify by: ${command}`, command, exit, tail: tailOf(output), preExisting: false });
    if (exit !== 0) failing.push({ command: `${command} (from "Verify by")`, exit, output, note, log });
  }
  for (const command of layoutCommands(planText)) {
    if (failing.length) break;
    if (already.has(sameForm(command)) || planCommands.includes(command)) continue;
    const { exit, output, note, log } = await check(`layout-${ran.length}`, command);
    const preExisting = exit !== 0 && layoutFailsAtStart.includes(command);
    ran.push({ name: `layout check: ${command}`, command, exit, tail: tailOf(output), preExisting });
    if (exit !== 0 && !preExisting) failing.push({ command: `${command} (from "Layout check")`, exit, output, note, log });
  }
  if (failing.length) {
    const body = failing.map((item) => `$ ${item.command}  (exit ${item.exit}${item.note ? `; ${item.note}` : ''})\n${cleanCiLog(item.output, { lines: 40 })}\nFull output: ${item.log}`).join('\n\n');
    return finish({ kind: 'fix', summary: failing.map((item) => item.command).join(', '), text: body });
  }

  // The end-to-end test, after the unit checks pass, with fresh screenshots kept per bucket.
  let shots = [];
  let shotNotes = null;
  let ranE2e = null;
  if (e2eRuns) {
    const command = e2eCommand(agentsText);
    if (!command) return finish({ kind: 'halt', reason: 'the bucket says E2E: yes and tests.e2e is on, but AGENTS.md names no e2e command (a command line ending in `# e2e`).', details: '' });
    const outDir = join(root, E2E_OUT);
    if (existsSync(outDir)) for (const file of readdirSync(outDir)) if (/\.png$/i.test(file)) rmSync(join(outDir, file), { force: true });
    const { exit, output, note, log } = await check('e2e', capWorkers(command, root, limits.e2eWorkers ?? workersForMemory(freemem())), limits.e2eTimeoutSeconds);
    ran.push({ name: 'e2e', command, exit, tail: tailOf(output), preExisting: false });
    if (exit !== 0) {
      const missing = missingPlatform(output);
      if (missing) return finish({ kind: 'halt', reason: `the end-to-end test cannot run on this machine: ${missing} is missing.`, details: cleanCiLog(output, { lines: 40 }) });
      return finish({ kind: 'fix', summary: `${command} (end-to-end)`, text: `$ ${command}  (exit ${exit}, the end-to-end test${note ? `; ${note}` : ''})\n${cleanCiLog(output, { lines: 60 })}\nFull output: ${log}` });
    }
    const shotsDir = join(root, FACTORY_DIR, 'shots', String(id).replace(/[^\w.-]+/g, '-'));
    rmSync(shotsDir, { recursive: true, force: true });
    // The whole end-to-end suite runs (a regression check), so e2e-out holds the screenshots of every spec of the project. Only the
    // bucket's own are kept and published: the ones its plan names (`Design: ... (screenshots: a-*, b-*)` or `- Screenshots: a-*`).
    // A bucket that names none keeps them all, as before.
    const everyPng = existsSync(outDir) ? readdirSync(outDir).filter((file) => /\.png$/i.test(file)) : [];
    const pngs = only.length ? everyPng.filter(onlyFilter(only)) : everyPng;
    const copied = copiedScreenshots(outDir, pngs);
    if (copied.length) return finish({ kind: 'fix', summary: 'a screenshot was copied under the name of another viewport', text: copied.join('\n') });
    // Each picture once: not again when an earlier bucket already took it, not twice under two names (see dedupeShots).
    let picked = dedupeShots({ dir: outDir, files: pngs, taken, references });
    // A design bucket is compared with something even when none of its screens changed.
    if (design && !picked.keep.length && pngs.length) picked = dedupeShots({ dir: outDir, files: pngs, references });
    // The suite runs every spec, so a screen of an EARLIER bucket comes out again, a little different (data, timing). With the name
    // of a committed picture and outside this bucket's own screens it is left as it is: taking it would delete the earlier bucket's
    // picture after the commit (run 13: bucket 5 would have replaced pictures of buckets 1 and 4).
    const ownScreens = new Set(scopeDesignShots({ shots: pngs, only, dirs: designDirs, refs: references }));
    const foreign = leftForEarlier({ keep: picked.keep, taken, hashOf: (file) => shotHash(join(outDir, file)), own: ownScreens });
    if (foreign.length) {
      picked = { ...picked, keep: picked.keep.filter((file) => !foreign.includes(file)) };
      out(`${foreign.length} picture${foreign.length === 1 ? '' : 's'} of earlier buckets came out different again and ${foreign.length === 1 ? 'is' : 'are'} left as ${foreign.length === 1 ? 'it was' : 'they were'}: ${foreign.slice(0, 8).join(', ')}${foreign.length > 8 ? ', ...' : ''}.`);
    }
    const needed = design ? neededForReferences({ keep: picked.keep, all: pngs, refs: references, own: ownScreens }) : [];
    if (needed.length) {
      picked = { ...picked, keep: [...picked.keep, ...needed] };
      out(`Taken after all, because a design reference has no other picture to be compared with: ${needed.slice(0, 8).join(', ')}${needed.length > 8 ? ', ...' : ''}.`);
    }
    if (picked.keep.length) mkdirSync(shotsDir, { recursive: true });
    for (const file of picked.keep) copyFileSync(join(outDir, file), join(shotsDir, file));
    // The same name as a picture an earlier bucket took, with other content: this picture replaces that one (the earlier bucket's
    // copy is deleted after the commit), and its review loses the picture it compared. Said now, while it can still be renamed.
    for (const file of picked.keep) {
      const earlier = taken[file];
      if (earlier?.hash && earlier.hash !== shotHash(join(outDir, file))) out(`Warning: ${file} has the name of a picture an earlier bucket took (${earlier.where ?? 'another branch'}) but shows something else; it replaces that one. Give the screens of this bucket their own names.`);
    }
    ranE2e = command;
    ranShots = pngs.length; // what the test took; `shots` is what is kept
    shots = picked.keep.map((file) => join(FACTORY_DIR, 'shots', String(id).replace(/[^\w.-]+/g, '-'), file));
    // Only the pictures of this bucket's screens: the suite saves every screen of the app, and an earlier bucket's screens that
    // do not change with the theme are not this bucket's to fix (run 13).
    const themes = sameInBothThemes(outDir, scopeDesignShots({ shots: pngs, only, dirs: designDirs, refs: references }));
    for (const line of themes) out(`Warning: ${line} Check that the test switches the theme.`);
    if (picked.unchanged.length || picked.repeated.length || themes.length) shotNotes = { unchanged: picked.unchanged.length, repeated: picked.repeated.length, themes };
  }

  // The part of the handoff from "Changed:" up to the next section label.
  const from = text.search(/^Changed:/m);
  const rest = from === -1 ? '' : text.slice(from);
  const next = rest.slice(1).search(/^(Ran|Done when|Notes|Status):/m);
  const listed = (next === -1 ? rest : rest.slice(0, next + 1)).replaceAll('\\', '/');
  const unlisted = bucketFiles(root, skip).filter((file) => !listed.includes(file.replaceAll('\\', '/')));
  // A handoff that leaves out a changed file is a paperwork problem, not a failed build: a fixer corrects the handoff (or undoes a
  // change that should not be there), so the bucket is not built again.
  if (unlisted.length) {
    return finish({
      kind: 'fix',
      summary: `the handoff does not list ${unlisted.length} changed file${unlisted.length === 1 ? '' : 's'}`,
      text: `The handoff file does not list these changed files:\n${unlisted.map((file) => `- ${file}`).join('\n')}\n\nList each one in a Changed line by its full path from the project folder; a short form such as "en.json, pl.json" does not count. If one of them is a change that should not be there, undo it instead. Then write the handoff file again (the whole report).`,
    });
  }
  return finish({ kind: 'ok', shots, shotNotes, e2eCommand: ranE2e });
}

// ---- Screenshots already taken ---------------------------------------------------------------------------------

/** What was photographed before: file name -> { hash, where: the branch that took it }. Kept between runs. */
const SHOTS_SEEN = join(FACTORY_DIR, 'shots-seen.json');

function readSeen(root) {
  try {
    return JSON.parse(readFileSync(join(root, SHOTS_SEEN), 'utf8')) ?? {};
  } catch {
    return {};
  }
}

/** The pictures other branches took: a bucket built again (a CI fix) does not count its own. */
const takenShots = (root, branch) => Object.fromEntries(Object.entries(readSeen(root)).filter(([, item]) => item.where !== branch));

/**
 * Records the screenshots of a committed bucket. A screen that now looks different replaces the older picture of the same
 * name: the older file of this run is deleted, and its bucket remembers how many it lost for its pull request text.
 */
export function recordShots(root, state, entry) {
  const seen = readSeen(root);
  const nameOf = (file) => String(file).split(/[\\/]/).pop();
  for (const file of entry.shots ?? []) {
    if (!existsSync(join(root, file))) continue;
    const name = nameOf(file);
    const hash = shotHash(join(root, file));
    const before = seen[name];
    if (before && before.where !== entry.branch && before.hash !== hash) {
      for (const bucket of Object.values(state.buckets ?? {})) {
        if (bucket.branch !== before.where) continue;
        const old = (bucket.shots ?? []).find((item) => nameOf(item) === name);
        if (!old) continue;
        rmSync(join(root, old), { force: true });
        bucket.shots = bucket.shots.filter((item) => item !== old);
        bucket.superseded = (bucket.superseded ?? 0) + 1;
      }
    }
    seen[name] = { hash, where: entry.branch };
  }
  if (Object.keys(seen).length) {
    mkdirSync(join(root, FACTORY_DIR), { recursive: true });
    writeFileSync(join(root, SHOTS_SEEN), `${JSON.stringify(seen, null, 1)}\n`);
  }
}

// ---- Command line ----------------------------------------------------------------------------------------------

/**
 * `--root <dir>` (default: the current folder), `--budget <dollars>` (the cap of this start, in place of "budgetUsd") and
 * `--local`: run in local mode this once, whatever factory.mode says
 * (the same as FACTORY_MODE=local, without setting a variable, which some permission setups refuse). `--sources-only` reads and
 * saves the design sources (the Sources line, .claude/sources.json) and builds nothing. `--require-local-workers` refuses to
 * start while a worker is paid (unless "allowPaidWorkers" names it). `--detach` and `--wait` are read by main().
 */
export function parseArgs(argv, env = process.env) {
  const at = argv.indexOf('--root');
  // The folder as the file system spells it: on Windows `c:/Users/x` and `C:/Users/x` are one folder, but a tool that loads a module
  // under both spellings (vitest does) runs it twice and every test file fails to collect.
  const root = canonicalRoot(at !== -1 && argv[at + 1] ? argv[at + 1] : process.cwd());
  const budget = argv.indexOf('--budget');
  return {
    root,
    env: argv.includes('--local') || argv.includes('--all-local')
      ? { ...env, ...(argv.includes('--local') ? { FACTORY_MODE: 'local' } : {}), ...(argv.includes('--all-local') ? { FACTORY_ALL_LOCAL: '1' } : {}) }
      : env,
    pushApproved: argv.includes('--push-approved'),
    sourcesOnly: argv.includes('--sources-only'),
    ...(argv.includes('--answer') ? { answers: argv.filter((_, index) => argv[index - 1] === '--answer') } : {}),
    ...(argv.includes('--require-local-workers') || argv.includes('--all-local') ? { requireLocalWorkers: true } : {}),
    ...(budget === -1 ? {} : { budgetUsd: Number(argv[budget + 1]) }),
  };
}

// A run started as an assistant's background task is ended when the assistant ends that task, at times on its own after a
// while. --detach starts a keeper process that is nobody's task: it starts the run, waits for it and records its exit code.
// --wait only watches those files, so it can be ended and started again with no effect on the run.
const DETACHED_FILE = join(FACTORY_DIR, 'driver.json');
const DETACHED_EXIT = join(FACTORY_DIR, 'driver-exit.json');
const DETACHED_OUTPUT = join(FACTORY_DIR, 'driver-output.txt');
const WAIT_STEP_MS = 1000;

const readJsonFile = (path) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
};

/** The process id of a detached run that has not ended, or of any run that holds the lock; null when none works. */
function liveRun(root) {
  const detached = readJsonFile(join(root, DETACHED_FILE));
  if (detached && !existsSync(join(root, DETACHED_EXIT)) && processAlive(detached.pid)) return detached.pid;
  const lock = readJsonFile(join(root, RUN_LOCK));
  return lock && processAlive(lock.pid) ? lock.pid : null;
}

function startDetached(root, args) {
  const running = liveRun(root);
  if (running) {
    console.log(`problem: another factory run is already working (process ${running}). Do not start another: wait for it with --wait.`);
    return 1;
  }
  mkdirSync(join(root, FACTORY_DIR), { recursive: true });
  rmSync(join(root, DETACHED_EXIT), { force: true });
  writeFileSync(join(root, DETACHED_OUTPUT), '');
  const keeper = spawn(process.execPath, [fileURLToPath(import.meta.url), '--keeper', ...args], { detached: true, stdio: 'ignore', windowsHide: true });
  keeper.unref();
  writeFileSync(join(root, DETACHED_FILE), JSON.stringify({ pid: keeper.pid, startedAt: new Date().toISOString() }));
  console.log(`Started the run on its own (process ${keeper.pid}). Its output: ${DETACHED_OUTPUT}. Wait for it with --wait.`);
  return 0;
}

// The keeper has no console. The run is its ordinary child with a hidden one, which everything the run starts shares: started
// detached itself, each of those would open a window of its own on Windows.
function keep(root, args) {
  const output = openSync(join(root, DETACHED_OUTPUT), 'a');
  const run = spawn(process.execPath, [fileURLToPath(import.meta.url), ...args], { stdio: ['ignore', output, output], windowsHide: true });
  return new Promise((done) => {
    const end = (code) => {
      closeSync(output);
      writeFileSync(join(root, DETACHED_EXIT), JSON.stringify({ code }));
      done(code);
    };
    run.on('error', () => end(1));
    run.on('exit', (code) => end(code ?? 1));
  });
}

async function waitForDetached(root) {
  const detached = readJsonFile(join(root, DETACHED_FILE));
  if (!detached) {
    console.log('problem: no run was started with --detach here.');
    return 1;
  }
  const ended = () => readJsonFile(join(root, DETACHED_EXIT));
  while (!ended() && processAlive(detached.pid)) await new Promise((next) => setTimeout(next, WAIT_STEP_MS));
  // The keeper writes the result just before it ends: a last read after it is gone.
  const result = ended();
  if (existsSync(join(root, DETACHED_OUTPUT))) process.stdout.write(readFileSync(join(root, DETACHED_OUTPUT), 'utf8'));
  if (result) return result.code;
  console.log('problem: the run ended without a result (it was ended from outside, or the computer stopped). See run-log.txt; start it again to continue.');
  return 1;
}

const USAGE = `node scripts/factory-run.mjs [options]   (without options it starts a run)
  --sources-only           save the design sources, then stop
  --local                  keep everything local: no push, no pull request
  --all-local              --local, and every worker must be a local model
  --require-local-workers  refuse a worker that is not local
  --push-approved          the owner approved pushing
  --answer "<text>"        the owner's answer to a question of the run (may repeat)
  --budget <dollars>       the most the run may cost
  --root <folder>          the project, when not the current folder
  --detach                 start the run as a process of its own
  --wait                   wait for that run and print its output
  --help                   this text`;
const SWITCHES = new Set(['--sources-only', '--local', '--all-local', '--require-local-workers', '--push-approved', '--detach', '--wait', '--keeper']);
const WITH_VALUE = new Set(['--answer', '--budget', '--root']);

/** The arguments the driver does not know. It starts paid workers, so it starts nothing for a command it cannot read. */
export function unknownArguments(argv) {
  return argv.filter((arg, index) => !SWITCHES.has(arg) && !WITH_VALUE.has(arg) && !WITH_VALUE.has(argv[index - 1]));
}

async function main(argv) {
  const unknown = unknownArguments(argv);
  if (unknown.length) {
    const help = unknown.every((arg) => arg === '--help' || arg === '-h');
    console.log(help ? USAGE : `problem: unknown argument ${unknown.join(' ')}; nothing was started.\n\n${USAGE}`);
    return help ? 0 : 1;
  }
  const options = parseArgs(argv);
  const rest = argv.filter((arg) => !['--detach', '--keeper', '--wait'].includes(arg));
  if (argv.includes('--wait')) return waitForDetached(options.root);
  if (argv.includes('--detach')) return startDetached(options.root, rest);
  if (argv.includes('--keeper')) return keep(options.root, rest);
  watchForDeath(options.root);
  const result = await runFactory(options);
  return result.status === 'done' ? 0 : 1;
}

/** True when started directly, also through a symlink or a short Windows path (see the other shipped scripts). */
function startedDirectly() {
  try {
    return realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (process.argv[1] && startedDirectly()) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

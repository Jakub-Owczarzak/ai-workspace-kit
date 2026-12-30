#!/usr/bin/env node
// Factory guard. The checks and counters behind the `factory` skill, kept in a script so they behave the same
// in every session and can be tested without an assistant.
//
//   node scripts/factory-guard.mjs preflight [--json]     Is a factory run allowed here, and what is left to build?
//   node scripts/factory-guard.mjs commit-kit-update      Commit an install or update of the kit as its own commit, when
//                                                         every changed file is unedited kit content
//   node scripts/factory-guard.mjs log --reason <one line>  Add a line to .claude/factory/run-log.txt (a question for the
//                                                         owner, a review round), so the log shows where a run stands
//   node scripts/factory-guard.mjs baseline               Run the project's lint, type check, test and build commands once
//                                                         at the start and record which already fail (.claude/factory/baseline.json)
//   node scripts/factory-guard.mjs fast-check             May the change in the working tree be made without a builder
//                                                         (factory.fastFix docs, documentation files only, 10 lines at most)? 0/1
//   node scripts/factory-guard.mjs plan-excerpt [--bucket <id>]   The Intent Anchor and the pending buckets' plans (or one
//                                                         bucket's), so a run does not read the whole PLAN.md
//   node scripts/factory-guard.mjs handoff-check --bucket <id>   Is .claude/factory/handoff/<id>.md complete and done? 0/1
//   node scripts/factory-guard.mjs handoff-clear --bucket <id>   Before a bucket's first builder: remove the handoff an earlier plan left under this number
//   node scripts/factory-guard.mjs handoff-write --bucket <id>   Store the handoff text read from standard input as
//                                                         .claude/factory/handoff/<id>.md (use this, not a file-writing tool:
//                                                         Claude Code refuses that tool under .claude/ in an unattended run)
//   node scripts/factory-guard.mjs pr-write --branch <id>        The same for the pull request text: .claude/factory/pr-<id>.md
//   node scripts/factory-guard.mjs attempt --key <layer>  Count one CI fix attempt; exit 0 = fix it, 1 = stop
//   node scripts/factory-guard.mjs push-check --branch <b> [--default-branch <d>]   Exit 1 for a protected branch
//   node scripts/factory-guard.mjs commit --message-file <file|-> --entry "<one line>" [--bump patch|minor|major]
//                                                         Commit what is staged through the hooks, with the changelog bump
//                                                         and entry set for this one commit only (- reads the message on
//                                                         standard input). For a manager that cannot export variables
//                                                         and must not repeat one entry: the hook turns a repeat down
//   node scripts/factory-guard.mjs verify --bucket <id> [--e2e]   Run the project's checks (and the e2e command with --e2e) and
//                                                         the handoff check, ONE simple command for a manager that must not
//                                                         write compound shell: prints each exit code, keeps the evidence in
//                                                         .claude/factory/evidence/<id>.md and, after a passing e2e run, copies
//                                                         the screenshots to .claude/factory/shots/<id>/. 0 all pass, 1 not
//   node scripts/factory-guard.mjs decisions [--bucket <id>]   The Decision: lines of a handoff (or of all) as lines for Known gaps
//                                                         of a pull request: the questions the run settled in the owner's place
//   node scripts/factory-guard.mjs status [--json]        Where a run stands, from what is on disk: buckets (handoff, verified),
//                                                         the cost so far against `budgetUsd`, manager sessions, last activity
//   node scripts/factory-guard.mjs design-files [--json]  The design inputs of a run that git tracks (saved sources, the plan's
//                                                         Design: folders), with sizes: build inputs, not part of the product
//   node scripts/factory-guard.mjs pr-check --bucket <id> --body-file <file|-> [--stack] [--shots <dir>] [--handoff <file>]
//                                [--evidence <file>] [--no-evidence]   Check a bucket's pull request text before it is opened:
//                                Verification and Known gaps (and Stack) sections, every Decision: line of the handoff, as many
//                                images as the bucket has screenshots, passing verify evidence. 0 ok, 1 problems
//   node scripts/factory-guard.mjs stack-link --start <branch> --branches <a,b,c>   The last step of a run with several pull requests
//                                (bottom to top): puts the stack section (layers and PR numbers) into each body and links the
//                                branches into a GitHub stack with `gh stack link`. 0 linked, 1 not linked (prints the command to run
//                                by hand), 2 usage. The driver and the manager both end a run with it
//   node scripts/factory-guard.mjs reset-run --prefix <run> [--archive-dir <dir>] [--apply]   Start a run over safely: move
//                                .claude/factory next to the project as evidence, set done marks of the bucket map back to
//                                pending, delete the LOCAL branches factory/<run>-*. Dry run unless --apply; no remote touched
//   node scripts/factory-guard.mjs borrow-local-files   Copy a git-ignored local file (AGENTS.md) that a fresh worktree does
//                                                         not have from another worktree of the same repository
//   node scripts/factory-guard.mjs report --reason <text> [--details-file <file>]   Write .claude/factory/report.md
//   node scripts/factory-guard.mjs reset                  Forget the attempt counts
//   node scripts/factory-guard.mjs clean-log [--lines 40] Read a CI log on stdin; print it without color codes, markers
//                                                         and timestamps, last lines only (GitHub and GitLab logs)
//
// Add `--root <dir>` to look at another project. The script reads the profile through workflow-config.mjs
// (`factory.mode`, `factory.prLayout`, `factory.ciFixAttempts`, `factory.host`, `factory.pushConfirm`, `tests.e2e`).
//
// Limits, on purpose: preflight checks that the plan is filled in, not that the user approved it; starting the
// factory by hand is the approval. Nothing here merges, deploys or creates a repository, and nothing throws: a
// command that cannot run is reported as a problem.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { freemem } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadWorkflowConfig } from './workflow-config.mjs';
import { copiedScreenshots, listImages, parseDesignLine } from './design-guard.mjs';

const FACTORY_DIR = join('.claude', 'factory');

/**
 * The folder as the file system spells it. On Windows `c:/Users/x` and `C:/Users/x` are one folder, but a tool that loads a module
 * under both spellings runs it twice: vitest then fails every test file ("failed to find the current suite") although nothing is
 * wrong with the project. Every script that takes a project folder turns it into this spelling first. A folder that does not exist
 * is returned resolved, as it was given.
 */
export function canonicalRoot(path) {
  const resolved = resolve(path ?? '.');
  try {
    return realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

// ---- The plan -------------------------------------------------------------------------------------------------

/**
 * The rows of the "Bucket map" table in PLAN.md: `{ id, name, output, status, pending }`. A row whose name is a
 * `<placeholder>` (the template's example row) is skipped. A bucket is pending until its status starts with "done".
 */
export function parseBucketMap(planText) {
  const lines = String(planText ?? '').split(/\r?\n/);
  const start = lines.findIndex((line) => /^##\s+Bucket map\s*$/i.test(line.trim()));
  if (start === -1) return [];
  const buckets = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (/^#{1,6}\s/.test(line)) break;
    if (!line.startsWith('|')) continue;
    const cells = line.replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim());
    if (cells.length < 4) continue;
    const [id, name] = cells;
    if (id === '#' || /^:?-+:?$/.test(id) || name.startsWith('<')) continue;
    const status = cells[cells.length - 1];
    buckets.push({ id, name, output: cells.slice(2, -1).join(' | '), status, pending: !/^done\b/i.test(status) });
  }
  return buckets;
}

/** What is wrong with a plan for a factory run, as readable sentences. An empty list means the plan is usable. */
export function planProblems(planText) {
  const text = String(planText ?? '');
  const problems = [];
  const anchor = text.match(/^##\s+Intent Anchor\s*$([\s\S]*?)(?=^##\s|(?![\s\S]))/im);
  if (!anchor) {
    problems.push('PLAN.md has no Intent Anchor section. Agree one first with the goal-first-planner skill.');
  } else {
    const goal = anchor[1].match(/^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?Goal:(?:\*\*)?[ \t]*(.*)$/im);
    const goalText = goal ? goal[1].trim() : '';
    if (!goalText || /^<.*>$/.test(goalText)) problems.push('The Intent Anchor has no goal: it is empty or still a placeholder.');
  }
  const buckets = parseBucketMap(text);
  if (buckets.length === 0) problems.push('PLAN.md has no buckets in its bucket map.');
  else if (!buckets.some((bucket) => bucket.pending)) problems.push('Every bucket is done: there is nothing left to build.');
  return problems;
}

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * One sentence for each pending bucket that has no written plan with a "Done when" line. A bucket's plan is a block
 * that starts with `**Bucket <id>: ...**` or a `##`-to-`####` heading `Bucket <id>: ...` and runs to the next such
 * block or `##` heading. The factory never invents acceptance criteria, so a bucket without one is not built.
 */
export function journeyNotes(planText, buckets = []) {
  const lines = String(planText ?? '').split(/\r?\n/);
  const notes = [];
  const wanted = buckets.filter((bucket) => bucket.e2e);
  if (wanted.length && !/^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?Entry point\b/im.test(String(planText ?? ''))) {
    notes.push('The plan has no "Entry point" in its Intent Anchor (the route a user opens first). E2E tests then have no agreed start, and a screen that nothing links to can pass its own test. Add one.');
  }
  for (const bucket of wanted) {
    const block = findBucketBlock(lines, bucket.id);
    const text = block ? lines.slice(block.start, block.end).join('\n') : '';
    if (!/^\s*-\s*Journeys?:\s*\S/im.test(text)) {
      notes.push(`Bucket ${bucket.id} (${bucket.name}) is marked E2E: yes but has no "Journeys:" line, so nothing says which clicks a user takes from the entry point to reach it.`);
    }
  }
  return notes;
}

/** A note when the Intent Anchor names no conventions: the workers then have only what the project files say. */
export function conventionsNotes(planText) {
  const anchor = String(planText ?? '').match(/^##\s+Intent Anchor\s*$([\s\S]*?)(?=^##\s|(?![\s\S]))/im);
  const line = anchor?.[1].match(/^[ \t]*(?:[-*][ \t]*)?(?:\*\*)?Conventions\b[:* \t]*(.*)$/im);
  if (!anchor || (line && !/^<.*>$/.test(line[1].trim()))) return [];
  return ['The Intent Anchor has no "Conventions" line (where new files go, how a component or module is laid out). Add one, and "Layout check:" with a command when a script or lint rule can check it.'];
}

/**
 * A rough size of each bucket, its numbered steps plus the design nodes it names, against the largest finished bucket of
 * the plan. A note only: the number says nothing certain, but a bucket far beyond what has worked tends to time out.
 */
export function sizeNotes(planText, buckets = parseBucketMap(planText), { maxSize = null } = {}) {
  const lines = String(planText ?? '').split(/\r?\n/);
  const size = (bucket) => {
    const block = findBucketBlock(lines, bucket.id);
    if (!block) return 0;
    const text = lines.slice(block.start + 1, block.end).join('\n');
    return (text.match(/(?:^|\s)\d{1,2}[.)](?=\s)/gm) ?? []).length + new Set(text.match(/\b\d+:\d+\b/g) ?? []).size;
  };
  // The builder's room: a bucket above it is warned about even when nothing is finished yet (run 13: a local builder compacted
  // its 128K context four times on one bucket, and the plan had a bucket of 17 steps).
  const tooBig = maxSize
    ? buckets.filter((bucket) => bucket.pending && size(bucket) > maxSize && size(bucket) <= maxSize * HARD_SIZE_FACTOR)
      .map((bucket) => `Bucket ${bucket.id} (${bucket.name}) has ${size(bucket)} steps and design nodes; the builder's context fits about ${maxSize} (limits.maxBucketSteps in .claude/orchestrator.json changes that). It is over by ${size(bucket) - maxSize}: the builder may compact its context a few times. Splitting it helps; this is only a warning (the run stops above ${maxSize * HARD_SIZE_FACTOR}).`)
    : [];
  const largest = Math.max(0, ...buckets.filter((bucket) => !bucket.pending).map(size));
  if (!largest) return tooBig;
  const alone = new Set(tooBig.map((note) => note.split(' ')[1]));
  return [...tooBig, ...buckets.filter((bucket) => bucket.pending && !alone.has(String(bucket.id)) && size(bucket) > largest * 1.5 && size(bucket) - largest >= 3)
    .map((bucket) => `Bucket ${bucket.id} (${bucket.name}) looks larger than any finished bucket (${size(bucket)} steps and design nodes against ${largest} at most). Consider a split, or a "Time limit:" line; this is only a warning.`)];
}

/** A pending bucket more than this many times the builder's room does not start (run 13: 17 steps for a room of 8 filled the context for hours). */
export const HARD_SIZE_FACTOR = 2;

/** The buckets that are far too big for the builder: problems, not notes. */
export function sizeProblems(planText, buckets = parseBucketMap(planText), { maxSize = null } = {}) {
  if (!maxSize) return [];
  const lines = String(planText ?? '').split(/\r?\n/);
  const size = (bucket) => {
    const block = findBucketBlock(lines, bucket.id);
    if (!block) return 0;
    const text = lines.slice(block.start + 1, block.end).join('\n');
    return (text.match(/(?:^|\s)\d{1,2}[.)](?=\s)/gm) ?? []).length + new Set(text.match(/\b\d+:\d+\b/g) ?? []).size;
  };
  return buckets.filter((bucket) => bucket.pending && size(bucket) > maxSize * HARD_SIZE_FACTOR)
    .map((bucket) => `Bucket ${bucket.id} (${bucket.name}) has ${size(bucket)} steps and design nodes, more than ${HARD_SIZE_FACTOR} times what this builder's context holds (${maxSize}). It would fill the context, cut its own history and run out of time. Split it into smaller buckets in PLAN.md, or set limits.maxBucketSteps in .claude/orchestrator.json if the builder really has the room.`);
}

/** Steps and design nodes one bucket may have for this run's builder: limits.maxBucketSteps, else 8 for a local model (about 128K of room), else none. */
export function bucketSizeLimit(root) {
  try {
    const config = JSON.parse(readFileSync(join(root, '.claude', 'orchestrator.json'), 'utf8'));
    const set = Number(config.limits?.maxBucketSteps);
    if (set > 0) return set;
    return config.workers?.builder?.side === 'local' ? 8 : null;
  } catch {
    return null;
  }
}

const CODE_FILE = /^[\w@.()[\]/-]+\.(?:[cm]?[jt]sx?|json|py|go|rs|java|kt|swift|css|scss|vue|svelte|rb|php|cs|ya?ml)$/;
const CODE_FOLDER = /^[\w@.()[\]-]+(?:\/[\w@.()[\]-]+)*\/$/;
// A call (`name()`), or a camelCase name: other words in backticks are too often not names in the code.
const CODE_NAME = /^(?:[A-Za-z_$][\w$]*\(\)|[a-z]+[A-Z][\w$]*)$/;
const MARKED_NEW = /\b(?:new|create[sd]?|creating|adds?|added|adding|writes?|introduces?|generates?|scaffolds?)\b/i;

/**
 * Names in backticks in the "Steps" of a pending bucket that the project does not have and no step marks as new: a plan
 * that asks to change what is not there makes the builder ask, or build it twice. A note only, because a plan has other
 * words in backticks too. `known` is `{ files, mentions(name) }`.
 */
export function planNameNotes(planText, buckets, known) {
  const lines = String(planText ?? '').split(/\r?\n/);
  const stepsOf = (bucket) => {
    const block = findBucketBlock(lines, bucket.id);
    if (!block) return [];
    const body = lines.slice(block.start, block.end);
    const at = body.findIndex((line) => /^\s*[-*]?\s*(?:\*\*)?Steps\b/i.test(line));
    if (at === -1) return [];
    let end = at + 1;
    while (end < body.length && !/^(?:[-*]\s+(?:\*\*)?[A-Z][\w ]*:|\*\*)/.test(body[end])) end += 1;
    // One piece per step: "marked new" holds for the step it is written in.
    return body.slice(at, end).join('\n').split(/(?:^|\s)(?=\d{1,2}[.)]\s)|\n/m).filter(Boolean);
  };
  const names = (step) => [...step.matchAll(/`([^`\s]+)`/g)].map((match) => match[1].replaceAll('\\', '/').replace(/^\.\//, ''));
  const planned = buckets.flatMap((bucket) => stepsOf(bucket).filter((step) => MARKED_NEW.test(step)).flatMap(names));
  const exists = (name) => {
    if (CODE_FOLDER.test(name)) return known.files.some((file) => `/${file}`.includes(`/${name}`));
    if (CODE_FILE.test(name)) return known.files.some((file) => `/${file}`.endsWith(`/${name}`));
    if (CODE_NAME.test(name)) return known.mentions(name.replace(/\(\)$/, ''));
    return true;
  };
  return buckets.filter((bucket) => bucket.pending).flatMap((bucket) => {
    const missing = [...new Set(stepsOf(bucket).flatMap(names).filter((name) => !planned.includes(name) && !exists(name)))];
    // A new project has little code, so a bucket can name dozens of things that do not exist yet: show the first few.
    const shown = missing.slice(0, 6).map((name) => `\`${name}\``).join(', ') + (missing.length > 6 ? ` and ${missing.length - 6} more` : '');
    return missing.length ? [`Bucket ${bucket.id} (${bucket.name}): its Steps name what the code does not have: ${shown}. Correct the plan, or write "new" in the step that creates it; this is only a warning.`] : [];
  });
}

export function bucketPlanProblems(planText, buckets =parseBucketMap(planText).filter((bucket) => bucket.pending)) {
  const lines = String(planText ?? '').split(/\r?\n/);
  const problems = [];
  for (const bucket of buckets) {
    const block = findBucketBlock(lines, bucket.id);
    const label = `Bucket ${bucket.id} (${bucket.name})`;
    if (!block) {
      problems.push(`${label} has no plan in PLAN.md. Write its goal, steps and "Done when" (and get them approved) before a factory run.`);
    } else {
      const text = lines.slice(block.start, block.end).join('\n');
      if (!/done when/i.test(text)) problems.push(`${label} has a plan in PLAN.md but no "Done when" line. Add the acceptance criteria before a factory run.`);
      // A bucket that implements a design must say where the design is, so every screenshot can be compared with it.
      const design = parseDesignLine(text);
      if (design && !/^\s*-\s*E2E:\s*yes\b/im.test(text)) problems.push(`${label} has a "Design:" line but is not marked "E2E: yes", so it would produce no screenshots to compare with the design. Mark it "- E2E: yes".`);
    }
  }
  return problems;
}

/** The line range `{ start, end }` of one bucket's plan block (end is exclusive), or null when it has none. */
/** The `## Decision policy` section of the plan (up to the next `## ` heading), or '' when the plan has none. */
export function decisionPolicyText(planText) {
  const lines = String(planText ?? '').split(/\r?\n/);
  const start = lines.findIndex((line) => /^##\s+Decision policy\s*$/i.test(line.trim()));
  if (start === -1) return '';
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^##\s/.test(lines[index].trim())) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join('\n').trimEnd();
}

function findBucketBlock(lines, id) {
  const isBlockStart = (line) => /^(?:#{2,4}\s+|\*\*)Bucket\s+\S/i.test(line);
  const header = new RegExp(`^(?:#{2,4}\\s+|\\*\\*)Bucket\\s+${escapeRegExp(id)}(?![\\w])`, 'i');
  const start = lines.findIndex((line) => header.test(line.trim()));
  if (start === -1) return null;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (isBlockStart(line) || /^##\s/.test(line)) {
      end = index;
      break;
    }
  }
  return { start, end };
}

/** The bucket's own plan block, header line included; `''` when the plan has none. */
export function bucketText(planText, id) {
  const lines = String(planText ?? '').split(/\r?\n/);
  const block = findBucketBlock(lines, id);
  return block ? lines.slice(block.start, block.end).join('\n').trimEnd() : '';
}

/** True when the bucket's own plan block has an `E2E: yes` line. No block and no line both mean no. */
export function bucketE2e(planText, id) {
  const lines = String(planText ?? '').split(/\r?\n/);
  const block = findBucketBlock(lines, id);
  return block ? /^\s*-\s*E2E:\s*yes\b/im.test(lines.slice(block.start, block.end).join('\n')) : false;
}

/**
 * The bucket's `- Needs:` line: programs and environment keys, comma-separated, as `stripe, STRIPE_KEY in .env.test`.
 * A name in capitals is a key (from the environment, or the file named after `in`); anything else is a program.
 */
export function bucketNeeds(planText, id) {
  const lines = String(planText ?? '').split(/\r?\n/);
  const block = findBucketBlock(lines, id);
  const line = block ? lines.slice(block.start, block.end).find((text) => /^\s*-\s*Needs:/i.test(text)) : undefined;
  if (!line) return [];
  return line
    .replace(/^[^:]*:/, '')
    .split(',')
    .map((item) => item.replace(/`/g, '').trim())
    .filter((item) => item && !item.startsWith('<'))
    .map((item) => {
      const key = item.match(/^([A-Z][A-Z0-9_]+)(?:\s+in\s+(\S+))?$/);
      return key ? { key: key[1], file: key[2] } : { tool: item.split(/\s+/)[0] };
    });
}

/** What pending buckets need and this machine does not have, so the owner hears it at the start. Names only, never values. */
export function needsNotes(root, planText, buckets, { env = process.env, platform = process.platform } = {}) {
  const extensions = platform === 'win32' ? ['.exe', '.cmd', '.bat', '.com'] : [''];
  const folders = String(env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : ':').filter(Boolean);
  const hasTool = (tool) => folders.some((folder) => extensions.some((extension) => existsSync(join(folder, `${tool}${extension}`))));
  const hasKey = ({ key, file }) => {
    if (!file) return Boolean(env[key]);
    try {
      return new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=\\s*[^\\s#"']|^\\s*(?:export\\s+)?${key}\\s*=\\s*(["'])(?!\\1)`, 'm').test(readFileSync(join(root, file), 'utf8'));
    } catch {
      return false;
    }
  };
  return buckets.flatMap((bucket) => {
    const missing = bucketNeeds(planText, bucket.id)
      .filter((need) => (need.tool ? !hasTool(need.tool) : !hasKey(need)))
      .map((need) => need.tool ?? `${need.key}${need.file ? ` in ${need.file}` : ''}`);
    return missing.length ? [`Bucket ${bucket.id} needs, and this machine does not have: ${missing.join(', ')}. Set it up before the run reaches that bucket, or the run stops there.`] : [];
  });
}

/**
 * The project's end-to-end command from AGENTS.md: a line inside a fenced code block that ends with a comment
 * starting `# e2e` or `# end-to-end`, for example `npx playwright test   # e2e`. An unfilled `<placeholder>` line
 * and prose outside a code block are ignored. Null when there is none.
 */
export function e2eCommand(agentsText) {
  let inFence = false;
  for (const line of String(agentsText ?? '').split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) continue;
    const match = line.match(/^\s*(\S.*?)\s+#\s*(?:e2e|end-to-end)\b/i);
    if (match && !match[1].startsWith('<')) return match[1];
  }
  return null;
}

const COMMAND_LABELS = [
  ['lint', /^lint\b/i],
  ['typecheck', /^(?:type[ -]?check|types?)\b/i],
  ['test', /^tests?\b/i],
  ['build', /^build\b/i],
];
// The usual checks of other stacks, for a block without comments. A command that rewrites files is no check.
const KNOWN_COMMANDS = [
  ['lint', /^(?:(?:uv|poetry|pipenv) run )?(?:ruff check|flake8|pylint)\b(?!.*--fix)|^dotnet format\b.*--verify-no-changes|^(?:go vet|golangci-lint run|cargo clippy)\b(?!.*--fix)/],
  ['typecheck', /^(?:(?:uv|poetry|pipenv) run )?(?:mypy|pyright)\b/],
  ['test', /^(?:(?:uv|poetry|pipenv) run )?(?:python3? -m )?pytest\b|^(?:dotnet|go|cargo) test\b/],
  ['build', /^(?:(?:uv|poetry) run )?python3? -m build\b|^(?:dotnet|go|cargo) build\b/],
];

/**
 * The project's lint, type check, test and build commands from the Commands block of AGENTS.md: lines inside a fenced
 * code block that end with a comment naming the command (`npm run lint   # lint`). Unfilled `<placeholder>` lines are
 * skipped. Returns `{ lint, typecheck, test, build }` with only the ones found.
 */
export function serviceCommands(agentsText) {
  // The lines of the fenced blocks marked "# services": what has to be running before the tests (a database, a queue).
  const fenced = String(agentsText ?? '').split(/^\s*```.*$/m).filter((part, index) => index % 2 === 1);
  return fenced.flatMap((block) => block.split(/\r?\n/))
    .map((line) => line.match(/^\s*([^<\s].*?)\s+#\s*services?\b/i)?.[1])
    .filter(Boolean);
}

const SERVICE_START = /\b(?:db:start|supabase start|docker[- ]compose up)\b/i;

/**
 * A command of the fenced blocks of AGENTS.md that starts a service (a database) when no line is marked "# services": the factory
 * then does not start it, and the tests fail with "not running" (auth-package, 2026-12-18: three fix rounds and a stop). Returns the
 * first such command, or null.
 */
export function unmarkedServiceLine(agentsText) {
  if (serviceCommands(agentsText).length) return null;
  const fenced = String(agentsText ?? '').split(/^\s*```.*$/m).filter((part, index) => index % 2 === 1);
  return fenced.flatMap((block) => block.split(/\r?\n/))
    .map((line) => line.match(/^\s*([^<\s].*?)(?:\s+#.*)?$/)?.[1])
    .find((command) => command && SERVICE_START.test(command)) ?? null;
}

export function projectCommands(agentsText) {
  const found = {};
  let inFence = false;
  for (const line of String(agentsText ?? '').split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) continue;
    const match = line.match(/^\s*(\S.*?)(?:\s+#\s*(.+?))?\s*$/);
    if (!match || match[1].startsWith('<')) continue;
    const [, command, label = ''] = match;
    if (/^services?\b/i.test(label)) continue; // started before the checks, not one of them
    // The comment names the command (`npm run lint   # lint`); without a helpful comment the script name does
    // (`npm run typecheck`, `npm test`), which is how most projects write the block, or the tool's usual command.
    const byLabel = COMMAND_LABELS.find(([, pattern]) => pattern.test(label));
    const script = command.match(/^(?:npm|pnpm|yarn|bun)(?:\s+run)?\s+(lint|type-?check|test|build)\b/i);
    const known = /e2e|end[ -]to[ -]end/i.test(label) ? null : KNOWN_COMMANDS.find(([, pattern]) => pattern.test(command));
    const name = byLabel ? byLabel[0] : script ? script[1].toLowerCase().replace('-', '') : (known?.[0] ?? null);
    if (name && !found[name]) found[name] = command;
  }
  return found;
}

const MAIN_CHECKS = ['lint', 'typecheck', 'test', 'build'];
const CHECK_SCRIPT = /^check[:-]/i;
const CHANGES_FILES = /fix|write|watch|update/i;
const PLACEHOLDER_TEST = /no test specified/i;
const LOCK_FILES = [['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lock', 'bun'], ['bun.lockb', 'bun']];

function packageManifest(root) {
  try {
    return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
}

function packageManager(root, manifest) {
  const named = String(manifest?.packageManager ?? '').match(/^(npm|pnpm|yarn|bun)@/);
  if (named) return named[1];
  return LOCK_FILES.find(([file]) => existsSync(join(root, file)))?.[1] ?? 'npm';
}

/**
 * Every command that proves the project still works, as `[{ name, command }]`: the ones AGENTS.md names, then what the
 * project's package.json offers on top (a lint, type check, test or build script AGENTS.md leaves out, and every
 * `check:*` script). Nobody has to list these in PLAN.md. A script that rewrites files is no check.
 */
export function projectChecks(root, agentsText) {
  const declared = projectCommands(agentsText);
  const manifest = packageManifest(root);
  const scripts = manifest?.scripts ?? {};
  const run = (script) => `${packageManager(root, manifest)} run ${script}`;

  const checks = Object.entries(declared).map(([name, command]) => ({ name, command }));
  for (const name of MAIN_CHECKS.filter((main) => !declared[main])) {
    const script = [name, ...(name === 'typecheck' ? ['type-check'] : [])].find((key) => scripts[key]);
    if (script && !PLACEHOLDER_TEST.test(scripts[script])) checks.push({ name, command: run(script) });
  }
  for (const script of Object.keys(scripts)) {
    if (!CHECK_SCRIPT.test(script) || CHANGES_FILES.test(script)) continue;
    const named = new RegExp(`\\s${script.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s|$)`);
    if (checks.some((check) => named.test(check.command))) continue;
    checks.push({ name: script, command: run(script) });
  }
  return checks;
}

// The shell or the package manager saying the command does not exist, as opposed to the check finding a problem.
const CANNOT_RUN = /command not found|is not recognized as an internal or external command|missing script:|ERR_PNPM_NO_SCRIPT|couldn't find a script named|script not found/i;
const NOT_FOUND_EXITS = [127, 9009];
// Out of file handles, memory or disk: the check did not get far enough to say anything.
const MACHINE_ERRORS = /\b(EMFILE|ENFILE|ENOMEM|ENOSPC)\b|(JavaScript heap out of memory)/;

/**
 * Whether AGENTS.md marks this check as expected to fail for now (`npm run check:x   # expected to fail until ...`).
 * The marked line holds the check's own command, or ends with its script name.
 */
export function expectedToFail(agentsText, { name, command }) {
  let inFence = false;
  return String(agentsText ?? '').split(/\r?\n/).some((line) => {
    if (/^\s*```/.test(line)) inFence = !inFence;
    const match = inFence ? line.match(/^\s*(\S.*?)\s+#.*\bexpected to fail\b/i) : null;
    return Boolean(match) && (match[1] === command || match[1].split(/\s+/).pop() === name);
  });
}

/** Only a check that really ran and failed at the baseline excuses a failure now (`saved` is its baseline.json entry). */
export function failedAtBaseline(saved) {
  return saved !== undefined && saved.exit !== 0 && !saved.cannotRun && !saved.machine;
}

function machineError(exit, output) {
  if (exit === 0) return null;
  const found = MACHINE_ERRORS.exec(output);
  return found ? (found[1] ?? found[2]) : null;
}

/**
 * The program a command starts with, when the shell could not find it (`pnpm` missing from PATH): the check never ran, so
 * no change to the code can fix it. A path (`./scripts/x.sh`) is left out: that file may be one the work has to add.
 */
export function missingProgram(command, exit, output) {
  if (exit === 0 || output.trimEnd().split(/\r?\n/).length > 20) return null;
  const program = command.trim().replace(/^(\w+=\S*\s+)+/, '').split(/\s+/)[0];
  if (!/^[\w.-]+$/.test(program)) return null;
  const name = program.replace(/\./g, '\\.');
  const found = new RegExp(`'${name}' is not recognized as an internal or external command|(^|: )${name}: (command )?not found`, 'im');
  return found.test(output) ? program : null;
}

/**
 * Run the project's checks once, before anything is built, and write what happened to
 * `.claude/factory/baseline.json`: `{ commands: { <name>: { command, exit, tail, cannotRun? } } }`. A check that already
 * fails at the start is "pre-existing": it is named in every PR and is not this run's to fix unless the plan says so; a
 * check that passes at the start must pass at the end. `cannotRun` marks a command that does not exist, which would
 * otherwise count as pre-existing and never be checked. `run` is replaceable for tests. Never throws.
 */
export function recordBaseline(root, { run = defaultRun, timeoutMs = 600000 } = {}) {
  let agents = '';
  try {
    agents = readFileSync(join(root, 'AGENTS.md'), 'utf8');
  } catch {
    // No AGENTS.md: nothing to run.
  }
  const commands = {};
  for (const { name, command } of projectChecks(root, agents)) {
    const once = () => {
      const result = run(command, { cwd: root, timeoutMs });
      const everything = `${result.stdout ?? ''}${result.stderr ?? ''}`.trimEnd();
      const exit = result.status ?? 1;
      // A missing command says so in a few lines; a long output that happens to hold those words is a check that ran.
      const cannotRun = exit !== 0 && (NOT_FOUND_EXITS.includes(exit) || (everything.split(/\r?\n/).length <= 20 && CANNOT_RUN.test(everything)));
      const machine = machineError(exit, everything);
      return { command, exit, tail: everything.split(/\r?\n/).slice(-3).join('\n').slice(-400), ...(cannotRun ? { cannotRun } : {}), ...(machine ? { machine } : {}) };
    };
    let outcome = once();
    // One failed run of a flaky check would excuse it for the whole run, so a failure is tried once more.
    if (outcome.exit !== 0 && !outcome.cannotRun) {
      const again = once();
      outcome = again.exit === 0 ? { ...again, flaky: true } : again;
    }
    commands[name] = outcome;
  }
  const state = { recordedAt: new Date().toISOString(), commands };
  try {
    mkdirSync(join(root, FACTORY_DIR), { recursive: true });
    writeFileSync(join(root, FACTORY_DIR, 'baseline.json'), `${JSON.stringify(state, null, 2)}\n`);
  } catch {
    // Not writable: the result is still printed.
  }
  return state;
}

function defaultRun(command, { cwd, timeoutMs }) {
  return spawnSync(command, { cwd, shell: true, encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] });
}

/**
 * The part of PLAN.md a factory run needs, so the orchestrator does not read the whole file: the Intent Anchor
 * section, then the written plan of each wanted bucket (`only` = one bucket id; otherwise every pending bucket).
 * A bucket with no plan block is named at the end, not skipped silently.
 */
export function planExcerpt(planText, only = null) {
  const lines = String(planText ?? '').split(/\r?\n/);
  const parts = [];
  const anchor = lines.findIndex((line) => /^##\s+Intent Anchor\s*$/i.test(line.trim()));
  if (anchor !== -1 && only === null) {
    let end = lines.length;
    for (let index = anchor + 1; index < lines.length; index += 1) {
      if (/^##\s/.test(lines[index].trim())) {
        end = index;
        break;
      }
    }
    parts.push(lines.slice(anchor, end).join('\n').trimEnd());
  }
  // The plan's Decision policy comes with every excerpt: a worker that cannot read it cannot apply it (it is a section of its own,
  // after the Intent Anchor, so the anchor's end rule cuts it off).
  const policy = decisionPolicyText(planText);
  if (policy) parts.push(policy);
  const wanted = only === null ? parseBucketMap(planText).filter((bucket) => bucket.pending) : [{ id: only }];
  const missing = [];
  for (const bucket of wanted) {
    const block = findBucketBlock(lines, bucket.id);
    if (block) parts.push(lines.slice(block.start, block.end).join('\n').trimEnd());
    else missing.push(bucket.id);
  }
  if (missing.length) parts.push(`(no written plan for bucket ${missing.join(', ')})`);
  return parts.join('\n\n');
}

// ---- The handoff file -----------------------------------------------------------------------------------------
// A builder writes `.claude/factory/handoff/<bucket>.md` when it finishes. The orchestrator reads one status line and
// the path; the reviewer and any later builder read the file. It is state for a fresh session too.

/** Where the handoff file of a bucket lives (the id is reduced to safe characters). */
export function handoffPath(root, id) {
  return join(root, FACTORY_DIR, 'handoff', `${String(id).replace(/[^\w.-]+/g, '-')}.md`);
}

/** Where the pull request text of a branch lives, `.claude/factory/pr-<id>.md` (the id is reduced to safe characters). */
export function prTextPath(root, id) {
  return join(root, FACTORY_DIR, `pr-${String(id).replace(/[^\w.-]+/g, '-')}.md`);
}

/**
 * Writes a text file inside the factory folder and returns its path. The handoff and the pull request text go through
 * here, not through an assistant's file-writing tool: Claude Code refuses that tool for paths under `.claude/` in a run
 * nobody can answer, while a script is not subject to the check. The caller passes a path built by `handoffPath` or
 * `prTextPath`, which only produce names inside the factory folder.
 */
export function writeFactoryText(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text.endsWith('\n') ? text : `${text}\n`);
  return path;
}

/** What is wrong with a handoff text, as sentences; an empty list means it is complete and says `Status: done`. */
export function handoffProblems(text) {
  const body = String(text ?? '');
  const problems = [];
  for (const label of ['Changed', 'Ran', 'Done when']) {
    if (!new RegExp(`^${label}:`, 'm').test(body)) problems.push(`The handoff has no "${label}:" section.`);
  }
  const status = body.match(/^Status:\s*(.*)$/m);
  if (!status) problems.push('The handoff has no "Status:" line.');
  else if (!/^done\b/i.test(status[1].trim())) problems.push(`The handoff says "Status: ${status[1].trim()}", not done.`);
  return problems;
}

// ---- The fast fix ---------------------------------------------------------------------------------------------
// `factory.fastFix: docs` lets the orchestrator make a tiny documentation-only fix itself. The limit is enforced here, not
// left to judgment: only documentation files, and at most FAST_FIX_MAX_LINES changed lines in all.

export const FAST_FIX_MAX_LINES = 10;
const DOC_FILE = /(^|\/)(README|CHANGELOG)[^/]*$|\.(md|markdown)$|^docs\//i;

/**
 * `{ ok, reason }` for a change given as `[{ path, lines }]` (lines = added plus deleted) and the `factory.fastFix` value.
 * The reason always says why, so the caller can show it.
 */
export function fastFixVerdict(files, fastFix) {
  if (fastFix !== 'docs') return { ok: false, reason: `factory.fastFix is ${fastFix}: use a builder and an independent re-review` };
  if (!files.length) return { ok: false, reason: 'there is no change to check' };
  const other = files.filter((file) => !DOC_FILE.test(file.path.replaceAll('\\', '/')));
  if (other.length) return { ok: false, reason: `not documentation only (${other.slice(0, 3).map((file) => file.path).join(', ')}): use a builder` };
  const lines = files.reduce((total, file) => total + file.lines, 0);
  if (lines > FAST_FIX_MAX_LINES) return { ok: false, reason: `${lines} changed lines is more than ${FAST_FIX_MAX_LINES}: use a builder` };
  return { ok: true, reason: `${lines} changed lines in ${files.length} documentation file${files.length === 1 ? '' : 's'}` };
}

/** The files changed against HEAD (staged, unstaged and new files) with their changed-line counts. Never throws. */
export function changedFiles(root, run = realRunner(root)) {
  const ask = (command, args) => {
    try {
      const result = run(command, args);
      return { status: result?.status ?? 1, stdout: String(result?.stdout ?? '') };
    } catch {
      return { status: 1, stdout: '' };
    }
  };
  const counts = new Map();
  for (const line of ask('git', ['diff', 'HEAD', '--numstat']).stdout.split(/\r?\n/).filter(Boolean)) {
    const [added, deleted, ...rest] = line.split('\t');
    const path = rest.join('\t');
    counts.set(path, (Number(added) || 0) + (Number(deleted) || 0) || 1);
  }
  for (const line of ask('git', ['status', '--porcelain']).stdout.split(/\r?\n/).filter(Boolean)) {
    const path = line.slice(3).trim();
    if (counts.has(path) || path.replaceAll('\\', '/').startsWith('.claude/factory/')) continue;
    let size = 1;
    try {
      size = readFileSync(join(root, path), 'utf8').split('\n').length;
    } catch {
      // A folder or an unreadable file: count it as one line, the file-type check still applies.
    }
    counts.set(path, size);
  }
  return [...counts].map(([path, lines]) => ({ path, lines }));
}

// ---- The host and the branch ----------------------------------------------------------------------------------

/**
 * `github`, `gitlab` or null. An explicit `factory.host` wins; in `auto` mode the host is read from the remote URL,
 * and a self-hosted address cannot be told apart, so it needs `factory.host`.
 */
export function detectHost(remoteUrl, control = 'auto') {
  if (control === 'github' || control === 'gitlab') return control;
  const match = String(remoteUrl ?? '').trim().match(/^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)[:/]/i);
  const host = match ? match[1].toLowerCase() : '';
  if (host === 'github.com') return 'github';
  if (host === 'gitlab.com') return 'gitlab';
  return null;
}

/** The lower-case host name of a git remote URL (https or ssh, credentials ignored), or null if it is not one. */
export function remoteHostname(remoteUrl) {
  const match = String(remoteUrl ?? '').trim().match(/^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/\s]+@)?([^/:\s]+)[:/]/i);
  return match ? match[1].toLowerCase() : null;
}

/** True for main, master, the remote's default branch, and for no branch at all (a detached head is never pushed). */
export function isProtectedBranch(branch, defaultBranch) {
  if (!branch) return true;
  return branch === 'main' || branch === 'master' || (Boolean(defaultBranch) && branch === defaultBranch);
}

// ---- CI logs --------------------------------------------------------------------------------------------------

/**
 * A CI log made readable and short: terminal color codes (raw and in caret form), GitLab section markers, timestamps,
 * GitLab's stream prefix, `gh run view --log-failed`'s job and step columns, `##[group]` lines, blank lines and
 * carriage returns are removed, and only the last `lines` lines are kept (0 or less keeps all). Never throws.
 */
export function cleanCiLog(text, { lines = 40 } = {}) {
  const input = text === undefined || text === null ? '' : String(text);
  const kept = [];
  for (const raw of input.split('\n')) {
    const line = raw
      .replace(/\r/g, '')
      .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
      .replace(/\^\[\[[0-9;?]*[ -/]*[@-~]/g, '')
      .replace(/^[^\t]*\t[^\t]*\t(?=﻿?\d{4}-\d{2}-\d{2}T)/, '')
      .replace(/^﻿/, '')
      .replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+(?:\d{2}[OE][+ ])?/, '')
      .trim();
    if (!line) continue;
    if (/^section_(?:start|end):\d+:\S+$/.test(line)) continue;
    if (/^##\[(?:group|endgroup)\]/.test(line)) continue;
    kept.push(line);
  }
  return (lines > 0 ? kept.slice(-lines) : kept).join('\n');
}

// ---- CI fix attempts ------------------------------------------------------------------------------------------

/** `fix` while attempts remain, `stop` at the cap. A cap of 0 means "watch and report only", so it always stops. */
export function ciDecision(attemptsUsed, cap) {
  const used = Number(attemptsUsed) || 0;
  const limit = Number(cap) || 0;
  return limit > 0 && used < limit ? 'fix' : 'stop';
}

export function statePath(root) {
  return join(root, FACTORY_DIR, 'state.json');
}

/** The saved counts. A missing or broken file means no attempts used. */
export function readState(root) {
  try {
    const parsed = JSON.parse(readFileSync(statePath(root), 'utf8'));
    const attempts = parsed && typeof parsed.attempts === 'object' && parsed.attempts !== null && !Array.isArray(parsed.attempts) ? parsed.attempts : {};
    return { attempts };
  } catch {
    return { attempts: {} };
  }
}

/** The files that were untracked when the driver's run started, or null when the state does not say. */
function untrackedAtStart(root) {
  try {
    return JSON.parse(readFileSync(join(root, FACTORY_DIR, 'driver-state.json'), 'utf8'))?.untrackedAtStart ?? null;
  } catch {
    return null;
  }
}

/** The branches of buckets the driver started and did not finish: branch -> bucket id. A missing or broken driver state means none. */
export function unfinishedBranches(root) {
  const found = new Map();
  try {
    const buckets = JSON.parse(readFileSync(join(root, FACTORY_DIR, 'driver-state.json'), 'utf8'))?.buckets ?? {};
    for (const [id, entry] of Object.entries(buckets)) if (entry?.branch && entry.step && entry.step !== 'done') found.set(entry.branch, id);
  } catch {
    // No driver state: nothing is being resumed.
  }
  return found;
}

function writeState(root, state) {
  mkdirSync(join(root, FACTORY_DIR), { recursive: true });
  writeFileSync(statePath(root), `${JSON.stringify(state, null, 2)}\n`);
}

/**
 * Asks for one more fix attempt on `key` (a branch or layer name). Returns `{ decision, used, cap }`. A `fix` is
 * counted and saved; a `stop` is not counted again, so asking twice at the cap does not change the number.
 */
export function recordAttempt(root, key, cap) {
  const state = readState(root);
  let used = Number(state.attempts[key]) || 0;
  const decision = ciDecision(used, cap);
  if (decision === 'fix') {
    used += 1;
    state.attempts[key] = used;
    writeState(root, state);
  }
  return { decision, used, cap: Number(cap) || 0 };
}

export function resetState(root) {
  rmSync(statePath(root), { force: true });
}

// ---- The stop report ------------------------------------------------------------------------------------------

/** A date as the clock of this machine shows it: "2026-12-02 08:22:52". */
const localTime = (date) => {
  const two = (number) => String(number).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
};

/** A moment in local time and in UTC: the usage records are in UTC, and an hour between the two misled two reads (round 6). */
export const whenText = (date) => `${localTime(date)} local, ${date.toISOString().slice(0, 19)}Z UTC`;

/** Markdown for the user when the factory stops: why, what was tried, and the last real output. */
export function buildReport({ reason, state = { attempts: {} }, details = '', now = new Date() }) {
  const lines = ['# Factory stopped', '', `Time: ${now.toISOString()} (local ${localTime(now)})`, `Reason: ${reason}`, ''];
  lines.push('## CI fix attempts used');
  const keys = Object.keys(state.attempts ?? {});
  if (keys.length === 0) lines.push('- none');
  for (const key of keys) lines.push(`- ${key}: ${state.attempts[key]}`);
  if (String(details).trim()) lines.push('', '## Details', '', '```', String(details).trimEnd(), '```');
  lines.push('', 'Nothing was merged or deployed. The branches and commits made so far are still there.', '');
  return lines.join('\n');
}

/** Writes the report to `.claude/factory/report.md` and returns its path. */
export function writeReport(root, { reason, details = '' }) {
  const path = join(root, FACTORY_DIR, 'report.md');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, buildReport({ reason, state: readState(root), details }));
  return path;
}

// ---- Preflight ------------------------------------------------------------------------------------------------

function realRunner(root) {
  return (command, args) => {
    const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { status: result.error ? 1 : (result.status ?? 1), stdout: result.stdout ?? '' };
  };
}

/**
 * The buckets that will run e2e tests: those still to build and those the driver is in the middle of. The driver marks a row
 * `done` before the review and the commit, so a bucket sent back to its builder is no longer pending in the plan (round 6).
 * `none` is the middle of the note for when there is no such bucket; it names the finished ones that are marked.
 */
export function e2eBucketNote(root, planText, buckets) {
  let inProgress = [];
  try {
    const driver = JSON.parse(readFileSync(join(root, FACTORY_DIR, 'driver-state.json'), 'utf8'));
    inProgress = Object.entries(driver.buckets ?? {}).filter(([, bucket]) => bucket.step && bucket.step !== 'done').map(([id]) => id);
  } catch {
    // No driver state: only the plan says what there is to build.
  }
  const resumed = inProgress.filter((id) => !buckets.some((bucket) => bucket.id === id) && bucketE2e(planText, id)).map((id) => ({ id, e2e: true }));
  const wanted = [...resumed, ...buckets.filter((bucket) => bucket.e2e)];
  const finished = parseBucketMap(planText).filter((bucket) => !bucket.pending && bucketE2e(planText, bucket.id)).map((bucket) => bucket.id);
  const none = finished.length ? `but no bucket that is still to build is marked E2E: yes (marked, with a row that says done: ${finished.join(', ')})` : 'but no bucket is marked E2E: yes';
  return { wanted, none };
}

/**
 * What the e2e settings mean for this run. A bucket marked `E2E: yes` needs `tests.e2e` on and an e2e command in
 * AGENTS.md; otherwise it is a problem (tests.e2e on) or a note that nothing will run (tests.e2e off).
 */
function checkE2e(root, result, complete) {
  const { problems, notes } = result;
  let agentsText = '';
  try {
    agentsText = readFileSync(join(root, 'AGENTS.md'), 'utf8');
  } catch {
    // No AGENTS.md: there is no e2e command, which is reported below only when it is needed.
  }
  result.e2eCommand = e2eCommand(agentsText);
  let planText = '';
  try {
    planText = complete(readFileSync(join(root, 'PLAN.md'), 'utf8'), { canCompare: result.e2e !== 'off' && Boolean(result.e2eCommand) });
  } catch {
    // No plan: reported by the caller.
  }
  const { wanted, none } = e2eBucketNote(root, planText, result.buckets);
  const names = wanted.map((bucket) => bucket.id).join(', ');
  const subject = `${wanted.length === 1 ? 'Bucket' : 'Buckets'} ${names} ${wanted.length === 1 ? 'is' : 'are'}`;
  if (result.e2e === 'off') {
    if (wanted.length) notes.push(`${subject} marked E2E: yes, but tests.e2e is off, so no e2e tests will run and no screenshots will be taken.`);
  } else if (wanted.length === 0) {
    notes.push(`tests.e2e is ${result.e2e}, ${none}, so no e2e tests will run.`);
  } else if (!result.e2eCommand) {
    problems.push(`${subject} marked E2E: yes and tests.e2e is ${result.e2e}, but AGENTS.md has no e2e command. For browser tests run "node scripts/e2e-setup.mjs" (it shows its plan, --yes does it), or add a line ending "# e2e" to its Commands block.`);
  } else {
    notes.push(`E2E will run for ${wanted.length === 1 ? 'bucket' : 'buckets'} ${names} with: ${result.e2eCommand}`);
    if (!existsSync(join(root, 'scripts', 'e2e-shots.mjs'))) {
      notes.push('scripts/e2e-shots.mjs is not installed: screenshots stay local in e2e-out/ and are not added to the pull request.');
    }
  }
}

/**
 * Whether the builder and reviewer subagents are available. They are a Claude Code feature (`.claude/agents/`); when
 * the builder agent file is missing the run is a single-agent run: one agent does the build and the review as
 * separate passes. Under `review.mode` `required` that review is a self-review, so the run stops for the user
 * before any push. A note, never a problem: the preflight cannot tell which tool is running.
 */
function checkAgents(root, result) {
  result.singleAgent = !existsSync(join(root, '.claude', 'agents', 'factory-builder.md'));
  if (!result.singleAgent) return;
  result.notes.push('No .claude/agents/factory-builder.md: if your tool cannot start a separate agent with a fresh context, the factory runs in single-agent mode, with the builder and the reviewer as separate passes by one agent (see "Without subagents" in the run-factory skill).');
  if (result.reviewMode === 'required') {
    result.notes.push('review.mode is required, but without a reviewer subagent the review is a self-review: the factory records it as such and stops for your review or approval before any push.');
  }
}

const KIT_FOLDER = '.claude/workspace-kit/';
const KIT_MANIFEST = `${KIT_FOLDER}manifest.json`;

/** The same fingerprint as the kit's manifest holds: text compared with LF line endings, binary as it is. */
function kitFingerprint(buffer) {
  const content = buffer.includes(0) ? buffer : Buffer.from(buffer.toString('utf8').replace(/\r\n/g, '\n'));
  return createHash('sha256').update(content).digest('hex');
}

/** Which of `paths` hold exactly what the kit wrote there, or are part of the kit's own folder in an update that rewrote its manifest. */
function kitWritten(root, paths, changed) {
  let files;
  try {
    files = JSON.parse(readFileSync(join(root, KIT_MANIFEST), 'utf8')).files ?? {};
  } catch {
    return [];
  }
  const updated = changed.includes(KIT_MANIFEST);
  return paths.filter((path) => {
    if (updated && path.startsWith(KIT_FOLDER)) return true;
    try {
      return files[path] === kitFingerprint(readFileSync(join(root, path)));
    } catch {
      return false;
    }
  });
}

const onlyKitWrote = (root, paths, changed) => kitWritten(root, paths, changed).length === paths.length;

/**
 * Commit a kit install or update as its own commit, when nobody edited a changed kit file since the kit wrote it.
 * New files the manifest names go with it. Anything else in the tree is left as it is. Hooks run; only the
 * changelog entry is skipped, since nothing of the product changes. Returns `{ ok, files, message }`.
 */
export function commitKitUpdate(root, { env = process.env } = {}) {
  const git = (args, extra) => spawnSync('git', args, { cwd: root, encoding: 'utf8', env: { ...env, ...extra } });
  const refuse = (message) => ({ ok: false, files: [], message });
  const branch = String(git(['branch', '--show-current']).stdout ?? '').trim();
  const defaultBranch = String(git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).stdout ?? '').trim().replace(/^origin\//, '') || 'main';
  if (!branch || branch === defaultBranch) return refuse(`A kit update is not committed on ${branch || 'a detached HEAD'}: switch to a branch first.`);
  // -z keeps paths with spaces whole.
  const entries = String(git(['status', '--porcelain', '-z', '--untracked-files=all']).stdout ?? '').split('\0').filter(Boolean);
  const changed = entries.map((entry) => entry.slice(3));
  const tracked = entries.filter((entry) => !entry.startsWith('??') && !['PLAN.md'].includes(entry.slice(3)) && !entry.slice(3).startsWith('.claude/factory/')).map((entry) => entry.slice(3));
  // Other changed files (a half-built bucket, say) stay as they are; a kit file edited by hand stops the commit.
  let listed = {};
  try {
    listed = JSON.parse(readFileSync(join(root, KIT_MANIFEST), 'utf8')).files ?? {};
  } catch { /* no manifest: nothing here is the kit's */ }
  const mine = tracked.filter((path) => Object.hasOwn(listed, path) || path.startsWith(KIT_FOLDER));
  if (!mine.length) return refuse('There is no kit update to commit.');
  if (!onlyKitWrote(root, mine, changed)) return refuse('Not committed: some kit files were edited after the kit wrote them.');
  const added = kitWritten(root, entries.filter((entry) => entry.startsWith('??')).map((entry) => entry.slice(3)), changed);
  if (added.length && git(['add', '--', ...added]).status !== 0) return refuse('Not committed: git add failed.');
  const files = [...mine, ...added];
  const commit = git(['commit', '--quiet', '-m', 'Update the workspace kit', '--', ...files], { CHANGELOG_SKIP: '1' });
  if (commit.status !== 0) return refuse(`Not committed: git commit failed. ${String(commit.stderr ?? '').trim()}`);
  return { ok: true, files, message: `Committed the workspace kit update (${files.length} file${files.length === 1 ? '' : 's'}) as its own commit on ${branch}.` };
}

/**
 * Is a factory run allowed here? Returns `{ ok, problems, notes, mode, host, prLayout, pushConfirm, ciFixAttempts,
 * e2e, branch, defaultBranch, buckets }`, where `buckets` are the ones still to build. `run(command, args)` returns
 * `{ status, stdout }`; tests pass a fake. Never throws.
 */
export function preflight(root, { env = process.env, run, complete = (text) => text } = {}) {
  const runner = run ?? realRunner(root);
  const ask = (command, args) => {
    try {
      const result = runner(command, args);
      return { status: result?.status ?? 1, stdout: String(result?.stdout ?? '') };
    } catch {
      return { status: 1, stdout: '' };
    }
  };

  const resolved = loadWorkflowConfig(root, env);
  const control = (name) => resolved.controls[name].value;
  const result = {
    ok: false,
    problems: [],
    notes: resolved.warnings.map((warning) => `workflow.json: ${warning}`),
    mode: control('factory.mode'),
    host: null,
    prLayout: control('factory.prLayout'),
    pushConfirm: control('factory.pushConfirm'),
    ciFixAttempts: control('factory.ciFixAttempts'),
    e2e: control('tests.e2e'),
    e2eCommand: null,
    reviewMode: control('review.mode'),
    singleAgent: false,
    branch: '',
    defaultBranch: 'main',
    buckets: [],
    resume: null,
  };
  const { problems, notes } = result;
  const finish = () => {
    result.ok = problems.length === 0;
    return result;
  };

  if (result.mode === 'off') {
    problems.push('factory.mode is off. Set it to "local" or "pr" in .claude/workflow.json, or run once with FACTORY_MODE=pr.');
    return finish();
  }

  // A run lock whose process is gone (a driver that was killed) says a run is live when none is. Remove it, so nothing reads it as one.
  const lockFile = join(root, FACTORY_DIR, 'run.lock');
  try {
    const holder = JSON.parse(readFileSync(lockFile, 'utf8')).pid;
    let alive = false;
    try {
      process.kill(holder, 0);
      alive = true;
    } catch (error) {
      alive = error?.code === 'EPERM';
    }
    if (holder && !alive) {
      rmSync(lockFile, { force: true });
      notes.push(`removed a stale run lock (process ${holder} is gone).`);
    }
  } catch {
    // No lock, or one nobody can read.
  }

  // Services that need Docker (a local database) cannot start without it: say so now, not after three failed fix rounds.
  let agentsForServices = '';
  try {
    agentsForServices = readFileSync(join(root, 'AGENTS.md'), 'utf8');
  } catch {
    // No AGENTS.md: no services.
  }
  if (serviceCommands(agentsForServices).some((command) => SERVICE_START.test(command)) && ask('docker', ['info']).status !== 0) {
    problems.push('The tests need a local service (a "# services" line of AGENTS.md starts it) and Docker is not running or not installed. Start Docker, then run again.');
  }

  const planPath = join(root, 'PLAN.md');
  if (!existsSync(planPath)) {
    problems.push('PLAN.md not found. Agree a plan first with the goal-first-planner skill.');
  } else {
    let planText = '';
    try {
      const agentsPath = join(root, 'AGENTS.md');
      const canCompare = result.e2e !== 'off' && existsSync(agentsPath) && Boolean(e2eCommand(readFileSync(agentsPath, 'utf8')));
      planText = complete(readFileSync(planPath, 'utf8'), { canCompare });
    } catch {
      problems.push('PLAN.md could not be read.');
    }
    if (planText) {
      problems.push(...planProblems(planText));
      result.buckets = parseBucketMap(planText)
        .filter((bucket) => bucket.pending)
        .map((bucket) => ({ ...bucket, e2e: bucketE2e(planText, bucket.id) }));
      problems.push(...bucketPlanProblems(planText, result.buckets));
      notes.push(...needsNotes(root, planText, result.buckets, { env }));
      if (result.e2e !== 'off') notes.push(...journeyNotes(planText, result.buckets));
      const maxSize = bucketSizeLimit(root);
      // A large bucket is a warning, never a stop: how the plan is cut is the planner's call.
      notes.push(...sizeProblems(planText, undefined, { maxSize }));
      notes.push(...conventionsNotes(planText), ...sizeNotes(planText, undefined, { maxSize }));
      const tracked = ask('git', ['ls-files', '-z']);
      const files = tracked.status === 0 ? tracked.stdout.split('\0').filter(Boolean) : [];
      // The plan and the documents name things too, so only the other files count as having a name.
      if (files.length) notes.push(...planNameNotes(planText, result.buckets, { files, mentions: (name) => ask('git', ['grep', '-q', '-w', '-F', '-e', name, '--', '.', ':(exclude)*.md']).status === 0 }));
    }
  }

  const inside = ask('git', ['rev-parse', '--is-inside-work-tree']);
  if (inside.status !== 0 || inside.stdout.trim() !== 'true') {
    problems.push('This folder is not inside a git repository.');
    return finish();
  }
  result.branch = ask('git', ['branch', '--show-current']).stdout.trim();
  const defaultBranch = ask('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).stdout.trim().replace(/^origin\//, '');
  if (defaultBranch) result.defaultBranch = defaultBranch;

  const lines = ask('git', ['status', '--porcelain']).stdout.split(/\r?\n/).filter(Boolean);
  const changed = lines.map((line) => line.slice(3).trim());
  const planChanged = changed.includes('PLAN.md');
  const outside = lines.filter((line) => {
    const path = line.slice(3).trim();
    return path !== 'PLAN.md' && !path.replaceAll('\\', '/').startsWith('.claude/factory/');
  });
  // A change to a tracked file is somebody's unfinished work and stops the run. A file git does not know (`??`) is a stray:
  // the script never stages what was untracked at the start, so it cannot end up in a bucket's commit. It is listed, not a stop.
  // A file git tracks although .gitignore lists it is never added to a bucket's commit, so an unstaged change to it does not
  // stop the run either.
  const ignoredTracked = new Set(ask('git', ['ls-files', '-z', '--cached', '--ignored', '--exclude-standard']).stdout.split('\0').filter(Boolean));
  const local = outside.filter((line) => line.startsWith(' ') && ignoredTracked.has(line.slice(3).trim()));
  const foreign = outside.filter((line) => !line.startsWith('??') && !local.includes(line)).map((line) => line.slice(3).trim());
  if (local.length) notes.push(`Changed files that git tracks although .gitignore lists them: ${local.map((line) => line.slice(3).trim()).join(', ')}. They are not committed.`);
  // A run that stopped inside a bucket leaves that bucket's files in the tree (staged or not); on that bucket's own branch they are
  // its work, and the run resumes it. Without this, every restart in the middle of a bucket stopped here (run 13, bucket 5).
  const resuming = result.branch ? unfinishedBranches(root).get(result.branch) : null;
  // On a resume, only what was untracked when the run started is a stray: a file made since is the bucket's and is committed.
  const atStart = resuming ? untrackedAtStart(root) : null;
  const strays = outside
    .filter((line) => line.startsWith('??'))
    .map((line) => line.slice(3).trim())
    .filter((path) => !atStart || atStart.some((file) => file === path || (path.endsWith('/') && file.startsWith(path))));
  if (foreign.length && resuming) {
    notes.push(`Bucket ${resuming} stopped before it was committed: its ${foreign.length} uncommitted file${foreign.length === 1 ? '' : 's'} on ${result.branch} are kept and the run resumes it.`);
  } else if (foreign.length) {
    const shown = foreign.slice(0, 5).join(', ') + (foreign.length > 5 ? `, and ${foreign.length - 5} more` : '');
    // An install or update of the kit leaves its own files changed. That is nobody's unfinished work, so it need not be a question.
    const kitOnly = result.branch && result.branch !== result.defaultBranch && onlyKitWrote(root, foreign, changed);
    if (kitOnly) result.kitUpdate = foreign;
    problems.push(`There are uncommitted changes outside PLAN.md: ${shown}. ${kitOnly ? 'They are a workspace kit update, unchanged since the kit wrote them: run `node scripts/factory-guard.mjs commit-kit-update`, then run again.' : 'Commit or stash them first.'}`);
  }
  if (strays.length) {
    const shown = strays.slice(0, 5).join(', ') + (strays.length > 5 ? `, and ${strays.length - 5} more` : '');
    result.strays = strays;
    notes.push(`Untracked files that are not part of any bucket: ${shown}. They are left alone and never committed; list them under Known gaps.`);
  }
  if (planChanged) notes.push('PLAN.md has uncommitted changes; they will be committed with the first bucket.');

  if (result.mode === 'pr') {
    const remote = ask('git', ['remote', 'get-url', 'origin']);
    const remoteUrl = remote.stdout.trim();
    if (remote.status !== 0 || !remoteUrl) {
      problems.push('There is no "origin" remote, so there is nowhere to push. Add one, or use factory.mode "local".');
    } else {
      result.host = detectHost(remoteUrl, control('factory.host'));
      if (!result.host) {
        problems.push(`Cannot tell which host "${remoteUrl}" is. Set factory.host to github or gitlab in .claude/workflow.json.`);
      } else if (result.host === 'gitlab') {
        const hostname = remoteHostname(remoteUrl) ?? 'gitlab.com';
        if (ask('glab', ['auth', 'status', '--hostname', hostname]).status !== 0) {
          problems.push(`The glab command is missing or not logged in to ${hostname}. Install the GitLab CLI and run: glab auth login --hostname ${hostname}`);
        } else if (result.prLayout === 'stack') {
          notes.push('GitLab has no stacks: a plan with several buckets will open chained merge requests, each targeting the branch below it.');
        }
      } else {
        if (ask('gh', ['auth', 'status']).status !== 0) {
          problems.push('The gh command is missing or not logged in. Install the GitHub CLI and run: gh auth login');
        } else if (result.prLayout === 'stack' && !/stack/.test(ask('gh', ['extension', 'list']).stdout)) {
          notes.push('gh stack is not installed (gh extension install github/gh-stack): a plan with several buckets will open one PR per bucket, each targeting the branch below it.');
        }
      }
    }
    if (result.pushConfirm === 'ask') notes.push('factory.pushConfirm is ask: the factory stops for your yes before each push.');
    // The first pull request targets the default branch, so the branch the run starts on does not have to be on the remote (it is not pushed).

    // Repository settings that break what happens after the run (round 5): read only, said now with the command that fixes each one.
    if (result.host === 'github' && result.mode === 'pr') notes.push(...githubSettingNotes(root, ask));

    // Every bucket is done but pull requests of an earlier run are open: this is a resume at the CI step, not an error.
    const allDone = problems.some((problem) => problem.startsWith('Every bucket is done'));
    if (allDone && result.host === 'github' && problems.length === 1) {
      const listed = ask('gh', ['pr', 'list', '--state', 'open', '--json', 'number,headRefName,baseRefName', '--limit', '50']);
      let open = [];
      try {
        // Only the pull requests of this stack: a factory branch that is the current branch or one of its ancestors.
        // Another run's open factory pull requests in the same repository are not this run's to watch.
        open = JSON.parse(listed.stdout || '[]')
          .filter((pr) => String(pr.headRefName).startsWith('factory/'))
          .filter((pr) => pr.headRefName === result.branch || ask('git', ['merge-base', '--is-ancestor', `origin/${pr.headRefName}`, 'HEAD']).status === 0);
      } catch {
        open = [];
      }
      if (open.length) {
        problems.length = 0;
        result.resume = { prs: open.map((pr) => ({ number: pr.number, branch: pr.headRefName, base: pr.baseRefName })) };
        notes.push(`Every bucket is built and ${open.length} factory pull request${open.length === 1 ? ' is' : 's are'} open: resume at the CI step (section 3 of the skill), bottom layer first. Nothing is built again.`);
      }
    }
  }

  checkE2e(root, result, complete);
  checkAgents(root, result);
  return finish();
}

// ---- The commit -----------------------------------------------------------------------------------------------

/**
 * Commits what is staged with the changelog entry of this one commit. The commit hook asks for CHANGELOG_BUMP and
 * CHANGELOG_ENTRY when there is no terminal, an assistant session may refuse to set variables inline, and the hook turns
 * down an entry that is already in Unreleased, so one value exported for a whole run fails on the second commit. Here the
 * two values go to this one `git commit` only. The hooks run as always: nothing here can skip them.
 * `messageFile` is a path, or `-` for the text in `message` (the command reads it from standard input).
 * Returns `{ ok: true, hash, subject }` or `{ ok: false, problems: [...] }` (a refusal, nothing was committed) or
 * `{ ok: false, status, output }` (git or a hook failed).
 */
export function commitStaged(root, { messageFile, message, entry, bump = 'patch', defaultBranch, ownerAccepted } = {}, run = spawnSync) {
  const problems = [];
  const failed = ownerAccepted ? null : lastVerifyFailed(root);
  if (failed) problems.push(`the last verify did not pass (${failed}): fix it and verify again, or stop and ask the owner. Only when the owner said to commit anyway: --owner-accepted "<their words>".`);
  if (!messageFile) problems.push('--message-file <file> is missing (use - to give the message on standard input).');
  else if (messageFile !== '-' && !existsSync(messageFile)) problems.push(`the commit message file ${messageFile} does not exist.`);
  else if (messageFile === '-' && !String(message ?? '').trim()) problems.push('the commit message on standard input is empty.');
  if (!String(entry ?? '').trim()) problems.push('--entry "<one line>" is missing: the changelog entry of this commit.');
  else if (/[\r\n]/.test(String(entry).trim())) problems.push('the changelog entry must be a single line.');
  if (!['patch', 'minor', 'major'].includes(bump)) problems.push(`--bump must be patch, minor or major, not "${bump}".`);
  if (problems.length) return { ok: false, problems };
  const git = (args, options = {}) => run('git', args, { cwd: root, encoding: 'utf8', ...options });
  const branch = String(git(['branch', '--show-current']).stdout ?? '').trim();
  if (isProtectedBranch(branch, defaultBranch)) return { ok: false, problems: [`"${branch || '(detached HEAD)'}" is protected: commit on a factory branch.`] };
  // `git diff --cached --quiet` exits 0 when nothing is staged.
  if (git(['diff', '--cached', '--quiet']).status === 0) return { ok: false, problems: ['nothing is staged: stage the files of the bucket first.'] };
  const result = git(['commit', '-F', messageFile], {
    env: { ...process.env, CHANGELOG_BUMP: bump, CHANGELOG_ENTRY: String(entry).trim() },
    ...(messageFile === '-' ? { input: message } : {}),
  });
  if (result.error || result.status !== 0) {
    const text = `${result.stdout ?? ''}${result.stderr ?? ''}${result.error ? `\n${result.error.message}` : ''}`;
    return { ok: false, status: result.error ? 1 : (result.status ?? 1), output: text.split(/\r?\n/).filter(Boolean).slice(-40).join('\n') };
  }
  return {
    ok: true,
    hash: String(git(['rev-parse', '--short', 'HEAD']).stdout ?? '').trim(),
    subject: String(git(['log', '-1', '--format=%s']).stdout ?? '').trim(),
  };
}

/** The newest verify evidence, as a path from the root, when its result is "NOT passed"; null otherwise. */
function lastVerifyFailed(root) {
  const folder = join(root, FACTORY_DIR, 'evidence');
  if (!existsSync(folder)) return null;
  const newest = readdirSync(folder)
    .filter((name) => name.endsWith('.md'))
    .map((name) => ({ name, at: statSync(join(folder, name)).mtimeMs }))
    .sort((a, b) => b.at - a.at)[0];
  return newest && /Result: NOT passed\./.test(readSafe(join(folder, newest.name))) ? `.claude/factory/evidence/${newest.name}` : null;
}

// ---- Command line ---------------------------------------------------------------------------------------------

function parseArguments(argv) {
  const options = { command: argv[0], root: process.cwd(), json: false };
  for (let index = 1; index < argv.length; index += 1) {
    const next = argv[index + 1];
    if (argv[index] === '--json') options.json = true;
    else if (argv[index] === '--root' && next) options.root = argv[(index += 1)];
    else if (argv[index] === '--key' && next) options.key = argv[(index += 1)];
    else if (argv[index] === '--reason' && next) options.reason = argv[(index += 1)];
    else if (argv[index] === '--details-file' && next) options.detailsFile = argv[(index += 1)];
    else if (argv[index] === '--branch' && next) options.branch = argv[(index += 1)];
    else if (argv[index] === '--default-branch' && next) options.defaultBranch = argv[(index += 1)];
    else if (argv[index] === '--lines' && next) options.lines = Number(argv[(index += 1)]);
    else if (argv[index] === '--bucket' && next) options.bucket = argv[(index += 1)];
    else if (argv[index] === '--step' && next) options.step = argv[(index += 1)];
    else if (argv[index] === '--e2e') options.e2e = true;
    else if (argv[index] === '--stack') options.stack = true;
    else if (argv[index] === '--start' && next) options.start = argv[(index += 1)];
    else if (argv[index] === '--branches' && next) options.branches = argv[(index += 1)];
    else if (argv[index] === '--no-evidence') options.noEvidence = true;
    else if (argv[index] === '--owner-accepted' && next) options.ownerAccepted = argv[(index += 1)];
    else if (argv[index] === '--apply') options.apply = true;
    else if (argv[index] === '--body-file' && next) options.bodyFile = argv[(index += 1)];
    else if (argv[index] === '--shots' && next) options.shots = argv[(index += 1)];
    else if (argv[index] === '--handoff' && next) options.handoff = argv[(index += 1)];
    else if (argv[index] === '--evidence' && next) options.evidence = argv[(index += 1)];
    else if (argv[index] === '--prefix' && next) options.prefix = argv[(index += 1)];
    else if (argv[index] === '--archive-dir' && next) options.archiveDir = argv[(index += 1)];
    else if (argv[index] === '--message-file' && next) options.messageFile = argv[(index += 1)];
    else if (argv[index] === '--entry' && next) options.entry = argv[(index += 1)];
    else if (argv[index] === '--bump' && next) options.bump = argv[(index += 1)];
  }
  return options;
}

/** Files git ignores that a project keeps beside its work; a fresh worktree of the repository does not get them. */
export const LOCAL_FILES = ['AGENTS.md'];

/**
 * Copies a missing, git-ignored local file (AGENTS.md: the commands and the e2e line the factory reads) from another worktree
 * of the same repository into this one. Nothing else is touched: a tracked file is the checkout's own, and a file git does
 * not ignore is not a local setting. Returns the list of { file, from } it copied.
 */
export function borrowLocalFiles(root, { files = LOCAL_FILES } = {}) {
  const git = (args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  const same = (first, second) => {
    try {
      return realpathSync.native(first) === realpathSync.native(second);
    } catch {
      return false;
    }
  };
  const others = (git(['worktree', 'list', '--porcelain']).stdout ?? '').split(/\r?\n/).filter((line) => line.startsWith('worktree ')).map((line) => line.slice('worktree '.length).trim());
  const copied = [];
  for (const file of files) {
    if (existsSync(join(root, file))) continue;
    if (git(['check-ignore', '-q', file]).status !== 0) continue;
    const from = others.find((dir) => !same(dir, root) && existsSync(join(dir, file)));
    if (!from) continue;
    copyFileSync(join(from, file), join(root, file));
    copied.push({ file, from });
  }
  return copied;
}

/**
 * The design sources `.claude/sources.json` declares that are not saved under design/sources/<name>/ (no index.json there):
 * one problem line for each. A run whose sources step stopped has none saved, and a bucket built then has no exact values.
 */
export function unsavedSources(root) {
  let names = [];
  try {
    const data = JSON.parse(readFileSync(join(root, '.claude', 'sources.json'), 'utf8'));
    names = Array.isArray(data?.sources) ? data.sources.map((source) => source?.name).filter((name) => typeof name === 'string') : [];
  } catch {
    return [];
  }
  // The driver sets aside a source written for another plan and records its name: that one is not missing.
  let otherPlan = [];
  try {
    otherPlan = JSON.parse(readFileSync(join(root, '.claude', 'factory', 'driver-state.json'), 'utf8')).otherPlanSources ?? [];
  } catch {
    otherPlan = [];
  }
  return names
    .filter((name) => !otherPlan.includes(name))
    .filter((name) => !existsSync(join(root, 'design', 'sources', name, 'index.json')))
    .map((name) => `design source "${name}" is declared in .claude/sources.json but not saved under design/sources/${name}/: run node scripts/factory-run.mjs --sources-only, and if it stops, stop too. A bucket is never built or verified without the saved design values.`);
}

/** The `Decision:` lines of a handoff, as lines for Known gaps of a pull request (the owner did not decide them). */
export function decisionLines(handoffText) {
  return String(handoffText ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^Notes:\s*/i, '').replace(/^[-*]\s*/, ''))
    .filter((line) => /^Decision:/i.test(line))
    .map((line) => `- Decided by the run, not by the owner: ${line.replace(/^Decision:\s*/i, '')}`);
}

const readSafe = (path) => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
};

// ---- The cost of a run, its status, the check of a pull request text, and starting over --------------------------------

/**
 * What a run has cost so far: the sum of usage.cost over .claude/factory/usage.jsonl, which holds the driver's workers (the
 * sources step included) and the manager's sessions. { total, records, byRole: { sources: 7.4, manager: 5.6 } }.
 */
export function runCost(root) {
  const byRole = {};
  let total = 0;
  let records = 0;
  for (const line of readSafe(join(root, FACTORY_DIR, 'usage.jsonl')).split(/\r?\n/)) {
    if (!line.trim()) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue; // A line that was cut off is not a record.
    }
    const cost = Number(record?.usage?.cost ?? 0);
    if (!Number.isFinite(cost)) continue;
    const role = String(record?.role ?? 'other');
    byRole[role] = (byRole[role] ?? 0) + cost;
    total += cost;
    records += 1;
  }
  return { total, records, byRole };
}

/** The stop text when the run has already cost its budget (a number of dollars), or '' (no budget means no limit). */
export function budgetProblem(root, budgetUsd) {
  const budget = Number(budgetUsd);
  if (!(budget > 0)) return '';
  const { total } = runCost(root);
  return total >= budget ? `Budget: this run has cost $${total.toFixed(2)}, which reaches its budget of $${budget.toFixed(2)} (budgetUsd). Nothing more was started. To go on, raise "budgetUsd" in .claude/orchestrator.json or start the script again with --budget <dollars>.` : '';
}

/** A warning once the run has cost 80 percent of its budget but not yet all of it, or ''. */
export function budgetWarning(root, budgetUsd) {
  const budget = Number(budgetUsd);
  if (!(budget > 0)) return '';
  const { total } = runCost(root);
  return total >= budget * 0.8 && total < budget ? `Warning: this run has cost $${total.toFixed(2)}, ${Math.floor((total / budget) * 100)}% of its budget of $${budget.toFixed(2)}.` : '';
}

/**
 * Where a run stands, from what is on disk (no model, nothing started): the buckets with the state of their handoff and their
 * verification evidence, the cost so far against the budget, the manager's sessions, the last activity and a stop report.
 */
export function runStatus(root, { now = Date.now(), run = spawnSync } = {}) {
  const dir = join(root, FACTORY_DIR);
  const idsIn = (sub) => (existsSync(join(dir, sub)) ? readdirSync(join(dir, sub)).filter((file) => file.endsWith('.md')).map((file) => file.slice(0, -3)) : []);
  const handoffs = new Set(idsIn('handoff'));
  const verified = new Set(idsIn('evidence').filter((id) => /Result: all passed/.test(readSafe(join(dir, 'evidence', `${id}.md`)))));
  // `finish` deletes the evidence of a finished run and keeps what it said here. An entry counts only for the same bucket
  // (id and name) still marked done, so a later plan that reuses the ids does not inherit it.
  const finished = readFinished(root);
  const buckets = parseBucketMap(readSafe(join(root, 'PLAN.md'))).map((bucket) => ({
    id: bucket.id,
    name: bucket.name,
    planDone: !bucket.pending,
    handoff: handoffs.has(safeId(bucket.id)),
    verified: verified.has(safeId(bucket.id)) || (!bucket.pending && finished.some((entry) => entry.id === bucket.id && entry.name === bucket.name)),
  }));
  let latest = null;
  const walk = (folder, depth) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) {
        if (depth < 2) walk(path, depth + 1);
      } else {
        const at = statSync(path).mtimeMs;
        if (!latest || at > latest.at) latest = { at, file: path.slice(dir.length + 1).replaceAll('\\', '/') };
      }
    }
  };
  if (existsSync(dir)) walk(dir, 0);
  let stop = null;
  const reportPath = join(dir, 'report.md');
  if (existsSync(reportPath)) {
    const text = readSafe(reportPath);
    stop = { reason: (/^Reason:\s*(.+)$/m.exec(text)?.[1] ?? text.split(/\r?\n/)[0]).slice(0, 300), secondsAgo: Math.round((now - statSync(reportPath).mtimeMs) / 1000) };
  }
  let budgetUsd = null;
  try {
    const config = JSON.parse(readSafe(join(root, '.claude', 'orchestrator.json')));
    budgetUsd = Number(config?.budgetUsd) > 0 ? Number(config.budgetUsd) : null;
  } catch {
    // No worker file, or one that is not JSON: no budget.
  }
  const sessions = existsSync(join(dir, 'manager')) ? readdirSync(join(dir, 'manager')).filter((file) => /^manager-\d+\.jsonl$/.test(file)).length : 0;
  const branch = (run('git', ['branch', '--show-current'], { cwd: root, encoding: 'utf8' }).stdout ?? '').trim();
  return { branch, buckets, cost: runCost(root), budgetUsd, sessions, latest: latest ? { file: latest.file, secondsAgo: Math.round((now - latest.at) / 1000) } : null, stop };
}

/** The buckets a finished run had verified, as `finish` recorded them; [] without a record. */
function readFinished(root) {
  try {
    const { verified } = JSON.parse(readSafe(join(root, FACTORY_DIR, 'finished.json')));
    return Array.isArray(verified) ? verified : [];
  } catch {
    return [];
  }
}

const ago = (seconds) =>(seconds < 90 ? `${seconds} s` : seconds < 5400 ? `${Math.round(seconds / 60)} min` : `${(seconds / 3600).toFixed(1)} h`);

/** The text of runStatus, for a person. */
export function explainStatus(status) {
  const done = status.buckets.filter((bucket) => bucket.verified).length;
  const lines = [`run status${status.branch ? ` (on branch ${status.branch})` : ''}`];
  if (status.buckets.length) {
    lines.push(`  buckets: ${done} of ${status.buckets.length} verified, ${status.buckets.filter((bucket) => bucket.handoff).length} with a handoff, ${status.buckets.filter((bucket) => bucket.planDone).length} marked done in PLAN.md`);
    for (const bucket of status.buckets) lines.push(`    ${bucket.id}  ${bucket.name}: handoff ${bucket.handoff ? 'yes' : 'no'}, verified ${bucket.verified ? 'yes' : 'no'}`);
  } else {
    lines.push('  buckets: none found (no PLAN.md bucket map)');
  }
  const parts = Object.entries(status.cost.byRole).map(([role, cost]) => `${role} $${cost.toFixed(2)}`).join(', ');
  lines.push(`  cost so far: $${status.cost.total.toFixed(2)}${parts ? ` (${parts})` : ''}${status.budgetUsd ? ` of a budget of $${status.budgetUsd.toFixed(2)}` : ' (no budget set)'}`);
  lines.push(`  manager sessions: ${status.sessions}`);
  lines.push(`  last activity: ${status.latest ? `${ago(status.latest.secondsAgo)} ago (${status.latest.file})` : 'none'}`);
  if (status.stop) lines.push(`  a stop report is there, written ${ago(status.stop.secondsAgo)} ago: ${status.stop.reason}`);
  return lines.join('\n');
}

const norm = (text) => String(text).replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * The check of a bucket's pull request text before it is opened: a Verification and a Known gaps section (and a Stack section
 * when `stack`), every `Decision:` line of the handoff in the text (the owner reads the pull request, not a local file), as many
 * images as the bucket has screenshots, and passing verification evidence. Returns { ok, problems, images, screenshots, decisions }.
 */
export function prCheck(root, { bucket, body, stack = false, handoffFile, shotsDir, evidenceFile, requireEvidence = true } = {}) {
  const text = String(body ?? '');
  const problems = [];
  if (!text.trim()) return { ok: false, problems: ['the pull request text is empty.'], images: 0, screenshots: 0, decisions: 0 };
  if (!/^#{1,6}\s+.*\bverification\b/im.test(text)) problems.push('the text has no Verification section.');
  if (!/^#{1,6}\s+.*\bknown gaps\b/im.test(text)) problems.push('the text has no Known gaps section.');
  if (stack && !/^#{1,6}\s+Stack\b/im.test(text) && !text.includes('<!-- factory-stack')) problems.push('the text has no Stack section (the pull requests of a run are one stack).');
  const decisions = decisionLines(readSafe(handoffFile ?? handoffPath(root, bucket))).map((line) => line.replace(/^- Decided by the run, not by the owner:\s*/, ''));
  const haystack = norm(text);
  const missing = decisions.filter((decision) => !haystack.includes(norm(decision).slice(0, 60)));
  if (missing.length) problems.push(`${missing.length} of ${decisions.length} Decision: line(s) of the handoff are not in the text (the owner reads the pull request, not a local file): ${missing.map((decision) => `"${decision.slice(0, 70)}"`).join('; ')}. node scripts/factory-guard.mjs decisions --bucket ${bucket} prints them as lines for Known gaps.`);
  // A difference from the design is a defect to fix, not something to record: a Decision line, or a line "flagged for the owner",
  // that says the build differs from the design means the bucket was not finished (round 5, arm 1: the Screener was built inside
  // the marketing page, and the pull request said "flagged for the owner").
  const recordedDifference = /flagged for the owner|duplicat\w*\s+(?:app\s+)?(?:name|header|nav\w*|toolbar|controls?)|(?:differs?|different) from the (?:design|reference|frame|image)|does not match the (?:design|reference|frame|image)|instead of the (?:design|reference|frame)/i;
  const recorded = [...decisions, ...text.split(/\r?\n/).filter((line) => /flagged for the owner/i.test(line))].filter((line) => recordedDifference.test(line));
  if (recorded.length) problems.push(`${recorded.length} line(s) record a difference from the design as a Decision or a known gap: ${[...new Set(recorded)].map((line) => `"${line.slice(0, 80)}"`).join('; ')}. A visible difference from a reference image is a defect: have a builder fix it, then write the text again. A Decision answers a question the plan left open.`);
  const dir = shotsDir ?? join(root, FACTORY_DIR, 'shots', safeId(bucket));
  const screenshots = existsSync(dir) ? readdirSync(dir).filter((file) => /\.png$/i.test(file)).length : 0;
  const images = (text.match(/!\[[^\]]*\]\([^)]+\)/g) ?? []).length + (text.match(/<img\b/gi) ?? []).length;
  if (screenshots > 0 && images < screenshots) problems.push(`the bucket has ${screenshots} screenshot(s) but the text shows ${images} image(s): publish them with node scripts/e2e-shots.mjs publish (the push of the images-only factory-screenshots branch is part of the run) and put its Markdown in the text.`);
  if (requireEvidence) {
    const file = evidenceFile ?? join(root, FACTORY_DIR, 'evidence', `${safeId(bucket)}.md`);
    if (!/Result: all passed/.test(readSafe(file))) problems.push(`there is no passing verification evidence for the bucket (${file}): run node scripts/factory-guard.mjs verify --bucket ${bucket} first.`);
  }
  return { ok: problems.length === 0, problems, images, screenshots, decisions: decisions.length };
}

/** PLAN.md with every bucket of the map whose status starts with "done" set back to "pending"; `reset` lists their ids. */
export function markBucketsPending(planText) {
  const parts = String(planText).split(/(\r?\n)/);
  const reset = [];
  let inMap = false;
  for (let index = 0; index < parts.length; index += 2) {
    const line = parts[index];
    if (/^##\s+Bucket map\s*$/i.test(line.trim())) inMap = true;
    else if (inMap && /^#{1,6}\s/.test(line.trim())) inMap = false;
    if (!inMap || !line.trim().startsWith('|')) continue;
    const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim());
    if (cells.length < 4 || cells[0] === '#' || /^:?-+:?$/.test(cells[0]) || cells[1].startsWith('<')) continue;
    if (!/^done\b/i.test(cells[cells.length - 1])) continue;
    parts[index] = line.replace(/\|[^|]*\|(\s*)$/, '| pending |$1');
    reset.push(cells[0]);
  }
  return { text: parts.join(''), reset };
}

/**
 * Starts a run over, safely: the run's state folder (.claude/factory) is moved next to the project as evidence (never deleted),
 * the done marks of the bucket map in PLAN.md go back to pending, and the LOCAL branches factory/<prefix>-* are deleted. It
 * touches no remote branch and no pull request, refuses while a tracked file has changes or while one of those branches is
 * checked out, and without `apply` only says what it would do. Returns { ok, problems, actions, applied }.
 */
export function resetRun(root, { prefix, apply = false, archiveDir, now = new Date(), run = spawnSync } = {}) {
  const git = (args) => run('git', args, { cwd: root, encoding: 'utf8' });
  const problems = [];
  const actions = [];
  if (!prefix || !/^[a-z0-9][a-z0-9-]*$/.test(prefix)) return { ok: false, problems: ['reset-run needs --prefix <run prefix>: lower-case letters, digits and dashes (the branches are factory/<prefix>-<bucket>-<name>).'], actions, applied: false };
  const dirty = (git(['status', '--porcelain']).stdout ?? '').split(/\r?\n/).filter((line) => line && !line.startsWith('??') && !line.slice(3).replaceAll('\\', '/').startsWith('.claude/factory/'));
  if (dirty.length) problems.push(`a tracked file has changes (${dirty.slice(0, 3).map((line) => line.slice(3)).join(', ')}): commit or restore them first.`);
  const current = (git(['branch', '--show-current']).stdout ?? '').trim();
  const branches = (git(['for-each-ref', '--format=%(refname:short)', `refs/heads/factory/${prefix}-*`]).stdout ?? '').split(/\r?\n/).filter(Boolean);
  if (current && branches.includes(current)) problems.push(`branch ${current} is one of the run's branches and is checked out: switch to the start branch first.`);
  const factory = join(root, FACTORY_DIR);
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const target = archiveDir ?? join(dirname(root), `${basename(root)}-run-evidence-${stamp}`);
  if (existsSync(factory)) {
    if (existsSync(target)) problems.push(`${target} already exists: the run's state is not moved over it.`);
    actions.push(`move ${factory} to ${target} (the state of the run stays as evidence)`);
  }
  const planPath = join(root, 'PLAN.md');
  const marked = existsSync(planPath) ? markBucketsPending(readSafe(planPath)) : { text: '', reset: [] };
  if (marked.reset.length) actions.push(`set buckets ${marked.reset.join(', ')} of the bucket map in PLAN.md back to pending`);
  for (const branch of branches) actions.push(`delete the local branch ${branch} (remote branches and pull requests are left alone)`);
  if (!actions.length) actions.push('nothing to do');
  if (problems.length || !apply) return { ok: problems.length === 0, problems, actions, applied: false };
  if (existsSync(factory)) {
    try {
      renameSync(factory, target);
    } catch {
      cpSync(factory, target, { recursive: true });
      rmSync(factory, { recursive: true, force: true });
    }
  }
  if (marked.reset.length) writeFileSync(planPath, marked.text);
  for (const branch of branches) {
    const result = git(['branch', '-D', branch]);
    if (result.status !== 0) problems.push(`could not delete ${branch}: ${(result.stderr ?? '').trim()}`);
  }
  return { ok: problems.length === 0, problems, actions, applied: true };
}

/**
 * The design inputs of a run that exist in the project, and whether git tracks them: the saved design values (design/sources,
 * design/figma-spec.json) and the folders the plan names on `Design:` lines (the reference pictures). They are build inputs of
 * the factory, needed while it builds and reviews and not after, and in a product repository they are noise (the saved sources of
 * one run were 75 files; with the reference pictures, 154 files and 5 MB, most of that repository). Reads only; changes nothing.
 * Returns [{ path, files, bytes, tracked, ignored }] (files and bytes count the tracked files).
 */
export function designFiles(root, { run = spawnSync } = {}) {
  const git = (args) => run('git', args, { cwd: root, encoding: 'utf8' });
  const named = [...readSafe(join(root, 'PLAN.md')).matchAll(/^[ \t]*(?:[-*][ \t]+)?Design:[ \t]*(.+)$/gim)]
    .flatMap((match) => parseDesignLine(`- Design: ${match[1]}`)?.dirs ?? [])
    .map((folder) => folder.split(/\s/)[0].replace(/\/+$/, ''));
  const candidates = [...new Set(['design/sources', 'design/figma-spec.json', ...named])];
  const tracked = (git(['ls-files', '--', ...candidates]).stdout ?? '').split(/\r?\n/).filter(Boolean);
  const found = [];
  for (const path of candidates) {
    const mine = tracked.filter((file) => file === path || file.startsWith(`${path}/`));
    if (!mine.length && !existsSync(join(root, path))) continue;
    let bytes = 0;
    for (const file of mine) {
      try {
        bytes += statSync(join(root, file)).size;
      } catch {
        // A tracked file that is missing from the tree adds nothing.
      }
    }
    found.push({ path, files: mine.length, bytes, tracked: mine.length > 0, ignored: git(['check-ignore', '-q', path]).status === 0 });
  }
  return found;
}

/** The text of designFiles, for a person. */
export function explainDesignFiles(list) {
  const tracked = list.filter((item) => item.tracked);
  if (!tracked.length) return list.length ? 'design inputs: none is tracked in git (they stay out of the repository).' : 'design inputs: none found.';
  const size = (bytes) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`);
  return [
    'design inputs tracked in git (build inputs of the factory, not part of the product):',
    ...tracked.map((item) => `  ${item.path}: ${item.files} file(s), ${size(item.bytes)}`),
    '  They are needed while a run builds and reviews and not after it. To keep them out of the repository: `git rm -r --cached <path>` (the files stay on disk) and add the path to .gitignore, or delete them once the pull requests are merged. Nothing was changed.',
  ].join('\n');
}

/** Where the exporter of reference images lists the files it created, one path per line, for cleanRunFiles. */
export const EXPORTED_IMAGES = '.claude/factory/exported-images.txt';

/** The file name the exporter gives a reference image (<device>-<width>-<theme>.png, maybe with a state before it). */
const EXPORTED_NAME = /(^|\/)([\w-]+-)?(mobile|tablet|web|desktop)-\d+-(light|dark)\.png$/i;

/**
 * Deletes what a finished run left on disk: the reference images the kit exported, the saved design values and the run's
 * screenshots. Only files git does not track are touched, and in a `Design:` folder only the images the kit exported itself, so
 * an image the owner put there stays. A plan with a pending bucket is not finished, and keeps everything.
 * Returns { kept: reason } or { removed: number of files }.
 */
export function cleanRunFiles(root, { run = spawnSync } = {}) {
  if (/^\|.*\|[ \t]*pending\b[^|\n]*\|[ \t]*$/im.test(readSafe(join(root, 'PLAN.md')))) return { kept: 'the plan has buckets that are still pending' };
  const listed = run('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (listed.status !== 0) return { kept: 'git could not list the tracked files' };
  const tracked = new Set(listed.stdout.split('\0').filter(Boolean));
  const filesUnder = (path) => {
    if (!existsSync(join(root, path))) return [];
    if (!statSync(join(root, path)).isDirectory()) return [path];
    return readdirSync(join(root, path)).flatMap((name) => filesUnder(`${path}/${name}`));
  };
  const exported = readSafe(join(root, EXPORTED_IMAGES)).split(/\r?\n/).filter((path) => path.startsWith('design/') && !path.split('/').includes('..'));
  // An image that reached a Design folder without the exporter (an interactive run, an older kit) is not in the list. The exporter's
  // own file names (<device>-<width>-<theme>.png) still identify it, so it is swept too, unless the owner chose to commit design files.
  let commitDesign = false;
  try {
    commitDesign = Boolean(JSON.parse(readSafe(join(root, '.claude', 'orchestrator.json'))).commitDesignSources);
  } catch {
    // No orchestrator file, or one that does not parse: the default applies.
  }
  const exporterNamed = commitDesign ? [] : filesUnder('design').filter((path) => EXPORTED_NAME.test(path));
  // Run leftovers in .claude/factory that nothing reads once the pull requests exist: the raw Figma export (tens of MB), the
  // evidence of the checks, the backup of an earlier plan, what workers were given or produced on the way, draft pull request
  // bodies and old stop reports. handoff/, driver-state.json and the pull request texts (pr-<id>.md) stay: a re-run that updates
  // the pull requests reads the texts again.
  const factoryDir = join(root, '.claude', 'factory');
  const leftovers = existsSync(factoryDir) ? readdirSync(factoryDir).filter((name) => RUN_LEFTOVER.test(name)) : [];
  const candidates = new Set([
    ...exported,
    ...exporterNamed,
    ...['design/sources', 'design/figma-spec.json', '.claude/factory/shots', 'e2e-out'].flatMap(filesUnder),
    ...leftovers.flatMap((name) => filesUnder(`.claude/factory/${name}`)),
  ]);
  // A bucket's screenshots that were never published (a hook or the network stopped it) are the only copy: they stay.
  const shotsDir = '.claude/factory/shots';
  const unpublished = existsSync(join(root, 'scripts', 'e2e-shots.mjs')) && existsSync(join(root, shotsDir))
    ? readdirSync(join(root, shotsDir))
        .map((id) => `${shotsDir}/${id}`)
        .filter((folder) => !existsSync(join(root, folder, '.published')))
        .flatMap(filesUnder)
        .filter((path) => /\.png$/i.test(path))
    : [];
  for (const path of unpublished) candidates.delete(path);
  let removed = 0;
  const folders = new Set();
  for (const path of candidates) {
    if (tracked.has(path) || !existsSync(join(root, path))) continue;
    rmSync(join(root, path), { force: true });
    removed += 1;
    for (let folder = dirname(path); folder !== '.'; folder = dirname(folder)) folders.add(folder);
  }
  // Deepest first, so a folder that only held emptied folders goes too.
  for (const folder of [...folders].sort((a, b) => b.length - a.length)) {
    const full = join(root, folder);
    if (existsSync(full) && !readdirSync(full).length) rmSync(full, { recursive: true });
  }
  rmSync(join(root, EXPORTED_IMAGES), { force: true });
  // A leftover folder that held no file at all was not reached by the loop above.
  for (const name of [...leftovers, 'shots']) removeEmptyFolders(join(factoryDir, name));
  return unpublished.length ? { removed, unpublished: unpublished.length } : { removed };
}

const RUN_LEFTOVER = /^(figma-raw\.json|evidence|other-plan-sources|other-plan-backup.*|prompts|clean|crawl|refs|shots-dark|shots-design|shots-md-.*\.md|pr-body-.*\.md|report\.(stale|recovered)\.md)$/;

/** Removes `path` and the folders in it when nothing but empty folders is there. */
function removeEmptyFolders(path) {
  if (!existsSync(path) || !statSync(path).isDirectory()) return;
  for (const name of readdirSync(path)) removeEmptyFolders(join(path, name));
  if (!readdirSync(path).length) rmSync(path, { recursive: true });
}

const oneLine = (text) => String(text).replace(/\s*[\r\n]+\s*/g, ' ').trim();

/**
 * One line in .claude/factory/run-log.txt, in the format the script driver writes ([HH:MM:SS] text), so an interactive run leaves
 * the same trail for `status` and for whoever looks at the folder later. Never throws: a log must not stop a run.
 */
export function logRun(root, line) {
  try {
    const now = new Date();
    const two = (value) => String(value).padStart(2, '0');
    mkdirSync(join(root, FACTORY_DIR), { recursive: true });
    appendFileSync(join(root, FACTORY_DIR, 'run-log.txt'), `[${two(now.getHours())}:${two(now.getMinutes())}:${two(now.getSeconds())}] ${line}\n`);
  } catch {
    // No log, no harm.
  }
}

/**
 * The last step of a finished run, for any manager (the interactive skill included): deletes the run's leftovers, removes a run lock
 * whose process is gone and reports what is still uncommitted. Nothing is deleted in `local` mode (the files are the only copy of the
 * result) or while a bucket is pending. Returns { ok, text }; ok is false when something is left that the run should not have left.
 */
export function finishRun(root, { run = spawnSync, env = process.env } = {}) {
  let mode = 'off';
  try {
    mode = loadWorkflowConfig(root, env).controls['factory.mode'].value;
  } catch {
    // No readable workflow config: the safe default keeps the files.
  }
  if (mode === 'local') return { ok: true, text: 'finish: local mode, the run files are the only copy of the result and were kept.' };
  // Both read before the cleanup deletes the evidence and the draft PR bodies.
  const gaps = openGaps(root);
  const verified = runStatus(root, { run }).buckets.filter((bucket) => bucket.verified).map(({ id, name }) => ({ id, name }));
  const cleaned = cleanRunFiles(root, { run });
  if (cleaned.kept) return { ok: true, text: `finish: nothing was deleted: ${cleaned.kept}.` };
  const lines = [`finish: deleted ${cleaned.removed} file(s) the run had left on disk.`];
  if (cleaned.unpublished) lines.push(`finish: warning: kept ${cleaned.unpublished} screenshot(s) in .claude/factory/shots that were never published. Publish them (node scripts/e2e-shots.mjs publish) and run finish again.`);
  const factoryDir = join(root, FACTORY_DIR);
  if (existsSync(factoryDir)) {
    writeFileSync(join(factoryDir, 'finished.json'), `${JSON.stringify({ verified }, null, 2)}\n`);
    // Every bucket is done, so a stop report left from an earlier pause is history: `status` must not show it as a stop.
    if (existsSync(join(factoryDir, 'report.md'))) {
      rmSync(join(factoryDir, 'report.md'), { force: true });
      lines.push('finish: removed an old stop report.');
    }
  }
  const lock = join(root, '.claude', 'factory', 'run.lock');
  try {
    const pid = JSON.parse(readSafe(lock)).pid;
    let alive = false;
    try {
      process.kill(pid, 0);
      alive = true;
    } catch {
      // Not running.
    }
    if (pid && !alive) {
      rmSync(lock, { force: true });
      lines.push('finish: removed a run lock whose process is gone.');
    }
  } catch {
    // No lock, or one nobody can read.
  }
  if (gaps.length) {
    lines.push(`finish: ${gaps.length} open gap(s) for the owner:`, ...gaps.slice(0, 20).map((gap) => `  - ${gap}`));
    if (gaps.length > 20) lines.push(`  and ${gaps.length - 20} more, under Known gaps in the pull requests.`);
  }
  const status = run('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' });
  const left = status.status === 0 ? status.stdout.split(/\r?\n/).filter(Boolean) : [];
  if (left.length) {
    lines.push(`finish: ${left.length} change(s) are still uncommitted or untracked, the run should not leave them:`, ...left.slice(0, 20).map((line) => `  ${line}`));
    return { ok: false, text: lines.join('\n') };
  }
  lines.push('finish: the working tree is clean.');
  return { ok: true, text: lines.join('\n') };
}

/**
 * What a finished run leaves for the owner: the "Known gaps" bullets of the PR texts (.claude/factory/pr-*.md) and the project
 * commands that already failed before the run (baseline.json), each once.
 */
function openGaps(root) {
  const factoryDir = join(root, FACTORY_DIR);
  const gaps = new Set();
  let names = [];
  try {
    names = readdirSync(factoryDir).filter((name) => /^pr-.*\.md$/.test(name)).sort();
  } catch {
    // No factory folder: nothing was recorded.
  }
  for (const name of names) {
    let inside = false;
    for (const line of readSafe(join(factoryDir, name)).split(/\r?\n/)) {
      if (/^#{1,6}\s/.test(line)) inside = /^#{2,4}\s+Known gaps/i.test(line);
      else if (inside && /^[-*]\s+/.test(line) && !/^[-*]\s+None(?: known)?\.?\s*$/i.test(line)) gaps.add(line.replace(/^[-*]\s+/, '').trim());
    }
  }
  try {
    for (const [name, result] of Object.entries(JSON.parse(readSafe(join(factoryDir, 'baseline.json'))).commands ?? {})) {
      if (result.exit !== 0) gaps.add(`${name} was already failing before the run (${result.command})`);
    }
  } catch {
    // No readable baseline.
  }
  return [...gaps];
}

const safeId = (id) => String(id).replace(/[^\w.-]+/g, '-');

/**
 * The e2e command with a cap on Playwright's parallel workers (each worker is a browser with about ten processes; without a cap
 * it starts half the machine's cores, next to a build, a database and a model server). Only a `playwright test` command, or an
 * npm script that is one, is touched; a command that already says --workers is left alone.
 */
export function capWorkers(command, root, workers) {
  if (!workers || /--workers\b/.test(command)) return command;
  const run = command.match(/^(npm|pnpm|yarn|bun)\s+(?:run\s+)?([\w:-]+)\s*$/);
  let script = command;
  if (run) {
    try {
      script = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts?.[run[2]] ?? '';
    } catch {
      script = '';
    }
  }
  if (!/\bplaywright\s+test\b/.test(script)) return command;
  return `${command}${run?.[1] === 'npm' ? ' --' : ''} --workers=${workers}`;
}

/** `limits.e2eWorkers` of .claude/orchestrator.json; without it, fitted to the free memory. */
function e2eWorkerCap(root, freeBytes) {
  try {
    const set = JSON.parse(readFileSync(join(root, '.claude', 'orchestrator.json'), 'utf8')).limits?.e2eWorkers;
    if (set !== undefined && set !== null) return set;
  } catch {
    // No settings file: decide from the memory.
  }
  return workersForMemory(freeBytes);
}

/** One browser worker for each free gigabyte, less one kept for the build and the test server: from 2 to 8. */
export function workersForMemory(freeBytes) {
  return Math.min(8, Math.max(2, Math.floor(freeBytes / 2 ** 30) - 1));
}

/**
 * The verification of one bucket in one call: the handoff check, every project command of AGENTS.md (lint, type check, test,
 * build) and, with `e2e`, the e2e command. A command that failed at the baseline and fails again is pre-existing and does not
 * fail the verification. The result is kept as evidence in .claude/factory/evidence/<id>.md, so a claim that a bucket was
 * verified can be checked against what really ran. After a passing e2e run the screenshots of e2e-out/ are copied to
 * .claude/factory/shots/<id>/ (the old ones were removed before the run, so a stale picture cannot pass for a new one).
 */
export function verifyBucket(root, bucket, { e2e = false, run = defaultRun, timeoutMs = 600000, e2eTimeoutMs = 7200000, freeBytes = freemem() } = {}) {
  let agents = '';
  try {
    agents = readFileSync(join(root, 'AGENTS.md'), 'utf8');
  } catch {
    // No AGENTS.md: no command to run (and an e2e request is reported below).
  }
  let baseline = {};
  try {
    baseline = JSON.parse(readFileSync(join(root, FACTORY_DIR, 'baseline.json'), 'utf8')).commands ?? {};
  } catch {
    // No baseline: every failure counts.
  }
  let handoffText = null;
  try {
    handoffText = readFileSync(handoffPath(root, bucket), 'utf8');
  } catch {
    // Missing handoff: a problem below.
  }
  const handoff = handoffText === null ? [`no handoff file for bucket ${bucket} (expected ${handoffPath(root, bucket)}).`] : handoffProblems(handoffText);
  const results = [];
  const record = (name, command, limit = timeoutMs, { whole = false } = {}) => {
    const result = run(command, { cwd: root, timeoutMs: limit });
    const timedOut = result.error?.code === 'ETIMEDOUT' ? Math.round(limit / 60000) : null;
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trimEnd();
    const exit = result.status ?? 1;
    const machine = machineError(exit, output);
    const missing = missingProgram(command, exit, output);
    const expected = exit !== 0 && !machine && !missing && !timedOut && expectedToFail(agents, { name, command });
    const preExisting = expected || (exit !== 0 && !machine && !missing && failedAtBaseline(baseline[name]));
    return { name, command, exit, tail: whole ? output.slice(0, 8000) : output.split(/\r?\n/).slice(-12).join('\n').slice(-1500), preExisting, ...(expected ? { expected } : {}),...(machine ? { machine } : {}), ...(missing ? { missing } : {}), ...(timedOut ? { timedOut } : {}) };
  };
  const stopHere = () => {
    const { ok, evidence } = writeEvidence(root, bucket, { handoff, results, e2e, shots: 0 });
    return { ok, results, handoffProblems: handoff, sourceProblems: [], evidence, shots: e2e ? 0 : null };
  };
  // New packages are looked at before anything runs them (the script comes with the check.security-scan option).
  if (existsSync(join(root, 'scripts', 'security-changes.mjs')) && loadWorkflowConfig(root).controls['factory.security'].value !== 'off') {
    const packages = record('new packages', 'node scripts/security-changes.mjs', timeoutMs, { whole: true });
    const onlyReported = packages.exit === 1 && loadWorkflowConfig(root).controls['factory.security'].value === 'report';
    results.push({ ...packages, preExisting: onlyReported });
    if (packages.exit !== 0 && !onlyReported) return stopHere();
  }
  // The same for secrets (the script comes with the check.secret-scan option).
  if (existsSync(join(root, 'scripts', 'security-secrets.mjs'))) {
    const secrets = record('new secrets', 'node scripts/security-secrets.mjs', timeoutMs, { whole: true });
    results.push({ ...secrets, preExisting: false });
    if (secrets.exit !== 0) return stopHere();
  }
  // The same for dangerous code (check.code-scan). It fails once for a rule in a file; what is still there after that is the reviewer's.
  if (existsSync(join(root, 'scripts', 'security-code.mjs'))) {
    const code = record('new code', 'node scripts/security-code.mjs --ask-once', timeoutMs, { whole: true });
    results.push({ ...code, preExisting: false });
    if (code.exit !== 0) return stopHere();
  }
  // What the tests need running (a database) is started first, as the script driver does: starting is safe to repeat, and a
  // stack a worker stopped would otherwise fail the checks for a reason that has nothing to do with the code.
  for (const command of serviceCommands(agents)) {
    const started = record('services', command);
    if (started.exit !== 0) results.push({ ...started, preExisting: false });
  }
  // A test that fails once and passes when run again is flaky: it does not cost a fix round, and is reported as flaky so that
  // nobody takes it for a clean pass. Only tests are run again; lint and type checks give the same answer twice.
  for (const { name, command } of projectChecks(root, agents)) {
    const first = record(name, command);
    const again = first.exit !== 0 && !first.preExisting && /test/i.test(name) ? record(name, command) : null;
    results.push(again?.exit === 0 ? { ...again, flaky: { exit: first.exit, tail: first.tail } } : (again ?? first));
  }
  let shots = 0;
  if (e2e) {
    const command = e2eCommand(agents);
    const outDir = join(root, 'e2e-out');
    if (!command) {
      results.push({ name: 'e2e', command: '(none)', exit: 1, tail: 'AGENTS.md has no line of the Commands block ending with "# e2e".', preExisting: false });
    } else {
      const runE2e = () => {
        if (existsSync(outDir)) for (const file of readdirSync(outDir)) if (/\.png$/i.test(file)) rmSync(join(outDir, file), { force: true });
        return record('e2e', capWorkers(command, root, e2eWorkerCap(root, freeBytes)), e2eTimeoutMs);
      };
      let result = runE2e();
      // A test server that died with the machine (too many open files) says nothing about the code: run it once more.
      if (result.machine) {
        const again = runE2e();
        result = again.exit === 0 ? { ...again, flaky: { exit: result.exit, tail: result.tail } } : { ...again, retried: true };
      }
      results.push(result);
      if (result.exit === 0 && existsSync(outDir)) {
        const target = join(root, FACTORY_DIR, 'shots', safeId(bucket));
        mkdirSync(target, { recursive: true });
        const pngs = readdirSync(outDir).filter((file) => /\.png$/i.test(file));
        // An earlier attempt's images, and its "published" mark, do not describe this run.
        for (const file of readdirSync(target)) if (/\.png$|^\.published$/i.test(file)) rmSync(join(target, file), { force: true });
        for (const file of pngs) {
          copyFileSync(join(outDir, file), join(target, file));
          shots += 1;
        }
        const copied = copiedScreenshots(outDir, pngs);
        if (copied.length) results.push({ name: 'screenshots', command: '(compare the files)', exit: 1, tail: copied.join('\n'), preExisting: false });
      }
    }
  }
  const sourceProblems = unsavedSources(root);
  const { ok, evidence } = writeEvidence(root, bucket, { handoff, results, sourceProblems, e2e, shots });
  return { ok, results, handoffProblems: handoff, sourceProblems, evidence, shots: e2e ? shots : null };
}

/**
 * Writes .claude/factory/evidence/<id>.md from the results of a verification and says whether it passed. The guard's `verify`
 * command and the driver (which runs the same checks itself while it assesses a bucket) both use it, so a reviewer always finds
 * the record of what really ran and never has to say "cannot verify" because the builder did not call the guard.
 * `results` are { name, command, exit, tail, preExisting }. A failed run is recorded as "NOT passed".
 */
export function writeEvidence(root, bucket, { handoff = [], results = [], sourceProblems = [], e2e = false, shots = 0, by = 'factory-guard.mjs verify' } = {}) {
  const failing = results.filter((result) => result.exit !== 0 && !result.preExisting);
  const ok = handoff.length === 0 && failing.length === 0 && sourceProblems.length === 0;
  const evidence = join(root, FACTORY_DIR, 'evidence', `${safeId(bucket)}.md`);
  const text = [
    `# Verification of bucket ${bucket}`,
    '',
    `Recorded ${new Date().toISOString()} by ${by}. Result: ${ok ? 'all passed' : 'NOT passed'}.`,
    '',
    `Handoff: ${handoff.length ? handoff.join(' ') : 'complete and done'}`,
    ...(sourceProblems.length ? ['', `Design sources: ${sourceProblems.join(' ')}`] : []),
    '',
    ...results.flatMap((result) => [`## ${result.name}: ${result.flaky ? `FLAKY: failed (exit ${result.flaky.exit}), then passed on a second run` : result.exit === 0 ? 'passes' : result.expected ? `fails (exit ${result.exit}), as AGENTS.md expects for now` : result.preExisting ? `fails (exit ${result.exit}), as it did before the run` :`FAILS (exit ${result.exit}${result.retried ? ', tried twice' : ''})${result.machine ? `: it ran out of a system resource (${result.machine}) before it could judge the code; find what uses it up (the machine, or what the check serves or watches), then verify again` : ''}${result.missing ? `: the program \`${result.missing}\` was not found, so the check never ran. This is the setup of this shell, not the code: do not give it to a builder; put \`${result.missing}\` on PATH, then verify again` : ''}${result.timedOut ? `: stopped at the time limit of ${result.timedOut} minutes, before it finished` : ''}`}`, '', `Command: \`${result.command}\``, '', '```', result.tail, '```', '', ...(result.flaky ? ['The failed first run:', '', '```', result.flaky.tail, '```', ''] : [])]),
    ...(e2e ? [`Screenshots copied to .claude/factory/shots/${safeId(bucket)}/: ${shots}`, ''] : []),
  ].join('\n');
  try {
    mkdirSync(dirname(evidence), { recursive: true });
    // Removed first: if the write fails, pr-check finds no evidence rather than an older run's "all passed".
    rmSync(evidence, { force: true });
    writeFileSync(evidence, text);
  } catch {
    // Not writable: the result is still printed.
  }
  return { ok, evidence };
}

/**
 * Notes about two repository settings of a GitHub project, read with `gh api` (nothing is changed):
 * - a release workflow that opens a pull request fails with "GitHub Actions is not permitted to create or approve pull requests"
 *   when the setting is off (round 5: the version was bumped, the release branch pushed, and no pull request opened);
 * - merged branches are not deleted: neither the repository setting nor a workflow of the project does it, so they pile up, and the
 *   next layer of a stack keeps a dead base.
 * `ask(program, args)` runs a command and returns { status, stdout }. An answer that cannot be read adds no note.
 */
export function githubSettingNotes(root, ask) {
  const notes = [];
  const workflows = join(root, '.github', 'workflows');
  let texts = [];
  try {
    texts = readdirSync(workflows).filter((file) => /\.ya?ml$/i.test(file)).map((file) => ({ file, text: readFileSync(join(workflows, file), 'utf8') }));
  } catch {
    // No workflows folder.
  }
  if (texts.some((item) => /gh pr create|create-pull-request/.test(item.text))) {
    const permissions = ask('gh', ['api', 'repos/{owner}/{repo}/actions/permissions/workflow']);
    let allowed = null;
    try {
      allowed = JSON.parse(permissions.stdout).can_approve_pull_request_reviews;
    } catch {
      allowed = null;
    }
    if (permissions.status === 0 && allowed === false) {
      notes.push('GitHub Actions is not allowed to create pull requests in this repository, and a workflow of the project opens one (the release workflow): it will bump the version and then fail to open its pull request. To allow it: gh api -X PUT repos/{owner}/{repo}/actions/permissions/workflow -f default_workflow_permissions=read -F can_approve_pull_request_reviews=true (or Settings, Actions, General, "Allow GitHub Actions to create and approve pull requests").');
    }
  }
  const repository = ask('gh', ['api', 'repos/{owner}/{repo}', '--jq', '.delete_branch_on_merge']);
  if (repository.status === 0 && String(repository.stdout).trim() === 'false' && !texts.some((item) => /git\/refs\/heads|delete-branch|delete_branch/i.test(item.text))) {
    notes.push('Merged branches are not deleted in this repository (neither the setting "Automatically delete head branches" nor a workflow does it): they pile up, and the next layer of a stack keeps a dead base. To switch the setting on: gh repo edit --delete-branch-on-merge. The kit also has a workflow for it (option workflow.delete-merged-branch).');
  }
  return notes;
}

/** The steps of a bucket in the driver's state, in order. */
export const BUCKET_STEPS = ['build', 'verify', 'review', 'commit', 'done'];

/**
 * Sets the step of one bucket in .claude/factory/driver-state.json (the driver's own file, not the guard's state.json) and logs
 * the change, with the reason, in .claude/factory/interventions.md. It is the one allowed way to send a bucket back (for
 * example to `verify`, so the end-to-end test runs again and the screenshots are collected anew); nobody edits the JSON by hand.
 * Only the step changes. Run it while the driver is not running: the driver rewrites its state file after every step.
 */
export function setStep(root, bucket, step, reason, { now = () => new Date() } = {}) {
  const problems = [];
  if (!bucket) problems.push('--bucket <id> is needed.');
  if (!BUCKET_STEPS.includes(step)) problems.push(`--step must be one of ${BUCKET_STEPS.join(', ')}.`);
  if (!String(reason ?? '').trim()) problems.push('--reason "<why>" is needed: the change is logged with it.');
  if (problems.length) return { ok: false, problems };
  const file = join(root, FACTORY_DIR, 'driver-state.json');
  let state;
  try {
    state = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return { ok: false, problems: [`${file} cannot be read: there is no run state to change.`] };
  }
  const entry = state.buckets?.[bucket];
  if (!entry) return { ok: false, problems: [`there is no bucket ${bucket} in ${file}.`] };
  const from = entry.step;
  entry.step = step;
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
  const log = join(root, FACTORY_DIR, 'interventions.md');
  let before = '';
  try {
    before = readFileSync(log, 'utf8');
  } catch {
    before = '# Manual interventions in this run\n\nEach line is a change a person or the supervisor made on purpose.\n\n';
  }
  mkdirSync(dirname(log), { recursive: true });
  writeFileSync(log, `${before}- ${now().toISOString()} bucket ${bucket}: step ${from} -> ${step}. Reason: ${String(reason).trim()}\n`);
  return { ok: true, from, to: step, log };
}

function explainPreflight(result) {
  const lines = [`factory preflight: ${result.ok ? 'ok' : 'not ready'}`];
  lines.push(`  mode ${result.mode}, layout ${result.prLayout}, host ${result.host ?? 'n/a'}, push ${result.pushConfirm}, CI fix attempts ${result.ciFixAttempts}`);
  if (result.branch) lines.push(`  on branch ${result.branch} (default branch ${result.defaultBranch})`);
  if (result.buckets.length) lines.push(`  to build: ${result.buckets.map((bucket) => `${bucket.id} ${bucket.name}`).join('; ')}`);
  for (const problem of result.problems) lines.push(`problem: ${problem}`);
  for (const note of result.notes) lines.push(`note: ${note}`);
  return lines.join('\n');
}

// ---- The stack of pull requests ---------------------------------------------------------------------------------

const STACK_START = '<!-- factory-stack:start -->';
const STACK_END = '<!-- factory-stack:end -->';
const STACK_DOCS = 'https://docs.github.com/en/pull-requests/reference/stacked-pull-requests';

/** The Stack section of a pull request body: every layer with its number, this one marked, and the merge order. */
export function stackSection(layers, index) {
  const order = layers.map((layer) => `#${layer.number}`).join(', then ');
  const rows = layers.map((layer, position) => `| ${position + 1} | #${layer.number} ${layer.title}${position === index ? ' (this pull request)' : ''} |`);
  return [
    STACK_START,
    '## Stack',
    '',
    `This pull request is layer ${index + 1} of ${layers.length} of one stack. The layers build on each other, so merge them from the bottom up: ${order}. The first layer targets the default branch and each other layer targets the branch of the layer below it, so merging from the bottom up brings everything into the default branch (delete each branch after its merge, and GitHub retargets the next layer). How GitHub shows and merges a stack: ${STACK_DOCS}`,
    '',
    '| Layer | Pull request |',
    '|---|---|',
    ...rows,
    STACK_END,
  ].join('\n');
}

/** The body with its Stack section replaced, or added at the end when it has none. */
export function withStackSection(body, section) {
  const text = String(body ?? '').replace(/\r\n/g, '\n');
  const pattern = new RegExp(`${STACK_START}[\\s\\S]*?${STACK_END}`);
  return pattern.test(text) ? text.replace(pattern, section) : `${text.replace(/\s+$/, '')}\n\n${section}\n`;
}

/**
 * Links the branches into a GitHub stack and reads the result back from GitHub: every pull request must say it belongs to
 * one and the same stack. Chained base branches alone are not a stack, and neither is an exit code. One retry.
 * Returns `{ linked: true, stack }` or `{ linked: false, why }`.
 */
export function linkAndVerify({ host, start, branches, numbers }) {
  let why = '';
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const link = host(['stack', 'link', '--base', start, ...branches]);
    const stacks = numbers.map((number) => {
      const read = host(['api', `repos/{owner}/{repo}/pulls/${number}`, '--jq', '.stack.number']);
      const value = String(read.stdout ?? '').trim();
      return read.status === 0 && /^\d+$/.test(value) ? Number(value) : null;
    });
    if (stacks.every((value) => value !== null) && new Set(stacks).size === 1) return { linked: true, stack: stacks[0] };
    const outside = numbers.filter((number, index) => stacks[index] === null || stacks[index] !== stacks.find((value) => value !== null));
    why = link.status === 0
      ? `GitHub does not show them in one stack after gh stack link (${outside.map((number) => `#${number}`).join(', ')})`
      // gh says what it is doing first and why it failed last, so the first line alone explains nothing.
      : `gh stack link failed (${`${link.stderr ?? ''}${link.stdout ?? ''}`.trim().split(/\r?\n/).filter(Boolean).slice(-4).join(' | ').slice(0, 500) || `exit ${link.status}`})`;
  }
  return { linked: false, why };
}

/**
 * The last step of a run with several pull requests, for the driver and the manager alike: reads each branch's open pull
 * request, puts the Stack section (layers and PR numbers) into its body, then links the branches, bottom to top, into a GitHub
 * stack (`gh stack link`, which also corrects their bases) and checks on GitHub that they are one. `host(args)` runs gh, so a
 * test can stand in; `writeBody(branch, text)` saves a body to a file and returns its path. Never throws: a pull request that is
 * not found, or a stack GitHub does not show, is a result with `linked: false`, the notes, and the command to run by hand.
 */
export function stackLink({ start, branches = [], host, writeBody }) {
  const byHand = `gh stack link --base ${start} ${branches.join(' ')}`;
  const notes = [];
  if (!start || branches.length < 2) return { linked: false, layers: [], notes: ['a stack needs a start branch and at least two branches.'], byHand };
  const layers = [];
  for (const branch of branches) {
    const viewed = host(['pr', 'view', branch, '--json', 'number,title,body']);
    let data = null;
    try {
      data = JSON.parse(viewed.stdout || '{}');
    } catch {
      data = null;
    }
    if (viewed.status !== 0 || !data?.number) return { linked: false, layers: [], notes: [`${branch}: no open pull request was found for this branch, so the stack was not linked.`], byHand };
    layers.push({ branch, number: data.number, title: data.title ?? branch, body: data.body ?? '' });
  }
  layers.forEach((layer, index) => {
    const next = withStackSection(layer.body, stackSection(layers, index));
    if (next === String(layer.body).replace(/\r\n/g, '\n')) return;
    const file = writeBody(layer.branch, next);
    const edited = host(['pr', 'edit', String(layer.number), '--body-file', file]);
    if (edited.status !== 0) notes.push(`${layer.branch}: could not add the stack section to pull request #${layer.number}.`);
  });
  const shown = layers.map(({ branch, number, title }) => ({ branch, number, title }));
  const result = linkAndVerify({ host, start, branches, numbers: layers.map((layer) => layer.number) });
  if (result.linked) return { linked: true, stack: result.stack, layers: shown, notes, byHand };
  notes.push(`The pull requests are stacked by their base branches but not linked as a GitHub stack: ${result.why}.`);
  return { linked: false, layers: shown, notes, byHand };
}

/**
 * The technical lines of a plain plan, filled in as the driver does, for a run that calls these commands itself
 * (/wk-run-factory). Only the script-driven package installs plan-complete.mjs; without it the plan stays as written.
 * Loaded when asked: both files import this one.
 */
export async function planCompleter(root) {
  let completePlan;
  let readSavedSpec;
  try {
    ({ completePlan } = await import('./plan-complete.mjs'));
    ({ readSavedSpec } = await import('./figma-spec.mjs'));
  } catch {
    return { complete: (text) => text, notes: [] };
  }
  const notes = [];
  const canCompare = () => {
    try {
      return loadWorkflowConfig(root).controls['tests.e2e'].value !== 'off' && Boolean(e2eCommand(readFileSync(join(root, 'AGENTS.md'), 'utf8')));
    } catch {
      return false; // No AGENTS.md: no e2e command.
    }
  };
  // The preflight completes the plan twice; each note is said once.
  const complete = (text, options = {}) => {
    const completed = completePlan(text, { spec: readSavedSpec(root), canCompare: options.canCompare ?? canCompare(), hasImages: (folder) => listImages(join(root, folder)).length > 0 });
    for (const note of completed.notes) if (!notes.includes(note)) notes.push(note);
    return completed.planText;
  };
  return { complete, notes };
}

async function main(argv) {
  const options = parseArguments(argv);
  options.root = canonicalRoot(options.root);
  switch (options.command) {
    case 'preflight': {
      const { complete, notes } = await planCompleter(options.root);
      const result = preflight(options.root, { complete });
      result.notes.push(...notes);
      console.log(options.json ? JSON.stringify(result, null, 2) : explainPreflight(result));
      return result.ok ? 0 : 1;
    }
    case 'commit-kit-update': {
      const result = commitKitUpdate(options.root);
      console.log(result.message);
      return result.ok ? 0 : 1;
    }
    case 'clean-run': {
      const result = cleanRunFiles(options.root);
      console.log(result.kept ? `nothing was deleted: ${result.kept}.` : `deleted ${result.removed} file(s) the run had left on disk (reference images, saved design values, screenshots).`);
      return 0;
    }
    case 'finish': {
      const result = finishRun(options.root);
      console.log(result.text);
      logRun(options.root, result.text.split('\n')[0]);
      return result.ok ? 0 : 1;
    }
    case 'design-files': {
      const list = designFiles(options.root);
      console.log(options.json ? JSON.stringify(list, null, 2) : explainDesignFiles(list));
      return 0;
    }
    case 'status': {
      const status = runStatus(options.root);
      console.log(options.json ? JSON.stringify(status, null, 2) : explainStatus(status));
      return 0;
    }
    case 'pr-check': {
      if (!options.bucket || !options.bodyFile) {
        console.error('pr-check needs --bucket <id> and --body-file <file|->');
        return 2;
      }
      let body = '';
      try {
        body = options.bodyFile === '-' ? readFileSync(0, 'utf8') : readFileSync(options.bodyFile, 'utf8');
      } catch {
        console.error(`pr-check cannot read ${options.bodyFile}`);
        return 2;
      }
      const result = prCheck(options.root, { bucket: options.bucket, body, stack: options.stack === true, handoffFile: options.handoff, shotsDir: options.shots, evidenceFile: options.evidence, requireEvidence: options.noEvidence !== true });
      if (result.ok) {
        console.log(`ok: the text has its sections, ${result.decisions} decision(s) and ${result.images} image(s) for ${result.screenshots} screenshot(s)`);
        return 0;
      }
      for (const problem of result.problems) console.log(`problem: ${problem}`);
      return 1;
    }
    case 'stack-link': {
      const branches = String(options.branches ?? '').split(',').map((item) => item.trim()).filter(Boolean);
      if (!options.start || branches.length < 2) {
        console.error('stack-link needs --start <branch> and --branches <a,b,c> (bottom to top, at least two)');
        return 2;
      }
      const host = (args) => spawnSync('gh', args, { cwd: options.root, encoding: 'utf8' });
      const writeBody = (branch, text) => writeFactoryText(join(options.root, '.claude', 'factory', `pr-body-${branch.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.md`), text);
      const result = stackLink({ start: options.start, branches, host, writeBody });
      for (const note of result.notes) console.log(`note: ${note}`);
      if (result.linked) {
        console.log(`ok: linked ${result.layers.length} pull requests into a GitHub stack (gh stack link): ${result.layers.map((layer) => `#${layer.number}`).join(', ')}`);
        return 0;
      }
      console.log(`not linked. To link them by hand: ${result.byHand}`);
      return 1;
    }
    case 'reset-run': {
      const result = resetRun(options.root, { prefix: options.prefix, apply: options.apply === true, archiveDir: options.archiveDir });
      for (const problem of result.problems) console.log(`problem: ${problem}`);
      for (const action of result.actions) console.log(`${result.applied ? 'done' : 'would'}: ${action}`);
      if (!result.applied && result.ok) console.log('Nothing was changed: add --apply to do it.');
      return result.ok ? 0 : 1;
    }
    case 'verify': {
      if (!options.bucket) {
        console.error('verify needs --bucket <id> [--e2e]');
        return 2;
      }
      // A run that verifies again has resumed: the report of the stop before it would still call it stopped.
      try {
        renameSync(join(options.root, FACTORY_DIR, 'report.md'), join(options.root, FACTORY_DIR, 'report.stale.md'));
      } catch {
        // No stop report, or a program holds it open: the check runs either way.
      }
      const result = verifyBucket(options.root, options.bucket, { e2e: options.e2e === true });
      for (const check of result.results) console.log(`${check.name}: ${check.flaky ? 'passes on a second run (FLAKY)' : check.exit === 0 ? 'passes' :check.expected ? `FAILS (exit ${check.exit}), as AGENTS.md expects` : check.preExisting ? `FAILS (exit ${check.exit}), as before the run` : `FAILS (exit ${check.exit})`}  [${check.command}]`);
      console.log(result.handoffProblems.length ? result.handoffProblems.map((problem) => `handoff: ${problem}`).join('\n') : 'handoff: complete and done');
      for (const problem of result.sourceProblems) console.log(`sources: ${problem}`);
      if (result.shots !== null) console.log(`screenshots: ${result.shots} copied to .claude/factory/shots/${String(options.bucket).replace(/[^\w.-]+/g, '-')}/`);
      for (const check of result.results.filter((item) => item.exit !== 0 && !item.preExisting)) console.log(`--- ${check.name}, last lines ---\n${check.tail}`);
      console.log(`evidence: ${result.evidence}`);
      const failing = result.results.filter((item) => item.exit !== 0 && !item.preExisting).map((item) => item.name);
      const flaky = result.results.filter((item) => item.flaky).map((item) => item.name);
      logRun(options.root, `Bucket ${options.bucket}: verify ${result.ok ? 'passed' : `failed (${[...failing, ...(result.handoffProblems.length ? ['handoff'] : []), ...(result.sourceProblems.length ? ['sources'] : [])].join(', ')})`}${flaky.length ? `; flaky, passed only on a second run: ${flaky.join(', ')}` : ''}.`);
      return result.ok ? 0 : 1;
    }
    case 'set-step': {
      const result = setStep(options.root, options.bucket, options.step, options.reason);
      if (!result.ok) {
        for (const problem of result.problems) console.error(`set-step: ${problem}`);
        console.error('usage: set-step --bucket <id> --step <build|verify|review|commit|done> --reason "<why>"');
        return 2;
      }
      console.log(`bucket ${options.bucket}: step ${result.from} -> ${result.to} (logged in ${result.log}). Start the driver again to continue from there.`);
      return 0;
    }
    case 'borrow-local-files': {
      const copied = borrowLocalFiles(options.root);
      console.log(copied.length ? copied.map((item) => `copied ${item.file} from ${item.from} (a git-ignored local file this worktree did not have)`).join('\n') : 'nothing to copy');
      return 0;
    }
    case 'decisions': {
      const dir = join(options.root, FACTORY_DIR, 'handoff');
      const ids = options.bucket ? [options.bucket] : (existsSync(dir) ? readdirSync(dir).filter((file) => file.endsWith('.md')).map((file) => file.slice(0, -3)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })) : []);
      let count = 0;
      for (const id of ids) {
        let text = '';
        try {
          text = readFileSync(handoffPath(options.root, id), 'utf8');
        } catch {
          continue; // No handoff for this bucket.
        }
        for (const line of decisionLines(text)) {
          console.log(options.bucket ? line : line.replace('- ', `- Bucket ${id}: `));
          count += 1;
        }
      }
      if (!count) console.log('no Decision: lines');
      return 0;
    }
    case 'attempt': {
      if (!options.key) {
        console.error('attempt needs --key <branch or layer name>');
        return 2;
      }
      const cap = loadWorkflowConfig(options.root).controls['factory.ciFixAttempts'].value;
      const outcome = recordAttempt(options.root, options.key, cap);
      logRun(options.root, `CI fix attempt for ${oneLine(options.key)}: ${outcome.decision} (${outcome.used} of ${outcome.cap}).`);
      console.log(outcome.decision === 'fix' ? `fix: attempt ${outcome.used} of ${outcome.cap}` : `stop: ${outcome.used} of ${outcome.cap} attempts used`);
      return outcome.decision === 'fix' ? 0 : 1;
    }
    case 'push-check': {
      const defaultBranch = options.defaultBranch ?? 'main';
      if (isProtectedBranch(options.branch ?? '', defaultBranch)) {
        console.log(`refused: "${options.branch ?? ''}" is protected. Push a factory branch and open a pull request.`);
        return 1;
      }
      console.log(`ok: ${options.branch} may be pushed`);
      return 0;
    }
    case 'report': {
      if (!options.reason) {
        console.error('report needs --reason <text>');
        return 2;
      }
      let details = '';
      if (options.detailsFile) {
        try {
          details = readFileSync(options.detailsFile, 'utf8');
        } catch {
          details = `(could not read ${options.detailsFile})`;
        }
      }
      console.log(writeReport(options.root, { reason: options.reason, details }));
      logRun(options.root, `Stopped: ${oneLine(options.reason)}`);
      return 0;
    }
    case 'log': {
      if (!options.reason) {
        console.error('log needs --reason <one line>');
        return 2;
      }
      logRun(options.root, oneLine(options.reason));
      return 0;
    }
    case 'fast-check': {
      const fastFix = loadWorkflowConfig(options.root).controls['factory.fastFix'].value;
      const verdict = fastFixVerdict(changedFiles(options.root), fastFix);
      console.log(`${verdict.ok ? 'ok' : 'refused'}: ${verdict.reason}`);
      return verdict.ok ? 0 : 1;
    }
    case 'baseline': {
      const state = recordBaseline(options.root);
      const names = Object.keys(state.commands);
      if (names.length === 0) console.log('baseline: no lint, type check, test or build command found in AGENTS.md');
      for (const name of names) {
        const entry = state.commands[name];
        console.log(`${name}: ${entry.exit === 0 ? 'passes' : `FAILS (exit ${entry.exit})`} at the start  [${entry.command}]`);
      }
      return 0;
    }
    case 'plan-excerpt': {
      let plan = '';
      try {
        plan = readFileSync(join(options.root, 'PLAN.md'), 'utf8');
      } catch {
        console.error('cannot read PLAN.md');
        return 1;
      }
      console.log(planExcerpt((await planCompleter(options.root)).complete(plan), options.bucket ?? null));
      return 0;
    }
    case 'handoff-check': {
      if (!options.bucket) {
        console.error('handoff-check needs --bucket <id>');
        return 2;
      }
      const path = handoffPath(options.root, options.bucket);
      let text;
      try {
        text = readFileSync(path, 'utf8');
      } catch {
        console.log(`missing: no handoff file for bucket ${options.bucket} (expected ${path})`);
        return 1;
      }
      const problems = handoffProblems(text);
      if (problems.length) {
        for (const problem of problems) console.log(`problem: ${problem}`);
        return 1;
      }
      console.log(`ok: handoff for bucket ${options.bucket} is complete (${path})`);
      return 0;
    }
    case 'handoff-clear': {
      if (!options.bucket) {
        console.error('handoff-clear needs --bucket <id>');
        return 2;
      }
      const path = handoffPath(options.root, options.bucket);
      const there = existsSync(path);
      rmSync(path, { force: true });
      console.log(there ? `removed the handoff an earlier plan left for bucket ${options.bucket} (${path})` : `ok: no handoff for bucket ${options.bucket} yet`);
      return 0;
    }
    case 'handoff-write':
    case 'pr-write': {
      const isHandoff = options.command === 'handoff-write';
      const id = isHandoff ? options.bucket : options.branch;
      if (!id) {
        console.error(isHandoff ? 'handoff-write needs --bucket <id> and the handoff text on standard input' : 'pr-write needs --branch <id> and the pull request text on standard input');
        return 2;
      }
      let text = '';
      try {
        text = readFileSync(0, 'utf8');
      } catch {
        // No standard input: nothing to write.
      }
      if (!text.trim()) {
        console.error(`${options.command} got no text on standard input; nothing was written`);
        return 2;
      }
      const path = writeFactoryText(isHandoff ? handoffPath(options.root, id) : prTextPath(options.root, id), text);
      console.log(`wrote ${isHandoff ? 'handoff' : 'pull request text'}: ${path}`);
      // A blocked handoff is a legitimate result, so a problem here is information, not a failure: run handoff-check for the verdict.
      if (isHandoff) for (const problem of handoffProblems(text)) console.log(`problem: ${problem}`);
      return 0;
    }
    case 'commit': {
      let message = '';
      if (options.messageFile === '-') {
        try {
          message = readFileSync(0, 'utf8');
        } catch {
          // No standard input: an empty message, refused below.
        }
      }
      const result = commitStaged(options.root, { messageFile: options.messageFile, message, entry: options.entry, bump: options.bump, defaultBranch: options.defaultBranch, ownerAccepted: options.ownerAccepted });
      if (result.problems) {
        for (const problem of result.problems) console.log(`refused: ${problem}`);
        return 1;
      }
      if (result.ok && options.ownerAccepted) logRun(options.root, `Committed ${result.hash} with a failed check, as the owner accepted: ${options.ownerAccepted}`);
      if (!result.ok) {
        console.log(`refused: git commit failed (exit ${result.status}); nothing was committed. What git and the hook said, last lines:\n${result.output}`);
        return 1;
      }
      console.log(`committed: ${result.hash} ${result.subject}`);
      return 0;
    }
    case 'reset':
      resetState(options.root);
      console.log('attempt counts cleared');
      return 0;
    case 'clean-log': {
      let input = '';
      try {
        input = readFileSync(0, 'utf8');
      } catch {
        // No standard input: an empty log.
      }
      const lines = Number.isFinite(options.lines) ? options.lines : 40;
      console.log(cleanCiLog(input, { lines }));
      return 0;
    }
    default:
      console.error('usage: factory-guard.mjs preflight | baseline | finish | clean-run | fast-check | plan-excerpt [--bucket <id>] | handoff-check --bucket <id> | verify --bucket <id> [--e2e] | decisions [--bucket <id>] | status [--json] | design-files [--json] | pr-check --bucket <id> --body-file <file|-> [--stack] | stack-link --start <branch> --branches <a,b,c> | reset-run --prefix <run> [--apply] | borrow-local-files | handoff-write --bucket <id> < text | pr-write --branch <id> < text | attempt --key <name> | push-check --branch <name> | commit --message-file <file|-> --entry <text> [--bump <kind>] | report --reason <text> | reset | clean-log [--lines <n>] < log  [--root <dir>]');
      return 2;
  }
}

/**
 * True when this file was started directly (`node scripts/<name>.mjs`). Both sides are resolved to real
 * paths: Node reports the real path in import.meta.url, but argv[1] keeps a symlink or a Windows short name,
 * and a plain comparison would then make the script silently do nothing.
 */
function startedDirectly() {
  try {
    return realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (process.argv[1] && startedDirectly()) {
  // Not process.exit(): straight after a large console.log (plan-excerpt prints a whole plan) it can drop the part of the
  // output still queued when stdout is a pipe, as seen on macOS. Nothing keeps the process alive, so it ends by itself.
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

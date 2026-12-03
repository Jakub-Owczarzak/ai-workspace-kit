// The interaction crawl inside a factory run: when it is due, what it found that is new, and who is told. It never
// stops a run: its findings are hints for a fixer and the reviewer.

import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const RUNNER = join(dirname(fileURLToPath(import.meta.url)), 'interaction-crawl.mjs');
const OUT = join('.claude', 'factory', 'crawl');
const LISTED = 30;

const folderName = (id) => String(id).replace(/[^\w.-]+/g, '-');
const line = (found) => `${found.type}: "${found.name}" on ${found.state ? `${found.route} after "${found.state}"` : found.route} at ${found.widths.join(', ')}: ${found.detail}`;
// The widths are left out: the same defect showing at one more width is not a new one.
const key = (found) => [found.type, found.route, found.state, found.name].join('|');

// A crawl needs a web app that Playwright can start; a project switches it off with "crawl": false. Says why it cannot
// run here, or null when it can.
export function crawlUnavailable({ root, e2eControl, settings }) {
  if (settings === false) return '"crawl": false in .claude/orchestrator.json switches it off';
  if (e2eControl !== 'browser') return `tests.e2e is "${e2eControl}", and it needs "browser"`;
  if (!readdirSync(root).some((name) => /^playwright\.config\.[cm]?[jt]s$/.test(name))) return 'there is no playwright.config in the project folder';
  return null;
}

// Files that only a server or a library runs. Left out on purpose: .js and .ts, and templates (.html, .cshtml, .razor, .erb,
// .php), which may be the page itself.
const BACKEND_FILE = /\.(?:py|cs|fs|go|java|kt|rb|rs|sql|csproj|fsproj|sln|slnx|toml)$|(?:^|\/)go\.(?:mod|sum)$/;
// Files that say nothing either way: text, lockfiles and what a test run leaves behind.
const NEUTRAL_FILE = /\.(?:md|txt|lock)$|(?:^|\/)(?:e2e-out|test-results|playwright-report)\//;

/** True when, tests and text aside, every changed file is a backend file, and there is at least one. */
export function backendOnly(files, isTest = () => false) {
  const telling = files.map((file) => file.replaceAll('\\', '/')).filter((file) => !NEUTRAL_FILE.test(file) && !isTest(file));
  return telling.length > 0 && telling.every((file) => BACKEND_FILE.test(file));
}

// Runs the crawl once. `run` starts a process with a time limit. A crawl that fails gives what it saw and
// `complete: false`.
export async function crawlApp({ root, id, run }) {
  const out = join(OUT, folderName(id));
  const file = join(root, out, 'crawl.json');
  rmSync(file, { force: true });
  const { exit, timedOut } = await run([process.execPath, RUNNER, '--out', out]);
  rmSync(join(root, '.factory-crawl'), { recursive: true, force: true }); // left behind when the time limit ended it
  let result = { findings: [], differences: [] };
  let read = false;
  if (existsSync(file)) {
    try {
      result = JSON.parse(readFileSync(file, 'utf8'));
      read = true;
    } catch {
      // A half-written report counts as a crawl that did not finish.
    }
  }
  return { complete: read && exit === 0 && !timedOut, report: join(out, 'crawl.md'), findings: result.findings, differences: result.differences ?? [] };
}

export const knownFrom = (crawled) => ({ complete: crawled.complete, keys: crawled.findings.map(key) });

// What a bucket's crawl brought, against everything seen before it. Without a finished earlier crawl nothing can be
// called new.
export function sortFindings(crawled, known) {
  const seen = new Set(known?.keys ?? []);
  const fresh = known?.complete ? crawled.findings.filter((found) => !seen.has(key(found))) : [];
  const older = crawled.findings.filter((found) => !fresh.includes(found));
  return {
    complete: crawled.complete,
    report: crawled.report,
    fresh: fresh.map(line),
    older: older.map(line),
    differences: crawled.differences.map((one) => `"${one.name}" on ${one.route}: ${one.detail}`),
    keys: crawled.findings.map(key),
  };
}

export const remember = (known, sorted) => ({
  complete: Boolean(known?.complete) || sorted.complete,
  keys: [...new Set([...(known?.keys ?? []), ...sorted.keys])],
});

const list = (title, lines) =>
  lines.length ? [title, ...lines.slice(0, LISTED).map((item) => `- ${item}`), ...(lines.length > LISTED ? [`- and ${lines.length - LISTED} more in the report`] : [])] : [];

export const fixerText = (sorted) => [
  'The interaction crawl clicked through the running app and found these, which were not there before this bucket:',
  ...sorted.fresh.map((item) => `- ${item}`),
  '',
  `The whole report is ${sorted.report}. The crawl can be wrong: when a finding is no defect, leave the code and say why in the handoff.`,
].join('\n');

export function reviewerText(sorted) {
  if (!sorted) return '';
  return `\n\n${[
    `The interaction crawl of the running app (${sorted.report})${sorted.complete ? '' : ' did not finish, so it saw only part'}. It uses no model and can be wrong. A real defect that this bucket brought is a finding of your review; one that was there before is [pre-existing].`,
    ...list('New with this bucket:', sorted.fresh),
    ...list('Already there before it:', sorted.older),
    ...list('Differences between widths (compare with the design; many are intended):', sorted.differences),
  ].join('\n')}`;
}

export function crawlGaps(sorted) {
  if (!sorted) return [];
  const unfinished = sorted.complete ? [] : [`The interaction crawl did not finish; see ${sorted.report}.`];
  const found = sorted.fresh.length + sorted.older.length;
  if (!found) return unfinished;
  return [
    ...unfinished,
    `Interaction crawl: ${found} findings, ${sorted.fresh.length} new with this bucket (unconfirmed; ${sorted.report}).`,
    ...sorted.fresh.slice(0, LISTED).map((item) => `Interaction crawl, new: ${item}`),
  ];
}

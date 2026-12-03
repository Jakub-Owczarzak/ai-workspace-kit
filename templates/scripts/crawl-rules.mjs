// What the interaction crawl calls a defect. Plain functions over what the browser part observed, so the judging
// is tested without a browser.

// From this width on there is a mouse: hover and the cursor count. Below it, long-press stands for hover.
export const DESKTOP_WIDTH = 1024;

export const isDesktop = (width) => width >= DESKTOP_WIDTH;

// While the crawl clicks everything, nothing may change data: only reading requests to the app's own server (and
// inline data) are let through.
export function requestAllowed(method, url, baseUrl) {
  if (url.startsWith('data:') || url.startsWith('blob:')) return true;
  return (method === 'GET' || method === 'HEAD') && new URL(url).origin === new URL(baseUrl).origin;
}

const explains = (control) => (isDesktop(control.width) ? control.hoverChanged : control.pressChanged);

function controlProblems(control) {
  const problems = [];
  if (control.disabled) return problems;
  const changed = control.hoverChanged || control.pressChanged || control.clickChanged;
  if (!changed && !control.selected) {
    problems.push(['dead-control', 'hover, long-press and click change nothing (if it is the current choice, mark it with aria-selected or aria-current)']);
  }
  else if (control.kind === 'header' && !explains(control)) {
    problems.push(['header-without-explanation', 'the column header shows nothing on hover (desktop) or long-press (phone)']);
  }
  // The browser's default cursor turns into the text bar over selectable text, so `auto` over text counts too.
  const textCursor = control.cursor === 'text' || (control.cursor === 'auto' && control.overText);
  if (isDesktop(control.width) && textCursor) problems.push(['text-cursor', 'the pointer shows a text cursor']);
  return problems;
}

// How much of its frame a table must use on a desktop width, unless the project sets crawl.minFill.
export const MIN_FILL = 0.9;
const ROUNDING_PIXELS = 1;

function tableProblems(table, minFill) {
  const problems = table.marked ? [] : [['unmarked-table', 'looks like a table, but no column header carries the columnheader role']];
  // On a phone a table may scroll sideways or stay narrow; the frame is judged where there is room.
  if (!isDesktop(table.width) || !table.containerWidth) return problems;
  const share = table.contentWidth / table.containerWidth;
  if (table.contentWidth > table.containerWidth + ROUNDING_PIXELS) {
    problems.push(['table-overflows', `its columns need ${Math.round(table.contentWidth)} pixels, its frame has ${Math.round(table.containerWidth)}`]);
  } else if (share < minFill) {
    problems.push(['table-not-filled', `its columns use ${Math.round(share * 100)}% of the width of its frame`]);
  }
  return problems;
}

const pageProblems = (page) =>
  page.overflow > ROUNDING_PIXELS ? [['page-overflows', `the page scrolls sideways by ${Math.round(page.overflow)} pixels`]] : [];

// One finding per defect and place; the widths it shows at are listed with it.
function collect(findings, observation, [type, detail]) {
  const { route, state, name, width } = observation;
  const key = [type, route, state, name].join('\u0000');
  const found = findings.get(key) ?? { type, route, state, name, detail, widths: [] };
  if (!found.widths.includes(width)) found.widths.push(width);
  found.widths.sort((a, b) => a - b);
  findings.set(key, found);
}

const DIFFERENCES_IN_REPORT = 40;

// The same control seen at several widths, with the properties of its look that are not the same everywhere. Many such
// differences are intended, so they are listed to be held against the design and are no findings.
function compareWidths(controls) {
  const seen = new Map();
  for (const control of controls.filter((item) => item.look)) {
    const key = [control.route, control.state, control.kind, control.name, control.occurrence].join('\u0000');
    seen.set(key, [...(seen.get(key) ?? []), control]);
  }
  return [...seen.values()].flatMap((same) => {
    const byWidth = [...same].sort((a, b) => a.width - b.width);
    const shared = Object.keys(byWidth[0].look).filter((property) => byWidth.every((item) => property in item.look));
    const unequal = shared.filter((property) => new Set(byWidth.map((item) => item.look[property])).size > 1);
    if (!unequal.length) return [];
    const detail = unequal.map((property) => `${property}: ${byWidth.map((item) => `${item.look[property]} at ${item.width}`).join(', ')}`).join('; ');
    const [{ route, state, name }] = byWidth;
    return [{ route, state, name, detail }];
  });
}

export function judge({ controls = [], tables = [], pages = [], states = 0, skipped = [], minFill = MIN_FILL }) {
  const findings = new Map();
  for (const control of controls) for (const problem of controlProblems(control)) collect(findings, control, problem);
  for (const table of tables) for (const problem of tableProblems(table, minFill)) collect(findings, table, problem);
  for (const page of pages) for (const problem of pageProblems(page)) collect(findings, { name: 'the page', ...page }, problem);
  const headers = controls.filter((control) => control.kind === 'header').length;
  return { findings: [...findings.values()], differences: compareWidths(controls), counts: { controls: controls.length, headers, states }, skipped };
}

const place = ({ route, state }) => (state ? `${route} after "${state}"` : route);

export function formatReport({ findings, differences = [], counts, skipped }) {
  const lines = [
    counts.controls
      ? `Interaction crawl: ${counts.controls} controls (${counts.headers} column headers) in ${counts.states} screens, ${findings.length} findings.`
      : 'Interaction crawl: Nothing was crawled, so this says nothing about the app.',
    ...findings.map((found) => `- ${found.type}: "${found.name}" on ${place(found)} at ${found.widths.join(', ')}: ${found.detail}`),
  ];
  if (differences.length) {
    lines.push('Differences between widths (not defects on their own; check them against the design):');
    lines.push(...differences.slice(0, DIFFERENCES_IN_REPORT).map((one) => `- "${one.name}" on ${place(one)}: ${one.detail}`));
    if (differences.length > DIFFERENCES_IN_REPORT) lines.push(`- and ${differences.length - DIFFERENCES_IN_REPORT} more in crawl.json`);
  }
  if (skipped.length) lines.push('Not crawled:', ...skipped.map((reason) => `- ${reason}`));
  return `${lines.join('\n')}\n`;
}

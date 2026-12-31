// Kit development only (not shipped). Draws the workflow diagrams as SVG files in docs/diagrams/, in the style of a
// boxed pipeline: a box per stage with a title and a subtitle, who acts on it, whether something blocks there, a
// note above, and colored loops for the ways back.
//
//   node scripts/make-flow-diagrams.mjs     writes docs/diagrams/flow-<name>.svg for every entry of DIAGRAMS
//
// A test checks that the committed files are exactly what this script produces, so the diagrams cannot drift.
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'diagrams');

const COLOR = {
  page: '#0d1117',
  box: '#161b22',
  line: '#3d444d',
  text: '#e6edf3',
  dim: '#9da7b3',
  you: '#e3b341',
  ai: '#58a6ff',
  run: '#3fb950',
  hard: '#f85149',
  orange: '#f0883e',
  blue: '#58a6ff',
  solo: '#6e7681',
  team: '#a371f7',
  org: '#db61a2',
  off: '#57606a',
  browser: '#2ea043',
  native: '#bc6c25',
};
const FONT = "'Segoe UI', -apple-system, BlinkMacSystemFont, Helvetica, Arial, sans-serif";

// Geometry. The viewBox is 1200 wide so the text stays readable when GitHub scales it to the page.
const WIDTH = 1200;
const LEFT = 62;
const RIGHT = 40;
const BOX_H = 84;
const BOX_Y = 196;
const LOOP_TOP = BOX_Y + BOX_H;
const DEFAULT_HEIGHT = 620;

const escapeXml = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Greedy word wrap by character count (an SVG cannot measure text, so the widths are estimates). */
export function wrap(text, maxChars) {
  const lines = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line && (line + ' ' + word).length > maxChars) {
      lines.push(line);
      line = word;
    } else line = line ? line + ' ' + word : word;
  }
  if (line) lines.push(line);
  return lines;
}

/** Where the boxes go for a pipeline of `count` stages, and how much text fits above and inside them. */
export function layoutFor(count) {
  const boxW = count <= 6 ? 150 : 116;
  const step = (WIDTH - LEFT - RIGHT - boxW) / (count - 1);
  return {
    count,
    boxW,
    step,
    noteChars: Math.floor((step - 8) / 6.4),
    subChars: Math.floor((boxW - 12) / 6.2),
    centerX: (index) => LEFT + index * step + boxW / 2,
  };
}

function chip(x, y, label, color, textColor = COLOR.page) {
  const width = Math.round(label.length * 6.6 + 12);
  return {
    width,
    svg:
      `<rect x="${x}" y="${y}" width="${width}" height="17" rx="8.5" fill="${color}"/>` +
      `<text x="${x + width / 2}" y="${y + 12.2}" text-anchor="middle" font-size="10.5" font-weight="700" fill="${textColor}">${label}</text>`,
  };
}

function stageSvg(index, stage, lay) {
  const x = LEFT + index * lay.step;
  const parts = [];
  const mid = x + lay.boxW / 2;

  // The note above the box: what happens here and who decides.
  const noteLines = wrap(stage.note, lay.noteChars);
  const noteTop = BOX_Y - 22 - noteLines.length * 15;
  noteLines.forEach((line, i) => {
    parts.push(`<text x="${mid}" y="${noteTop + 11 + i * 15}" text-anchor="middle" font-size="12" fill="${COLOR.dim}">${escapeXml(line)}</text>`);
  });

  // The box. Red border where something blocks; dashed where the step happens only in some cases.
  const border = stage.hard ? COLOR.hard : COLOR.line;
  const dash = stage.conditional ? ' stroke-dasharray="6 4"' : '';
  parts.push(
    `<rect x="${x}" y="${BOX_Y}" width="${lay.boxW}" height="${BOX_H}" rx="12" fill="${COLOR.box}" stroke="${border}" stroke-width="${stage.hard ? 2 : 1.4}"${dash}/>`
  );
  parts.push(`<text x="${mid}" y="${BOX_Y + 38}" text-anchor="middle" font-size="16" font-weight="700" fill="${COLOR.text}">${escapeXml(stage.title)}</text>`);
  wrap(stage.sub, lay.subChars).forEach((line, i) => {
    parts.push(`<text x="${mid}" y="${BOX_Y + 56 + i * 14}" text-anchor="middle" font-size="12" fill="${COLOR.dim}">${escapeXml(line)}</text>`);
  });

  // Who acts: chips on the top border. Where something blocks: a red HARD chip in the bottom-right corner, clear of
  // the loops, which leave from the middle of a box and arrive to the left of the middle of the target.
  let cursor = x + 8;
  for (const actor of stage.actors) {
    const color = { YOU: COLOR.you, AI: COLOR.ai, RUN: COLOR.run }[actor];
    const made = chip(cursor, BOX_Y - 9, actor, color);
    parts.push(made.svg);
    cursor += made.width + 5;
  }
  if (stage.hard) {
    const hardWidth = chip(0, 0, 'HARD', COLOR.hard).width;
    parts.push(chip(x + lay.boxW - 8 - hardWidth, BOX_Y + BOX_H - 9, 'HARD', COLOR.hard, '#ffffff').svg);
  }

  // The arrow into the next stage.
  if (index < lay.count - 1) {
    const y = BOX_Y + BOX_H / 2;
    parts.push(`<line x1="${x + lay.boxW + 3}" y1="${y}" x2="${x + lay.step - 4}" y2="${y}" stroke="${COLOR.dim}" stroke-width="1.6" marker-end="url(#arrow)"/>`);
  }
  return parts.join('\n');
}

/** The arrow that enters the first stage from the left edge ("you ask"). */
function entrySvg(label) {
  const y = BOX_Y + BOX_H / 2;
  return (
    `<line x1="12" y1="${y}" x2="${LEFT - 4}" y2="${y}" stroke="${COLOR.you}" stroke-width="1.8" marker-end="url(#arrow-entry)"/>\n` +
    `<text x="12" y="${y - 8}" font-size="11.5" font-weight="700" fill="${COLOR.you}">${escapeXml(label)}</text>`
  );
}

/** A way back: down from one box, along a line, and up into another box. */
function loopSvg(loop, lay) {
  const fromX = lay.centerX(loop.from);
  const toX = lay.centerX(loop.to ?? 2) + loop.arriveOffset;
  // The label starts right of the arrows arriving at the target, and stops before the next loop's vertical line.
  const labelX = lay.centerX(loop.to ?? 2) + Math.max(24, loop.arriveOffset + 14);
  const maxChars = Math.max(18, Math.floor(((loop.limitX ?? WIDTH - 40) - labelX - 10) / 6.5));
  const labelSvg = wrap(loop.label, maxChars)
    .map((line, i) => `<text x="${labelX}" y="${loop.y + 17 + i * 15}" font-size="12.5" fill="${loop.color}">${escapeXml(line)}</text>`)
    .join('\n');
  return (
    `<path d="M ${fromX} ${LOOP_TOP + 2} V ${loop.y} H ${toX} V ${LOOP_TOP + 4}" fill="none" stroke="${loop.color}" stroke-width="2" stroke-linejoin="round" marker-end="url(#arrow-${loop.name})"/>\n` +
    labelSvg
  );
}

const marker = (id, color) =>
  `<marker id="${id}" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="${color}"/></marker>`;

/** A table under the pipeline: one row per profile, saying what that profile changes. */
function panelSvg(panel) {
  const parts = [`<text x="37" y="${panel.y}" font-size="15" font-weight="700" fill="${COLOR.text}">${escapeXml(panel.title)}</text>`];
  let y = panel.y + 18;
  for (const row of panel.rows) {
    const made = chip(37, y, row.label, row.color ?? COLOR[row.label.toLowerCase()], '#ffffff');
    parts.push(made.svg);
    const lines = wrap(row.text, 142);
    lines.forEach((line, i) => {
      parts.push(`<text x="${37 + made.width + 12}" y="${y + 13 + i * 16}" font-size="12.5" fill="${COLOR.dim}">${escapeXml(line)}</text>`);
    });
    y += Math.max(26, lines.length * 16 + 12);
  }
  return parts.join('\n');
}

function legendSvg(y, footer) {
  const items = [
    { label: 'YOU', color: COLOR.you, text: 'a person decides or acts: approves, asks, pushes, merges' },
    { label: 'AI', color: COLOR.ai, text: 'the assistant, working under the rules and skills' },
    { label: 'RUN', color: COLOR.run, text: 'a script, a git hook or a CI job' },
    { label: 'HARD', color: COLOR.hard, text: 'something blocks (only where the hook or tool is installed)' },
    { dashed: true, text: 'dashed box: happens only in some cases (the note says when)' },
  ];
  const parts = [];
  items.forEach((item, i) => {
    const x = 37 + (i % 2) * 560;
    const rowY = y + Math.floor(i / 2) * 26;
    if (item.dashed) {
      parts.push(`<rect x="${x}" y="${rowY}" width="34" height="17" rx="6" fill="none" stroke="${COLOR.dim}" stroke-width="1.4" stroke-dasharray="4 3"/>`);
      parts.push(`<text x="${x + 44}" y="${rowY + 13}" font-size="12.5" fill="${COLOR.dim}">${escapeXml(item.text)}</text>`);
      return;
    }
    const made = chip(x, rowY, item.label, item.color, item.label === 'HARD' ? '#ffffff' : COLOR.page);
    parts.push(made.svg);
    parts.push(`<text x="${x + made.width + 10}" y="${rowY + 13}" font-size="12.5" fill="${COLOR.dim}">${escapeXml(item.text)}</text>`);
  });
  parts.push(`<text x="37" y="${y + 92}" font-size="12.5" fill="${COLOR.dim}">${escapeXml(footer)}</text>`);
  return parts.join('\n');
}

const FOOTER_PROFILE =
  'In no profile does anything push, open a pull request or merge by itself. The profile changes how much a machine blocks, not whether a person decides.';

export function buildDiagram(spec) {
  const height = spec.height ?? DEFAULT_HEIGHT;
  const lay = layoutFor(spec.stages.length);
  const markers =
    marker('arrow', COLOR.dim) + marker('arrow-entry', COLOR.you) + spec.loops.map((loop) => marker(`arrow-${loop.name}`, loop.color)).join('');
  const stages = spec.stages.map((stage, index) => stageSvg(index, stage, lay)).join('\n');
  const loops = spec.loops.map((loop) => loopSvg(loop, lay)).join('\n');
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${height}" width="${WIDTH}" height="${height}" role="img" ` +
    `aria-label="${escapeXml(spec.ariaLabel)}" font-family="${FONT}">\n` +
    `<title>${escapeXml(spec.ariaLabel)}</title>\n` +
    `<defs>${markers}</defs>\n` +
    `<rect x="1" y="1" width="${WIDTH - 2}" height="${height - 2}" rx="16" fill="${COLOR.page}" stroke="${COLOR.line}" stroke-width="2"/>\n` +
    `<text x="37" y="48" font-size="24" font-weight="700" fill="${COLOR.text}">${escapeXml(spec.title)}</text>\n` +
    `<text x="37" y="72" font-size="14" fill="${COLOR.dim}">${escapeXml(spec.subtitle)}</text>\n` +
    `${spec.entry ? entrySvg(spec.entry) + '\n' : ''}${stages}\n${loops}\n${spec.panel ? panelSvg(spec.panel) + '\n' : ''}` +
    `${legendSvg(height - 136, spec.footer ?? FOOTER_PROFILE)}\n</svg>\n`
  );
}

// ---- the profile diagrams ------------------------------------------------------------------------------------

const lay8 = layoutFor(8);
const PROFILE_LOOPS = [
  { name: 'fail', from: 3, to: 2, y: LOOP_TOP + 44, arriveOffset: 0, color: COLOR.orange, limitX: lay8.centerX(4), label: 'FAIL: the assistant gets the log and fixes it' },
  { name: 'changes', from: 4, to: 2, y: LOOP_TOP + 92, arriveOffset: -17, color: COLOR.blue, limitX: lay8.centerX(5), label: 'CHANGES: a blocking finding is fixed, then reviewed again' },
  { name: 'hook', from: 5, to: 2, y: LOOP_TOP + 140, arriveOffset: -34, color: COLOR.hard, limitX: WIDTH - 40, label: 'HOOK FAILS: the commit is blocked, fix and commit again' },
];

const COMMIT = { title: 'Commit', sub: 'hook gate', actors: ['YOU', 'RUN'], hard: true };
const PUSH = { title: 'Push', sub: 'hook gate', actors: ['YOU', 'RUN'], hard: true };
const VERIFY = { title: 'Verify', sub: 'lint, types, whole suite', actors: ['AI'], note: 'the assistant runs the whole suite and shows the real output. Always, even with tests.tdd off' };
const PULL_REQUEST = { title: 'Pull request', sub: 'drafted, merged by you', actors: ['AI', 'YOU', 'RUN'] };

const SOLO = {
  ariaLabel: 'Solo workflow: plan, test first for bug fixes, build, verify, review, commit, push and pull request, with who acts and where something blocks',
  title: 'Solo: one owner who reads every diff',
  subtitle: 'Light: advice and warnings. You approve the plan, ask for the commit, push and merge. Only the hooks you install block.',
  entry: 'you ask',
  stages: [
    { title: 'Plan', sub: 'Intent Anchor', actors: ['AI', 'YOU'], note: 'you approve the anchor, the bucket map and each bucket plan. Routine work is exempt' },
    { title: 'Test first', sub: 'bug fixes, TDD buckets', actors: ['AI'], conditional: true, note: 'a bug fix starts with a failing test, shown failing. New logic only if you wrote TDD: yes' },
    { title: 'Build', sub: 'makes the test pass', actors: ['AI'], note: 'router and always-on rules. Change the code, never the test. Test guard is off' },
    VERIFY,
    { title: 'Review', sub: 'advisory', actors: ['AI'], note: 'reviewer subagent on the staged change. You read the diff too' },
    { ...COMMIT, note: 'you ask for it. Hook: lint, types, tests. Docs check only warns. You give the changelog line' },
    { ...PUSH, note: 'you push, never the assistant. Protected branch refused. Review: a reminder only' },
    { ...PULL_REQUEST, note: 'assistant drafts the text. You open it, CI runs, you merge. You merge the release PR' },
  ],
  loops: PROFILE_LOOPS,
};

const TEAM = {
  ariaLabel: 'Team workflow: plan mode, test first, build with the fix-mode guard, verify, review, commit, push and pull request, with who acts and where something blocks',
  title: 'Team: a few developers on a shared repository',
  subtitle: 'Solo, plus plan mode, test-first for new logic too, and a guard that protects existing tests during a bug fix.',
  entry: 'you ask',
  stages: [
    { title: 'Plan', sub: 'plan mode', actors: ['AI', 'YOU'], hard: true, note: 'you approve anchor, buckets and each plan. Nothing is edited until you accept the plan' },
    { title: 'Test first', sub: 'red: must fail first', actors: ['AI'], hard: true, note: 'bug fixes and new logic start with a failing test. Fix mode: start, write tests, lock' },
    { title: 'Build', sub: 'green: code only', actors: ['AI'], hard: true, note: 'the guard refuses edits to existing tests. A test that looks wrong: stop and ask you' },
    VERIFY,
    { title: 'Review', sub: 'advisory', actors: ['AI'], note: 'reviewer subagent on the staged change. You read the diff too' },
    { ...COMMIT, note: 'you ask for it. Hook: lint, types, tests. Docs check only warns. You give the changelog line' },
    { ...PUSH, note: 'you push, never the assistant. Protected branch refused. Review: a reminder only' },
    { ...PULL_REQUEST, note: 'assistant drafts the text. You open it, CI runs, you merge. You merge the release PR' },
  ],
  loops: PROFILE_LOOPS,
};

const ORG = {
  ariaLabel: 'Org workflow: success measurements, plan mode, test first, build with the guard, required review record, strict docs check and push gate, with who acts and where something blocks',
  title: 'Org: many developers, policies that must hold',
  subtitle: 'Team, plus success measurements, a docs check that blocks, and a review record the push hook requires.',
  entry: 'you ask',
  stages: [
    { title: 'Plan', sub: 'anchor + measures', actors: ['AI', 'YOU'], hard: true, note: 'anchor plus success measurements. Plan mode is the default: you accept before any edit' },
    { title: 'Test first', sub: 'red: must fail first', actors: ['AI'], hard: true, note: 'bug fixes and new logic start with a failing test. Fix mode: start, write tests, lock' },
    { title: 'Build', sub: 'green: code only', actors: ['AI'], hard: true, note: 'the guard refuses edits to existing tests. A test that looks wrong: stop and ask you' },
    VERIFY,
    { title: 'Review', sub: 'required', actors: ['AI'], note: 'the assistant must run the reviewer and record the result for these exact contents' },
    { ...COMMIT, note: 'you ask for it. Hook: lint, types, tests. Docs check blocks until AGENTS.md is updated' },
    { ...PUSH, note: 'you push. Protected branch refused. No clean review record: refused' },
    { ...PULL_REQUEST, note: 'assistant drafts the text. Your PR rules and colleagues apply. You merge, then the release PR' },
  ],
  loops: PROFILE_LOOPS,
};

// ---- the test-first and bug-fix path ---------------------------------------------------------------------------

const lay6 = layoutFor(6);
const TDD = {
  ariaLabel: 'Test-first and bug-fix path: reproduce as a failing test, show it failing, lock the tests, change only the code, show it passing, stop fix mode',
  title: 'Test first and bug fixes: the test comes before the code',
  subtitle: 'A failing test is the proof. It is written first and shown failing; then only the code changes until it passes.',
  height: 760,
  stages: [
    { title: 'Reproduce', sub: 'as a failing test', actors: ['AI'], note: 'bug fix: reproduce it as a test. New logic: one test per acceptance criterion' },
    { title: 'Show it failing', sub: 'for the right reason', actors: ['AI'], note: 'run it and show the failure. A test that fails for the wrong reason proves nothing' },
    { title: 'Lock', sub: 'fix mode: start, lock', actors: ['RUN'], hard: true, conditional: true, note: 'tests.guard on (team, org): from here the hook refuses edits to existing test files' },
    { title: 'Change the code', sub: 'least code to pass', actors: ['AI'], note: 'code only. Never edit, skip or weaken the test to get to green' },
    { title: 'Show it passing', sub: 'then the whole suite', actors: ['AI'], note: 'run the test again and show it passing, then run every test and show that too' },
    { title: 'Stop fix mode', sub: 'tests unlocked', actors: ['RUN'], conditional: true, note: 'refactor with the tests green, then verify, review and commit as usual' },
  ],
  loops: [
    { name: 'wrong', from: 3, to: 0, y: LOOP_TOP + 44, arriveOffset: 0, color: COLOR.you, limitX: lay6.centerX(3) + 60, label: 'TEST LOOKS WRONG: the assistant stops, says why, and YOU decide. A changed test starts again here' },
    { name: 'again', from: 4, to: 3, y: LOOP_TOP + 100, arriveOffset: 22, color: COLOR.orange, limitX: WIDTH - 40, label: 'STILL FAILING: keep changing the code, not the test' },
  ],
  panel: {
    y: 410,
    title: 'What each profile changes',
    rows: [
      { label: 'SOLO', text: 'tests.tdd = bugs: a bug fix always starts with a failing test. New logic is test-first only in a bucket with a hand-written TDD: yes. The guard is off: the rule says never weaken a test, but nothing blocks it.' },
      { label: 'TEAM', text: 'tests.tdd = on: bug fixes and all new logic start with a failing test. The guard is on: in fix mode the hook refuses edits to existing test files (HARD).' },
      { label: 'ORG', text: 'Same test-first rules as team. What org adds is around it: success measurements in the plan, a docs check that blocks the commit, and a review record the push hook requires.' },
      { label: 'OFF', text: 'tests.tdd = off (an override, no profile uses it): no test-first rule, so the Test first stage is skipped. Tests are NOT gone from the flow: the assistant still runs the whole suite in Verify, the commit gate says never to commit with a failing test, and the pre-commit hook runs the tests.' },
    ],
  },
  footer: 'Never skip, delete, weaken or loosen a failing test to get to green. If a test looks wrong, the assistant stops and asks you.',
};

// ---- the factory diagrams ----------------------------------------------------------------------------------------
// The factory is a layer on a profile (off by default). These show what changes once you start it by hand.

const FACTORY_LOOPS = [
  { name: 'fail', from: 2, to: 1, y: LOOP_TOP + 44, arriveOffset: 0, color: COLOR.orange, limitX: lay8.centerX(3), label: 'FAIL: real output to a new builder, 3 times at most' },
  { name: 'changes', from: 3, to: 1, y: LOOP_TOP + 92, arriveOffset: -17, color: COLOR.blue, limitX: lay8.centerX(7), label: 'CHANGES: a builder fixes every blocking finding, then a reviewer reads it again (3 rounds at most)' },
  { name: 'ci', from: 7, to: 1, y: LOOP_TOP + 140, arriveOffset: -34, color: COLOR.hard, limitX: WIDTH - 40, label: 'RED CI: the log goes to a builder, then fix, review, push. At the cap: stop and write a report' },
];
const FACTORY_FOOTER = 'The factory never merges, deploys or force-pushes. A person merges the pull requests, bottom layer first. It is off until you set factory.mode.';

const FACTORY_SECURITY = [
  { label: 'FIRST', color: COLOR.hard, text: 'A new run upgrades packages with a known high or critical vulnerability on a branch of its own, and undoes it when a check breaks (factory.security).' },
  { label: 'EACH CHANGE', color: COLOR.orange, text: 'A new password, token or key, a vulnerable new package or dangerous code goes back to an agent. A malicious package stops the run.' },
];

const F_BUILD = { title: 'Build', sub: 'fresh builder per bucket', actors: ['AI'] };
const F_VERIFY = { title: 'Verify', sub: 'by the orchestrator', actors: ['AI'], note: 'lint, types and the whole suite run again here. The builder\'s report is not trusted' };
const F_COMMIT = { title: 'Commit', sub: 'one per bucket, hooks', actors: ['AI', 'RUN'], hard: true, note: 'through the normal hooks, never --no-verify. The plan file goes in the same commit' };
const F_PR = { title: 'Pull request', sub: 'or a stack', actors: ['AI'], conditional: true, note: 'pr mode only: gh stack, or chained MRs on GitLab. Bodies come from the real diff' };

const FACTORY_SOLO = {
  ariaLabel: 'Factory in the solo profile: you approve the plan and start it, then builders, verification, review, commits, push, pull requests and CI watching run without prompts; nothing is merged',
  title: 'Factory on solo: approve the plan, then it runs',
  subtitle: 'After you approve the plan and start /wk-run-factory, agents build to pull requests with no prompts. You merge.',
  entry: 'you start',
  stages: [
    { title: 'Plan', sub: 'approved by you', actors: ['YOU', 'AI'], note: 'you approve the anchor, the buckets and each "Done when". Preflight checks them' },
    { ...F_BUILD, note: 'one subagent per bucket, told only the bucket. It edits files and never commits or pushes' },
    F_VERIFY,
    { title: 'Review', sub: 'advisory', actors: ['AI'], note: 'a fresh reviewer reads the staged change. Blocking findings are fixed first' },
    F_COMMIT,
    { title: 'Push', sub: 'feature branches only', actors: ['AI', 'RUN'], hard: true, conditional: true, note: 'factory.mode pr only. push-check and the pre-push hook refuse the protected branch' },
    F_PR,
    { title: 'Watch CI', sub: 'bottom layer first', actors: ['RUN', 'AI'], conditional: true, note: 'red: up to 3 fixes (factory.ciFixAttempts), then it stops. Green: you merge' },
  ],
  loops: FACTORY_LOOPS,
  height: 730,
  panel: { y: 490, title: 'Security in a run (each scan that is installed)', rows: FACTORY_SECURITY },
  footer: FACTORY_FOOTER,
};

const FACTORY_TEAM = {
  ariaLabel: 'Factory in the team profile: plan mode and the test guard stay on while builders, review, commits, push, pull requests and CI watching run; nothing is merged',
  title: 'Factory on team: plan mode and the test guard stay on',
  subtitle: 'Solo, plus plan mode and a guard that refuses edits to existing tests while the builders work.',
  entry: 'you start',
  stages: [
    { title: 'Plan', sub: 'plan mode', actors: ['YOU', 'AI'], hard: true, note: 'nothing is edited until you accept the plan. Each bucket needs a "Done when"' },
    { ...F_BUILD, hard: true, note: 'test first for bug fixes and new logic. The guard refuses edits to existing tests' },
    F_VERIFY,
    { title: 'Review', sub: 'advisory', actors: ['AI'], note: 'a fresh reviewer reads the staged change. Blocking findings are fixed first' },
    F_COMMIT,
    { title: 'Push', sub: 'feature branches only', actors: ['AI', 'RUN'], hard: true, conditional: true, note: 'factory.mode pr only. push-check and the pre-push hook refuse the protected branch' },
    F_PR,
    { title: 'Watch CI', sub: 'bottom layer first', actors: ['RUN', 'AI'], conditional: true, note: 'red: up to 3 fixes (factory.ciFixAttempts), then it stops. Green: your team merges' },
  ],
  loops: FACTORY_LOOPS,
  height: 730,
  panel: { y: 490, title: 'Security in a run (each scan that is installed)', rows: FACTORY_SECURITY },
  footer: FACTORY_FOOTER,
};

const FACTORY_ORG = {
  ariaLabel: 'Factory in the org profile: required review record, a yes from a person before any push, and fewer CI fix attempts; nothing is merged',
  title: 'Factory on org: a record and a yes before anything is pushed',
  subtitle: 'Team, plus a required review record for the exact contents and a person who says yes before each push.',
  entry: 'you start',
  stages: [
    { title: 'Plan', sub: 'anchor + measures', actors: ['YOU', 'AI'], hard: true, note: 'anchor plus success measurements. Plan mode: you accept before any edit' },
    { ...F_BUILD, hard: true, note: 'test first for bug fixes and new logic. The guard refuses edits to existing tests' },
    F_VERIFY,
    { title: 'Review', sub: 'required', actors: ['AI'], note: 'fresh reviewer, plus a record for these exact contents. Self-review is refused' },
    F_COMMIT,
    { title: 'Push', sub: 'you say yes first', actors: ['YOU', 'RUN'], hard: true, conditional: true, note: 'pushConfirm ask: waits for your yes. No clean review record: refused' },
    F_PR,
    { title: 'Watch CI', sub: 'bottom layer first', actors: ['RUN', 'AI'], conditional: true, note: 'red: up to 2 fixes, then it stops. Often a policy issue here' },
  ],
  loops: FACTORY_LOOPS,
  height: 730,
  panel: { y: 490, title: 'Security in a run (each scan that is installed)', rows: FACTORY_SECURITY },
  footer: FACTORY_FOOTER,
};

const FACTORY_SCRIPT = {
  ariaLabel: 'Script-driven factory: you approve the plan and start a script, which runs a fresh worker to build each bucket, runs the checks, has a fresh reviewer read the change, commits, and in pr mode pushes, opens stacked pull requests and watches CI; nothing is merged',
  title: 'Script-driven factory: a script runs the plan (experimental)',
  subtitle: 'No AI manager: the script decides each step. Every worker starts fresh. GitHub only. You merge.',
  entry: 'you start',
  stages: [
    { title: 'Plan', sub: 'approved by you', actors: ['YOU', 'AI'], note: 'you approve the plan. The script checks it, the commands and the programs it needs' },
    { title: 'Build', sub: 'fresh worker', actors: ['AI'], note: 'Claude Code or a local model. Design numbers are saved before the first bucket' },
    { title: 'Checks', sub: 'run by the script', actors: ['RUN'], hard: true, note: 'lint, types, tests, build and check:* scripts. A check that failed before the run is named' },
    { title: 'Review', sub: 'fresh reviewer', actors: ['AI'], note: 'open items go to a ledger. A diagnoser looks for the cause before the third fix round' },
    { title: 'Commit', sub: 'one per bucket, hooks', actors: ['RUN'], hard: true, note: 'through the normal hooks, never --no-verify' },
    { title: 'Push', sub: 'feature branches only', actors: ['RUN'], hard: true, conditional: true, note: 'factory.mode pr only. pushConfirm ask waits for your yes' },
    { title: 'Pull request', sub: 'a stack', actors: ['RUN', 'AI'], conditional: true, note: 'pr mode only. The first one targets the default branch' },
    { title: 'Watch CI', sub: 'bottom layer first', actors: ['RUN', 'AI'], conditional: true, note: 'red: a fixer, up to factory.ciFixAttempts. Green: you merge' },
  ],
  loops: [
    { name: 'fail', from: 2, to: 1, y: LOOP_TOP + 44, arriveOffset: 0, color: COLOR.orange, limitX: lay8.centerX(3), label: 'FAIL: the real output goes to a fixer' },
    { name: 'changes', from: 3, to: 1, y: LOOP_TOP + 92, arriveOffset: -17, color: COLOR.blue, limitX: lay8.centerX(7), label: 'CHANGES: a fixer works on the findings, then the review runs again (3 rounds at most)' },
    { name: 'ci', from: 7, to: 1, y: LOOP_TOP + 140, arriveOffset: -34, color: COLOR.hard, limitX: WIDTH - 40, label: 'RED CI: the failed log goes to a fixer, then checks, review, commit and push' },
  ],
  height: 960,
  panel: {
    y: 490,
    title: 'Security, and what else the script does',
    rows: [
      ...FACTORY_SECURITY,
      { label: 'BEFORE', color: COLOR.solo, text: 'Preflight checks the plan and the programs and keys it needs. The plan audit warns when plan and design disagree. Design numbers are saved.' },
      { label: 'STUCK', color: COLOR.orange, text: 'Supervisor: a short worker for a blocker that no known repair covers (factory.supervisor, 1.5 dollars per call). Diagnoser: finds the cause before the third fix round.' },
      { label: 'SCREENS', color: COLOR.browser, text: 'With tests.e2e on: end-to-end tests and screenshots, design comparison pair by pair, and an interaction check that clicks through a web app.' },
      { label: 'MEMORY', color: COLOR.team, text: 'Open review items go to a ledger that you answer. The state is saved, so a stopped run goes on. A run log and token use per step are kept.' },
      { label: 'CONTROL', color: COLOR.blue, text: '--detach outlives the chat, --wait follows it, --answer replies to its question, --budget caps money. Autonomous mode (off by default) asks nothing.' },
      { label: 'SAFETY', color: COLOR.org, text: 'Workers start clean and get no secret-looking variables of your shell. A worker that commits or switches branches stops the run.' },
      { label: 'AFTER', color: COLOR.off, text: 'A final report of which design frames were built, then the run removes its leftovers (pr mode).' },
    ],
  },
  footer: 'It never merges or force-pushes. When it cannot go on, it stops with a report or a question for you.',
};

// ---- the end-to-end test and screenshot path ---------------------------------------------------------------------

const lay6e = layoutFor(6);
const E2E = {
  ariaLabel: 'End-to-end tests and screenshots: the bucket is marked E2E yes, a builder writes the tests, the orchestrator runs them, checks the screenshots, publishes them and puts them in the pull request',
  title: 'E2E tests and screenshots: an option for every profile',
  subtitle: 'Set tests.e2e to browser or native. It works with the factory on or off. Only buckets marked "E2E: yes" run it.',
  height: 720,
  stages: [
    { title: 'Mark', sub: 'E2E: yes bucket', actors: ['YOU', 'AI'], note: 'a Figma link makes the factory mark the bucket; a line you write wins. The preflight reads it' },
    { title: 'Write', sub: 'tests with the bucket', actors: ['AI'], note: 'the builder gets the project e2e command and writes the e2e tests together with the code' },
    { title: 'Run', sub: 'by the orchestrator', actors: ['AI', 'RUN'], hard: true, note: 'old PNGs deleted first, then the real command. No browser or device: stop and say what is missing' },
    { title: 'Look', sub: 'open one or two PNGs', actors: ['AI'], note: 'check the screenshot shows what the bucket promised, not only that the command passed' },
    { title: 'Publish', sub: 'factory-screenshots branch', actors: ['RUN'], conditional: true, note: 'factory pr mode: e2e-shots publish, linked by commit SHA. Otherwise the PNGs stay local' },
    { title: 'In the PR', sub: 'under Verification', actors: ['AI'], conditional: true, note: 'the command, its real result and the images. It says they were published, not seen in a browser' },
  ],
  loops: [
    { name: 'fail', from: 2, to: 1, y: LOOP_TOP + 44, arriveOffset: 0, color: COLOR.orange, limitX: lay6e.centerX(3), label: 'FAILS: real output to a new builder, 3 times at most' },
    { name: 'wrong', from: 3, to: 1, y: LOOP_TOP + 92, arriveOffset: -17, color: COLOR.blue, limitX: WIDTH - 40, label: 'THE PICTURE IS WRONG: back to the builder, then run it again' },
  ],
  panel: {
    y: 420,
    title: 'What each setting does',
    rows: [
      { label: 'BROWSER', text: 'Playwright in a headless browser. Proven (Playwright 1.65), including a live factory run with screenshots in the pull request.' },
      { label: 'NATIVE', text: 'Maestro against a simulator or device that you supply and run. Written from the documentation: not verified on a device, and never called verified.' },
      { label: 'OFF', text: 'tests.e2e = off (the default in every profile): no e2e step, nothing published. A pull request says "e2e not run" and why.' },
    ],
  },
  footer: 'The kit never turns e2e on by itself: it needs a tool installed in your project.',
};

const lay5 = layoutFor(5);
const EXPLAIN = {
  ariaLabel: 'Explainer: you ask, the assistant reads the source, picks the format you named or plain text, makes it, checks it and delivers it, and says what it did not verify',
  title: 'Explainer: understand something, and be able to check it',
  subtitle: 'The karpathy-explainer skill. Used at any step, in every profile. It changes no project code.',
  entry: 'you ask',
  height: 780,
  stages: [
    { title: 'Read', sub: 'the source', actors: ['AI'], note: 'facts first. Nothing the source does not support; added background is said to be added' },
    { title: 'Format', sub: 'yours, or text', actors: ['AI', 'YOU'], note: 'a plain "explain" gets text. Richer formats only when you ask; it asks which if unclear' },
    { title: 'Make', sub: 'one of five', actors: ['AI'], note: 'code, commands, numbers and versions stay exactly as written' },
    { title: 'Check', sub: 'open and look', actors: ['AI'], note: 'a page: try each control. A video or sheet: look at it for overlaps and cut-off text' },
    { title: 'Deliver', sub: 'with its limits', actors: ['AI'], note: 'says what was not verified or tested' },
  ],
  loops: [{ name: 'wrong', from: 3, to: 2, y: LOOP_TOP + 44, arriveOffset: 0, color: COLOR.orange, limitX: WIDTH - 40, label: 'SOMETHING IS WRONG: fix it, then check again' }],
  panel: {
    y: 420,
    title: 'The formats',
    rows: [
      { label: 'TEXT', color: COLOR.solo, text: 'Controlled English (about 80% of ASD-STE100), in your language. The default.' },
      { label: 'DIAGRAM', color: COLOR.blue, text: 'One question per diagram, about 12 nodes or fewer.' },
      { label: 'PAGE', color: COLOR.browser, text: 'A self-contained HTML page where you change something and see the effect.' },
      { label: 'VIDEO', color: COLOR.team, text: 'A narrated MP4. You approve the outline first. The narration text goes to an online voice service.' },
      { label: 'SHEET', color: COLOR.org, text: 'A one-page cheat sheet with labelled panels, to keep.' },
    ],
  },
  footer: 'Video is the one format that needs extra Python packages; the assistant asks before it installs one.',
};

// ---- security ----------------------------------------------------------------------------------------------------

const SECURITY = {
  ariaLabel: 'Where the security checks run: any time when you ask, while the assistant writes, before a commit, in a factory run, on every pull request and every week on GitHub',
  title: 'Security: where each check runs',
  subtitle: 'Six independent places. Use the ones that you want: each check has its own switch, and none of them needs the factory.',
  height: 700,
  stages: [
    { title: 'Any time', sub: '/wk-security-check', actors: ['YOU', 'AI', 'RUN'], note: 'the whole project, also an old one: every scan, one report, fixes that you approve' },
    { title: 'Write', sub: 'rule for safe code', actors: ['AI'], note: 'the assistant follows the rule; the reviewer looks at access, input, secrets and design' },
    { title: 'Commit', sub: 'secret scan', actors: ['RUN'], hard: true, note: 'a new password, token or key blocks the commit (with the pre-commit hook)' },
    { title: 'Factory run', sub: 'fix first, then scan', actors: ['RUN', 'AI'], conditional: true, note: 'only with the factory: upgrades packages first, then scans the change of each agent' },
    { title: 'Pull request', sub: 'GitHub', actors: ['RUN'], hard: true, conditional: true, note: 'red for a new serious problem. It stops the merge when you make it a required check' },
    { title: 'Every week', sub: 'GitHub', actors: ['RUN'], conditional: true, note: 'the whole project, because new vulnerabilities become known without a change' },
  ],
  loops: [],
  panel: {
    y: 330,
    title: 'What the scans look for',
    rows: [
      { label: 'PACKAGES', color: COLOR.hard, text: 'Known vulnerabilities and malicious packages in the lockfiles, C# included (OSV-Scanner). Names and versions go to OSV.dev, never source code.' },
      { label: 'SECRETS', color: COLOR.orange, text: 'Passwords, tokens and keys in every language (Gitleaks). Old commits too, when you ask for it with --history.' },
      { label: 'CODE', color: COLOR.blue, text: 'SQL or commands built from text, eval, unsafe HTML and similar in JavaScript, TypeScript and Python (Opengrep, Bandit). Not C#.' },
      { label: 'WORKFLOWS', color: COLOR.team, text: 'GitHub Actions without a fixed version, with too many rights, or with outside text in a script (zizmor).' },
      { label: 'NOT CHECKED', color: COLOR.off, text: 'What a scan could not check is named, and is never shown as clean.' },
      { label: 'LIMIT', color: COLOR.org, text: 'Scans know common mistakes only. They do not see, for example, that one user can open the data of another. Ask for the deeper review.' },
    ],
  },
  footer: 'A clean result does not prove that a project is safe.',
};

const SECURITY_CHECK = {
  ariaLabel: 'Security check by hand: you ask, the scans check the whole project, the assistant explains the findings with the most urgent first, you approve, it fixes on a separate branch, proves it with the scans and your tests, and reports what is left',
  title: 'Security check: any time, on any repository',
  subtitle: 'Ask "is this project secure?" or type /wk-security-check. It needs no factory and no plan. Checking changes nothing.',
  entry: 'you ask',
  height: 680,
  stages: [
    { title: 'Check', sub: 'every installed scan', actors: ['RUN'], note: 'packages, secrets, code and workflows of the whole project. Old commits when you want' },
    { title: 'Explain', sub: 'most urgent first', actors: ['AI'], note: 'what is wrong, where, what could happen. It reads the code and names likely false alarms' },
    { title: 'Approve', sub: 'you choose', actors: ['YOU'], note: 'nothing changes before this. You say which ones to fix, or all' },
    { title: 'Fix', sub: 'on a separate branch', actors: ['AI', 'RUN'], note: 'safe package upgrades by a script that undoes a bad one; code and workflows by the assistant' },
    { title: 'Prove', sub: 'scans and your tests', actors: ['RUN'], note: 'everything runs again. A fix that breaks a check that passed before is undone' },
    { title: 'Report', sub: 'with its limits', actors: ['AI'], note: 'what is fixed, what is left and why, what was not checked, and what only you can do' },
  ],
  loops: [{ name: 'fail', from: 4, to: 3, y: LOOP_TOP + 44, arriveOffset: 0, color: COLOR.orange, limitX: WIDTH - 40, label: 'STILL FOUND, OR A TEST FAILS: fix again, or undo' }],
  panel: {
    y: 420,
    title: 'What needs you',
    rows: [
      { label: 'LEAKED KEY', color: COLOR.hard, text: 'Revoke or replace it where it was made. Taking it out of the files is not enough once it was pushed or shared.' },
      { label: 'MAJOR UPGRADE', color: COLOR.orange, text: 'A fix that needs a new major version can break the project, so the assistant asks first.' },
      { label: 'DEEPER REVIEW', color: COLOR.team, text: 'Only when you ask for it: the assistant reads the code for missing access checks and similar. It uses far more tokens.' },
    ],
  },
  footer: 'It never pushes, merges or rewrites the git history. Without an assistant: node scripts/security-check.mjs',
};

export const DIAGRAMS = {
  explain: EXPLAIN,
  security: SECURITY,
  'security-check': SECURITY_CHECK,
  solo: SOLO,
  team: TEAM,
  org: ORG,
  tdd: TDD,
  'factory-solo': FACTORY_SOLO,
  'factory-team': FACTORY_TEAM,
  'factory-org': FACTORY_ORG,
  'factory-script': FACTORY_SCRIPT,
  e2e: E2E,
};

export function renderAll() {
  return Object.fromEntries(Object.entries(DIAGRAMS).map(([name, spec]) => [`flow-${name}.svg`, buildDiagram(spec)]));
}

/** True when started directly, also through a symlink or a short Windows path (see the shipped scripts). */
function startedDirectly() {
  try {
    return realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (process.argv[1] && startedDirectly()) {
  mkdirSync(OUT_DIR, { recursive: true });
  for (const [file, svg] of Object.entries(renderAll())) {
    writeFileSync(join(OUT_DIR, file), svg);
    console.log(`wrote docs/diagrams/${file} (${svg.length} bytes)`);
  }
}

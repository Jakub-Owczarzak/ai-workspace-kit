import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditPlan, formatAudit } from './plan-audit.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'plan-audit.mjs');

const text = (id, characters) => ({ id, name: characters, type: 'TEXT', text: { characters } });
const frame = (id, name, width, children = []) => ({ id, name, type: 'FRAME', width, height: 800, children });
const SPEC = {
  source: { fileKey: 'k', nodes: ['1:1'] },
  frames: [
    {
      id: '1:1', name: 'Main view', type: 'SECTION', children: [
        frame('10:1', 'Desktop 1920 · Table', 1920, [text('10:2', 'Set your discount rate')]),
        frame('10:3', 'Mobile 360 · Table', 360, [text('10:4', 'Coming soon')]),
        text('10:5', 'a label on the canvas'),
      ],
    },
  ],
};

const plan = ({ anchor = '- **Entry point**: `/` shows the main table.', buckets = [], extra = '' } = {}) => [
  '# Plan: audit',
  '',
  '## Intent Anchor',
  anchor,
  '',
  '- Sources: figma abcdefghijklmnopqrstuv nodes 1:1',
  extra,
  '## Bucket map',
  '| # | Bucket | Output | Status |',
  '|---|---|---|---|',
  ...buckets.map((bucket, index) => `| ${index + 1} | Part ${index + 1} | a screen | ${bucket.status ?? 'todo'} |`),
  '',
  ...buckets.flatMap((bucket, index) => [`**Bucket ${index + 1}: Part ${index + 1}**`, ...bucket.lines, '']),
].join('\n');

const BOTH = { lines: ['- Done when: the table matches at 1920 and 360', '- Design: design/table', '- Design nodes: 10:1, 10:3', '- E2E: yes'] };
const of = (result, type) => result.warnings.filter((warning) => warning.type === type).map((warning) => warning.text);

describe('the plan audit: frames and buckets', () => {
  it('lists each frame of a section with the buckets that name it, and no canvas label', () => {
    const result = auditPlan({ planText: plan({ buckets: [BOTH] }), spec: SPEC });
    assert.deepEqual(result.frames.map((entry) => [entry.id, entry.width, entry.buckets]), [['10:1', 1920, ['1']], ['10:3', 360, ['1']]]);
    assert.deepEqual(result.warnings, []);
  });

  it('warns about a frame no bucket names and no line puts out of scope', () => {
    const result = auditPlan({ planText: plan({ buckets: [{ lines: ['- Design: design/table', '- Design nodes: 10-1', '- Done when: matches at 1920'] }] }), spec: SPEC });
    assert.equal(of(result, 'frame-uncovered').length, 1);
    assert.match(of(result, 'frame-uncovered')[0], /10:3 .*Mobile 360 · Table/);
  });

  it('accepts an "Out of scope" line, and a list under an "Out of scope" heading', () => {
    const one = { lines: ['- Design: design/table', '- Design nodes: 10:1', '- Done when: matches at 1920'] };
    for (const extra of ['- Out of scope: 10:3 (the phone screen)', '## Out of scope\n- 10:3 the phone screen\n']) {
      const result = auditPlan({ planText: plan({ buckets: [one], extra }), spec: SPEC });
      assert.deepEqual(of(result, 'frame-uncovered'), [], extra);
      assert.equal(result.frames[1].outOfScope, true);
    }
  });

  it('counts a frame a bucket names with a Figma link', () => {
    const link = (id) => `[frame](https://www.figma.com/design/abc/App?node-id=${id}&m=dev)`;
    const lines = [`- Done when: matches ${link('10-1')} at 1920 and ${link('10-3')} at 360`];
    const result = auditPlan({ planText: plan({ buckets: [{ lines }] }), spec: SPEC });
    assert.deepEqual(result.frames.map((entry) => [entry.id, entry.buckets]), [['10:1', ['1']], ['10:3', ['1']]]);
    assert.deepEqual(of(result, 'frame-uncovered'), []);
  });

  it('counts a bucket that names the whole section, and a bucket already done', () => {
    const result = auditPlan({ planText: plan({ buckets: [{ status: 'done', lines: ['- Design nodes: 1:1'] }] }), spec: SPEC });
    assert.deepEqual(of(result, 'frame-uncovered'), []);
  });

  it('says that nothing was compared when the plan names sources that were never read', () => {
    const result = auditPlan({ planText: plan({ buckets: [BOTH] }), spec: null });
    assert.equal(of(result, 'no-design-values').length, 1);
    assert.deepEqual(result.frames, []);
  });
});

describe('the plan audit: the entry point', () => {
  it('asks what the start page shows when the plan does not say', () => {
    for (const anchor of ['- Goal: a table.', '- **Entry point**: the main view.', '- **Entry point**: `/`']) {
      const result = auditPlan({ planText: plan({ anchor, buckets: [BOTH] }), spec: SPEC });
      assert.equal(of(result, 'entry-point-route').length, 1, anchor);
    }
  });

  it('is quiet for a plan with no screens', () => {
    const result = auditPlan({ planText: plan({ anchor: '- Goal: a script.', buckets: [{ lines: ['- Done when: it runs'] }] }), spec: null });
    assert.deepEqual(of(result, 'entry-point-route'), []);
  });
});

describe('the plan audit: widths and quoted labels the design does not have', () => {
  it('warns about a screen width no frame has, and not about other numbers', () => {
    const result = auditPlan({ planText: plan({ buckets: [{ lines: [...BOTH.lines, '- Goal: 1500 rows in 2000 ms, also at 1440 and 360'] }] }), spec: SPEC });
    assert.equal(of(result, 'width-not-drawn').length, 1);
    assert.match(of(result, 'width-not-drawn')[0], /1440.*bucket 1/);
  });

  it('warns about a quoted label no frame has; case and line breaks do not matter', () => {
    const lines = [...BOTH.lines, '- Goal: show "set your  discount rate", "Coming soon" and “No data”', '- Journeys: open `/` -> search "zzz"', '- Review focus: "this sentence is a remark and not a label"'];
    const result = auditPlan({ planText: plan({ buckets: [{ lines }] }), spec: SPEC });
    assert.equal(of(result, 'label-not-drawn').length, 1, of(result, 'label-not-drawn').join('\n'));
    assert.match(of(result, 'label-not-drawn')[0], /"No data".*bucket 1/);
  });

  it('knows a typed text wherever it is quoted again, and a text the plan says must be gone', () => {
    const lines = [...BOTH.lines, '- Journeys: open `/` -> type "zzz" -> the no-results state', '- Verify by: "zzz" finds nothing; there is no "Loading rows" left'];
    assert.deepEqual(of(auditPlan({ planText: plan({ buckets: [{ lines }] }), spec: SPEC }), 'label-not-drawn'), []);
  });

  it('does not check the text of a bucket already done', () => {
    const result = auditPlan({ planText: plan({ buckets: [BOTH, { status: 'done', lines: ['- Goal: "No data" at 1440'] }] }), spec: SPEC });
    assert.deepEqual(result.warnings, []);
  });
});

describe('the plan audit: which widths a bucket compares', () => {
  it('warns about a design bucket that names no width', () => {
    const result = auditPlan({ planText: plan({ buckets: [{ lines: ['- Design: design/table', '- Design nodes: 10:1, 10:3', '- Done when: it matches'] }] }), spec: SPEC });
    assert.equal(of(result, 'widths-not-said').length, 1);
    assert.match(of(result, 'widths-not-said')[0], /bucket 1.*360, 1920/);
  });

  it('warns about a reference image whose width the bucket text never names', () => {
    const lines = ['- Design: design/table', '- Design nodes: 10:1, 10:3', '- Design images: 10:1 = table-web-1920-dark, 10:3 = table-phone-360-dark', '- Done when: it matches at 1920'];
    const result = auditPlan({ planText: plan({ buckets: [{ lines }] }), spec: SPEC });
    assert.equal(of(result, 'widths-not-said').length, 1);
    assert.match(of(result, 'widths-not-said')[0], /bucket 1.*: 360/);
  });

  it('asks a bucket about a shared component to name every drawn width, or to say it is not compared', () => {
    const shared = ['- Goal: change the shared header', '- Done when: matches at 1920'];
    const result = auditPlan({ planText: plan({ buckets: [BOTH, { lines: shared }] }), spec: SPEC });
    assert.equal(of(result, 'shared-widths').length, 1);
    assert.match(of(result, 'shared-widths')[0], /bucket 2.*360/);
    const said = auditPlan({ planText: plan({ buckets: [BOTH, { lines: [...shared, '- 360: not compared'] }] }), spec: SPEC });
    assert.deepEqual(of(said, 'shared-widths'), []);
  });

  it('does not ask a backend bucket that only says "shared" (a shared handler guard) about widths', () => {
    const backend = ['- Goal: server handlers', '- Steps: 1. a shared handler guard for every admin function', '- Done when: a regular user is refused'];
    const result = auditPlan({ planText: plan({ buckets: [BOTH, { lines: backend }] }), spec: SPEC });
    assert.deepEqual(of(result, 'shared-widths'), []);
  });
});

describe('the plan audit: how many items something has', () => {
  const item = (id, label) => ({ id, name: 'Item', type: 'INSTANCE', children: [{ id: `${id}0`, name: 'icon', type: 'VECTOR' }, text(`${id}1`, label)] });
  const nav = { id: '20:1', name: 'Top navigation', type: 'FRAME', children: [{ id: '20:2', name: 'row', type: 'FRAME', children: ['a', 'b', 'c', 'd', 'e', 'f'].map((label, index) => item(`21:${index}`, label)) }, { id: '20:3', name: 'old item', type: 'INSTANCE', visible: false, children: [text('20:4', 'gone')] }] };
  const tabs = { id: '30:1', name: 'Tabs', type: 'FRAME', children: ['Values', 'Charts', 'Notes'].map((label, index) => item(`31:${index}`, label)) };
  const spec = { ...SPEC, frames: [frame('10:1', 'Desktop 1920 · Table', 1920, [nav, tabs])] };
  const counts = (...lines) => of(auditPlan({ planText: plan({ buckets: [{ lines: ['- Design: design/table', '- Design nodes: 10:1', '- Done when: matches at 1920', ...lines] }] }), spec }), 'count-differs');

  it('warns when the plan names another number than the design draws', () => {
    for (const line of ['- Goal: a navigation with four items', '- Goal: 4 nav items']) {
      assert.equal(counts(line).length, 1, line);
      assert.match(counts(line)[0], /4[\s\S]*"Top navigation"[\s\S]*6[\s\S]*bucket 1/);
    }
    assert.match(counts('- Verify by: both 2 tabs switch')[0], /2[\s\S]*"Tabs"[\s\S]*3/);
  });

  it('is quiet when the numbers agree, for a part of them, and where the design has no such container', () => {
    assert.deepEqual(counts('- Goal: 6 nav items and the 3 tabs', '- Verify by: the first two tabs switch', '- Goal: five rows of 7 columns'), []);
    assert.deepEqual(of(auditPlan({ planText: plan({ buckets: [{ lines: [...BOTH.lines, '- Goal: 4 nav items'] }] }), spec: SPEC }), 'count-differs'), []);
  });
});

describe('the plan audit as a report and a command', () => {
  const roots = [];
  afterEach(() => { while (roots.length) rmSync(roots.pop(), { recursive: true, force: true }); });
  const project = (planText) => {
    const root = mkdtempSync(join(tmpdir(), 'plan-audit-'));
    roots.push(root);
    if (planText) writeFileSync(join(root, 'PLAN.md'), planText);
    mkdirSync(join(root, 'design'));
    writeFileSync(join(root, 'design', 'figma-spec.json'), JSON.stringify(SPEC));
    return root;
  };
  const run = (root) => spawnSync(process.execPath, [SCRIPT, '--root', root], { encoding: 'utf8' });

  it('formats the frames and the warnings', () => {
    const report = formatAudit(auditPlan({ planText: plan({ buckets: [{ lines: ['- Design nodes: 10:1'] }] }), spec: SPEC }));
    assert.match(report, /\| 10:1 \| Desktop 1920 · Table \| 1920 \| 1 \|/);
    assert.match(report, /\| 10:3 \| Mobile 360 · Table \| 360 \| \*\*none\*\* \|/);
    assert.match(report, /## Warnings/);
  });

  it('writes the report and exits 0 even with warnings', () => {
    const root = project(plan({ buckets: [{ lines: ['- Design nodes: 10:1'] }] }));
    const result = run(root);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /10:3/);
    assert.match(readFileSync(join(root, '.claude', 'factory', 'plan-audit.md'), 'utf8'), /10:3/);
  });

  it('exits 1 without a PLAN.md', () => {
    const root = project(null);
    assert.equal(run(root).status, 1);
    assert.equal(existsSync(join(root, '.claude', 'factory', 'plan-audit.md')), false);
  });
});

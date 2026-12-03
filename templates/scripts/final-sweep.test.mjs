import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { coverage, formatSweep, withSweepSection } from './final-sweep.mjs';

const PLAN = [
  '# Plan: sweep', '', '## Bucket map', '| # | Bucket | Output | Status |', '|---|---|---|---|',
  '| 1 | Table | a screen | done |', '| 2 | Phone | a screen | todo |', '',
  '**Bucket 1: Table**', '- Design nodes: 10:1, 10:5', '- Design images: 10-1 = table-web-1920-dark, 10:5 = empty-web-1920-dark', '',
  '**Bucket 2: Phone**', '- Design nodes: 10:3', '',
].join('\n');
const FRAMES = [
  { id: '10:1', name: 'Desktop · Table', buckets: ['1'], outOfScope: false },
  { id: '10:5', name: 'Desktop · Empty', buckets: ['1'], outOfScope: false },
  { id: '10:3', name: 'Mobile · Table', buckets: ['2'], outOfScope: false },
  { id: '10:7', name: 'Old', buckets: [], outOfScope: true },
  { id: '10:9', name: 'Settings', buckets: [], outOfScope: false },
];
const rows = () => coverage({ frames: FRAMES, planText: PLAN, shots: { 1: ['.claude/factory/shots/1/table-web-1920-dark.png'] } });

describe('the final sweep: every design frame', () => {
  it('says for each frame whether it was built, and with which screenshot', () => {
    assert.deepEqual(rows().map((row) => [row.id, row.state]), [
      ['10:1', 'built in bucket 1: .claude/factory/shots/1/table-web-1920-dark.png'],
      ['10:5', 'built in bucket 1, no screenshot of this frame'],
      ['10:3', 'not built: bucket 2 is not done'],
      ['10:7', 'out of scope'],
      ['10:9', 'not built: in no bucket'],
    ]);
  });
});

describe('the final sweep: the report', () => {
  const crawl = { complete: true, report: '.claude/factory/crawl/final/crawl.md', findings: ['dead-control: "Export" on / at 1920: nothing happens'] };

  it('lists what is not built and what the last crawl found, and counts the rest', () => {
    const text = formatSweep({ rows: rows(), crawl });
    assert.match(text, /5 design frame\(s\): 2 built, 2 not built, 1 out of scope/);
    assert.match(text, /10:3 Mobile · Table: not built: bucket 2 is not done/);
    assert.match(text, /10:5 [^\n]*no screenshot of this frame/);
    assert.match(text, /dead-control: "Export"/);
  });

  it('says when there are no frames, and when the crawl did not finish', () => {
    const text = formatSweep({ rows: [], crawl: { ...crawl, complete: false, findings: [] } });
    assert.doesNotMatch(text, /design frame/);
    assert.match(text, /did not finish/);
  });

  it('goes into a pull request text once, before the token usage', () => {
    const once = withSweepSection('## Title\n\n### Known gaps\n- None known.\n\n### Token usage\n\nx\n', 'First.');
    const twice = withSweepSection(once, 'Second.');
    assert.equal(twice.match(/### Final sweep/g).length, 1);
    assert.doesNotMatch(twice, /First\./);
    assert.match(twice, /None known\.\n\n### Final sweep\n\nSecond\.\n\n### Token usage/);
    assert.match(withSweepSection('## Title\n', 'Only.'), /## Title\n\n### Final sweep\n\nOnly\.\n$/);
  });
});

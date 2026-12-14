import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { carriedLines, collectItems, ownerLines, renderLedger, reviewerAnswers, reviewerLedgerText, updateLedger } from './factory-ledger.mjs';

const REVIEW = [
  'Blocking findings',
  '',
  'Other findings',
  '1. [nit] `src/a.ts:3` the name is short.',
  '2. [nit] `src/b.ts:9` unverified: the red test run was not in the handoff.',
  '3. [nit] `src/c.ts` Cannot verify: `npm run e2e` needs a device.',
  '',
  'Not checked: the app on a real phone',
  '- Polish texts',
  '  in the dark theme',
  '- none',
  '',
  'Blocking: 0',
].join('\n');

const texts = (items) => items.map((item) => `${item.kind}: ${item.text}`);

describe('what goes into the carry-forward ledger', () => {
  it('takes unverified and cannot-verify findings and every "Not checked" line, but no plain nit', () => {
    assert.deepEqual(texts(collectItems(REVIEW)), [
      'unverified: `src/b.ts:9` unverified: the red test run was not in the handoff.',
      'cannot verify: `src/c.ts` Cannot verify: `npm run e2e` needs a device.',
      'not checked: the app on a real phone',
      'not checked: Polish texts in the dark theme',
    ]);
  });

  it('takes the bugs left unfixed and the problems in old code', () => {
    const items = collectItems('Not checked: nothing.\nBlocking: 0', { leftBugs: ['[bug] `src/a.ts:1` wrong sum'], preExisting: ['[pre-existing] `src/old.ts:2` leaks'] });
    assert.deepEqual(texts(items), ['bug: `src/a.ts:1` wrong sum', 'pre-existing: `src/old.ts:2` leaks']);
  });

  it('reads the "Not checked" list of each part of a split review, and stops at the next heading', () => {
    const joined = '## Part 1 of 2\n\nNot checked:\n- sound\n\n## Part 2 of 2\n\nCompared:\n- a.png <-> b.png: same\nNot checked: print layout\nLedger:\n- L1: open: still there\nBlocking: 0';
    assert.deepEqual(texts(collectItems(joined)), ['not checked: sound', 'not checked: print layout']);
    assert.deepEqual(texts(collectItems('Not checked: nothing further for these three pairs.\n\nBlocking: 0')), []);
  });
});

describe('the answers to ledger items', () => {
  it('reads what the reviewer closes or lists again, and only in these forms', () => {
    const answers = reviewerAnswers('Ledger\n- L1: closed: fixed in `src/a.ts`\n- L2: open: still there\nL3 - closed - gone\nWe closed L4 earlier.');
    assert.deepEqual([...answers].map(([id, answer]) => [id, answer.state, answer.reason]), [['L1', 'closed', 'fixed in `src/a.ts`'], ['L2', 'open', 'still there'], ['L3', 'closed', 'gone']]);
  });

  it('reads the owner\'s lines', () => {
    assert.deepEqual([...ownerLines('Some text.\nL1: accepted\n- Ledger L2: keep open (next release)\nL3: maybe')], [['L1', 'accepted'], ['L2', 'keep open']]);
  });
});

describe('the ledger over several buckets', () => {
  const bug = '[bug] `src/a.ts:1` wrong sum';
  const quiet = 'Blocking: 0';

  it('lets an item stay open for one bucket, then holds the next commit until it is answered', () => {
    const state = {};
    assert.deepEqual(updateLedger(state, { bucket: '1', reviewText: quiet, leftBugs: [bug] }).overdue, []);
    assert.deepEqual(updateLedger(state, { bucket: '2', reviewText: quiet }).overdue, []);
    const third = updateLedger(state, { bucket: '3', reviewText: quiet });
    assert.deepEqual(third.overdue.map((item) => item.id), ['L1']);
    assert.deepEqual(updateLedger(state, { bucket: '3', reviewText: quiet, ownerText: ['L1: accepted'] }).overdue, []);
    assert.equal(state.ledger.items[0].status, 'accepted');
  });

  it('keeps an item the owner wants kept listed, without holding commits', () => {
    const state = {};
    updateLedger(state, { bucket: '1', reviewText: quiet, leftBugs: [bug] });
    updateLedger(state, { bucket: '2', reviewText: quiet });
    assert.deepEqual(updateLedger(state, { bucket: '3', reviewText: quiet, ownerText: ['L1: keep open'] }).overdue, []);
    assert.deepEqual(updateLedger(state, { bucket: '4', reviewText: quiet }).overdue, []);
    assert.equal(state.ledger.items[0].status, 'open');
    assert.equal(carriedLines(state.ledger, ['4']).length, 1);
    assert.match(renderLedger(state.ledger), /open \(kept by an answers file\)/, 'the script cannot tell who wrote the file');
  });

  it('with full autonomy keeps old items that are not bugs open by the autonomy rule, and still holds the commit for a bug', () => {
    const state = {};
    updateLedger(state, { bucket: '1', reviewText: REVIEW, leftBugs: [bug], preExisting: ['[pre-existing] `src/old.ts:2` leaks'], autonomy: 'full' });
    updateLedger(state, { bucket: '2', reviewText: quiet, autonomy: 'full' });
    const third = updateLedger(state, { bucket: '3', reviewText: quiet, autonomy: 'full' });
    assert.deepEqual(third.overdue.map((item) => item.kind), ['bug']);
    assert.deepEqual(third.autoKept.map((item) => item.kind), ['pre-existing'], 'doubts and "not checked" lines never hold, so there is nothing to keep');
    assert.ok(third.autoKept.every((item) => item.kind !== 'bug' && item.keptBy === 'autonomy' && item.status === 'open'));
    assert.deepEqual(updateLedger(state, { bucket: '3', reviewText: quiet, autonomy: 'full' }).autoKept, [], 'asked again, nothing is kept twice');
    assert.match(renderLedger(state.ledger), /open \(kept by the autonomy rule: yours to decide at the end\)/);
    assert.ok(carriedLines(state.ledger, ['4']).some((line) => /kept open by the autonomy rule, not answered by anyone/.test(line)));
    // Without full autonomy the old-code finding holds the commit too; what nobody could check never does.
    const off = {};
    updateLedger(off, { bucket: '1', reviewText: REVIEW, leftBugs: [bug], preExisting: ['[pre-existing] `src/old.ts:2` leaks'] });
    updateLedger(off, { bucket: '2', reviewText: quiet });
    const held = updateLedger(off, { bucket: '3', reviewText: quiet });
    assert.deepEqual(held.overdue.map((item) => item.kind), ['bug', 'pre-existing']);
    assert.equal(held.autoKept.length, 0);
    assert.equal(off.ledger.items.filter((item) => item.status === 'open').length, 6, 'the doubts stay listed');
    // The owner can still answer the bug.
    assert.deepEqual(updateLedger(state, { bucket: '3', reviewText: quiet, ownerText: ['L1: accepted'], autonomy: 'full' }).overdue, []);
  });

  it('closes an item a later reviewer closes, but not one the bucket\'s own reviewer closes', () => {
    const state = {};
    updateLedger(state, { bucket: '1', reviewText: 'Ledger\n- L1: closed: no\nBlocking: 0', leftBugs: [bug] });
    assert.equal(state.ledger.items[0].status, 'open');
    updateLedger(state, { bucket: '2', reviewText: 'Ledger\n- L1: closed: fixed\nBlocking: 0' });
    assert.deepEqual([state.ledger.items[0].status, state.ledger.items[0].closedIn, state.ledger.items[0].note], ['closed', '2', 'fixed']);
    assert.deepEqual(updateLedger(state, { bucket: '3', reviewText: quiet }).overdue, []);
  });

  it('adds an item once: on a restart, and when a later review raises the same thing again', () => {
    const state = {};
    updateLedger(state, { bucket: '1', reviewText: 'Not checked: a real phone\nBlocking: 0' });
    updateLedger(state, { bucket: '1', reviewText: 'Not checked: a real phone\nBlocking: 0' });
    updateLedger(state, { bucket: '2', reviewText: 'Not checked: A real  phone.\nBlocking: 0' });
    assert.equal(state.ledger.items.length, 1);
    updateLedger(state, { bucket: '2', reviewText: 'Ledger\n- L1: closed: checked\nBlocking: 0' });
    updateLedger(state, { bucket: '3', reviewText: 'Not checked: a real phone\nBlocking: 0' });
    assert.deepEqual(state.ledger.items.map((item) => item.id), ['L1', 'L2']);
  });

  it('gives the next reviewer the open items, lists carried ones for the pull request, and writes the whole ledger', () => {
    const state = {};
    updateLedger(state, { bucket: '1', reviewText: quiet, leftBugs: [bug] });
    const asked = reviewerLedgerText(state.ledger, '2');
    assert.match(asked, /L1 \(bucket 1, bug\): `src\/a\.ts:1` wrong sum/);
    assert.match(asked, /`Ledger`/);
    assert.equal(reviewerLedgerText(state.ledger, '1'), '', 'a bucket is not asked about its own items');
    assert.deepEqual(carriedLines(state.ledger, ['1']), []);
    assert.match(carriedLines(state.ledger, ['2'])[0], /^Carried forward L1 \(bucket 1, bug\): /);
    assert.match(renderLedger(state.ledger), /\| L1 \| 1 \| bug \| open \|/);
  });
});

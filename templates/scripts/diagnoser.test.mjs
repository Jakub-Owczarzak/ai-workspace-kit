import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DIAGNOSER_RULES, diagnoserTask, diagnoserWorker, withDiagnosis } from './diagnoser.mjs';

const BASE = { id: '3', name: 'Orders', reviewText: 'Blocking findings\n1. `app/orders.py:12` the total is wrong\n\nBlocking: 1', handoff: '.claude/factory/handoff/3.md' };
const UI_WORDS = /screenshot|design|browser|crawl|pixel/i;

describe('the diagnoser\'s task', () => {
  it('names the findings, the staged change and the handoff, and asks for an exact instruction', () => {
    const task = diagnoserTask(BASE);
    assert.match(task, /bucket 3 \(Orders\)/);
    assert.match(task, /`app\/orders\.py:12` the total is wrong/);
    assert.match(task, /git diff --cached/);
    assert.match(task, /\.claude\/factory\/handoff\/3\.md/);
    assert.match(DIAGNOSER_RULES, /change no files/i);
    assert.match(DIAGNOSER_RULES, /file.*what.*why/is);
  });

  it('says nothing about screens in a project that has none', () => {
    assert.doesNotMatch(`${DIAGNOSER_RULES}\n${diagnoserTask(BASE)}`, UI_WORDS);
  });

  it('adds screenshots, design images and measured styles only where they exist', () => {
    const task = diagnoserTask({ ...BASE, shots: ['e2e-out/home-web-1440-light.png'], references: ['design/home/web-1440-light.png'], styles: '.claude/factory/crawl/3/crawl.json' });
    assert.match(task, /e2e-out\/home-web-1440-light\.png/);
    assert.match(task, /design\/home\/web-1440-light\.png/);
    assert.match(task, /crawl\.json/);
    assert.match(task, /only buttons, links, tabs and column headers/);
  });
});

describe('the diagnoser\'s worker', () => {
  const reviewer = { command: ['claude', '-p', '--max-budget-usd', '0.4'], timeoutSeconds: 900, tool: 'claude' };

  it('is the one set for it, as it is', () => {
    const own = { command: ['x', '--max-budget-usd', '0.2'] };
    assert.equal(diagnoserWorker({ diagnoser: own, reviewer }), own);
  });

  it('is otherwise the reviewer, capped at 1.5 dollars', () => {
    const worker = diagnoserWorker({ reviewer });
    assert.deepEqual(worker.command, ['claude', '-p', '--max-budget-usd', '1.5']);
    assert.deepEqual(reviewer.command.at(-1), '0.4', 'the reviewer keeps its own cap');
  });

  it('is nobody without a reviewer', () => {
    assert.equal(diagnoserWorker({ builder: reviewer }), null);
  });
});

describe('the fixer\'s task after a diagnosis', () => {
  it('puts the instruction before the review findings', () => {
    const text = withDiagnosis('the review', 'In `app/orders.py` use the sum of the lines.');
    assert.ok(text.indexOf('use the sum of the lines') < text.indexOf('the review'));
    assert.equal(withDiagnosis('the review', null), 'the review');
  });
});

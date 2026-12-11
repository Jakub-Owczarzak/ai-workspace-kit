// The planner skill's examples must be a plan the factory accepts. Run: node --test lib/planner-format.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  bucketE2e,
  bucketPlanProblems,
  journeyNotes,
  parseBucketMap,
  planProblems,
} from '../templates/scripts/factory-guard.mjs';
import { completePlan } from '../templates/scripts/plan-complete.mjs';

const skill = readFileSync(new URL('../skills/goal-first-planner/SKILL.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n');

const example = (start) => {
  const block = [...skill.matchAll(/^```\n([\s\S]*?)^```$/gm)].map((match) => match[1]).find((text) => text.startsWith(start));
  assert.ok(block, `the planner skill has no example starting with ${start}`);
  return block;
};

const fill = (block, label, value) => block.replace(new RegExp(`^(.*${label}:(?:\\*\\*)? ).*$`, 'm'), `$1${value}`);

const anchor = fill(fill(example('## Intent Anchor'), 'Goal', 'Ship it.'), 'Entry point', '/');
const map = example('## Bucket Map').replace('<name>', 'First screen').replace('<what you can see or test>', 'a screen');
const bucket = ['Done when', 'Journeys', 'Figma'].reduce(
  (block, label) => fill(block, label, label === 'Figma' ? 'https://www.figma.com/design/n5iABADfx4c0Ju4OW6KcmE/App?node-id=1-2' : 'open / and see it'),
  example('**Bucket 1:').replace('<name>', 'First screen'),
);
const plan = `# Plan\n\n${anchor}\n${map}\n## Current bucket\n\n${bucket}`;
const spec = { frames: [{ id: '1:2', name: 'First screen', width: 1440 }] };

describe('the planner skill writes what the factory reads', () => {
  it('gives a plan with no problems', () => {
    assert.deepEqual(planProblems(plan), []);
    assert.deepEqual(bucketPlanProblems(plan), []);
  });

  it('gives a bucket map whose rows are pending until marked done', () => {
    assert.deepEqual(parseBucketMap(plan).map(({ status, pending }) => ({ status, pending })), [{ status: 'todo', pending: true }]);
  });

  it('asks for no technical line: the factory fills them in from the Figma link', () => {
    assert.doesNotMatch(bucket, /^- (?:E2E|TDD|Verify by|Design|Design images|Design nodes):/m);
    const { planText } = completePlan(plan, { spec, canCompare: true });
    assert.equal(bucketE2e(planText, '1'), true);
    assert.deepEqual(journeyNotes(planText, [{ id: '1', name: 'First screen', e2e: true }]), []);
  });

  it('still reads a goal written without bold, but not a bucket goal in its place', () => {
    assert.deepEqual(planProblems(plan.replace('**Goal:**', 'Goal:')), []);
    assert.match(planProblems(plan.replace('**Goal:** Ship it.', ''))[0], /no goal/);
  });
});

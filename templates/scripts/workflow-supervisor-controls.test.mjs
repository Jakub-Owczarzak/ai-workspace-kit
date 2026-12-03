import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONTROL_SPECS, PROFILES, loadWorkflowConfig } from './workflow-config.mjs';

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});
const project = (workflow) => {
  const root = mkdtempSync(join(tmpdir(), 'supervisor-controls-'));
  roots.push(root);
  if (workflow) {
    mkdirSync(join(root, '.claude'), { recursive: true });
    writeFileSync(join(root, '.claude', 'workflow.json'), JSON.stringify(workflow));
  }
  return root;
};
const NAMES = ['factory.supervisor', 'factory.supervisorCalls', 'factory.supervisorBudgetUsd'];

describe('the supervisor controls', () => {
  it('exist, with their environment names', () => {
    assert.deepEqual(NAMES.map((name) => CONTROL_SPECS[name].env), ['FACTORY_SUPERVISOR', 'FACTORY_SUPERVISOR_CALLS', 'FACTORY_SUPERVISOR_BUDGET_USD']);
    assert.deepEqual(CONTROL_SPECS['factory.supervisor'].allowed, ['on', 'off']);
  });
  it('are on, with no call limit and 1.5 dollars a call, in every profile', () => {
    for (const profile of ['solo', 'team', 'org']) {
      assert.deepEqual(NAMES.map((name) => PROFILES[profile][name]), ['on', 0, 1.5], profile);
    }
  });
  it('are read from workflow.json overrides, with 0 for no limit, and the environment wins', () => {
    const root = project({ profile: 'solo', overrides: { 'factory.supervisorCalls': 0, 'factory.supervisorBudgetUsd': 5, 'factory.supervisor': 'off' } });
    const config = loadWorkflowConfig(root, {});
    assert.equal(config.controls['factory.supervisorCalls'].value, 0);
    assert.equal(config.controls['factory.supervisorBudgetUsd'].value, 5);
    assert.equal(config.controls['factory.supervisor'].value, 'off');
    assert.deepEqual(config.warnings, []);
    const env = loadWorkflowConfig(root, { FACTORY_SUPERVISOR: 'on', FACTORY_SUPERVISOR_CALLS: '7' });
    assert.equal(env.controls['factory.supervisor'].value, 'on');
    assert.equal(env.controls['factory.supervisorCalls'].value, 7);
  });
  it('refuse a value that is not allowed', () => {
    const config = loadWorkflowConfig(project({ profile: 'solo', overrides: { 'factory.supervisor': 'maybe', 'factory.supervisorCalls': -1 } }), {});
    assert.equal(config.controls['factory.supervisor'].value, 'on', 'the default stays');
    assert.equal(config.controls['factory.supervisorCalls'].value, 0);
    assert.ok(config.warnings.length >= 1);
  });
});

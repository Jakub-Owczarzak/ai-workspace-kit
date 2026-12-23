// Run: node --test templates/scripts/factory-run-worker-env-run.test.mjs
// The filter is for model workers only; the source check keeps the project's own commands on the whole environment.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('the worker environment filter applies only when a model worker is named', () => {
  const source = readFileSync(new URL('./factory-run.mjs', import.meta.url), 'utf8');
  assert.match(source, /const childEnv = worker \? workerEnvironment\(.+\)\.env : \{ \.\.\.process\.env, \.\.\.env \};/);
});

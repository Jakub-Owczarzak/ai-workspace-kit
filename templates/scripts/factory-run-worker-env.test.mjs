// Run: node --test templates/scripts/factory-run-worker-env.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { workerEnvironment } from './factory-run.mjs';

const shell = {
  PATH: '/bin',
  STRIPE_SECRET_KEY: 'a',
  SUPABASE_SERVICE_ROLE_KEY: 'b',
  DATABASE_URL: 'c',
  GH_TOKEN: 'd',
  NPM_TOKEN: 'e',
  ANTHROPIC_API_KEY: 'f',
  OPENAI_API_KEY: 'g',
  AWS_SECRET_ACCESS_KEY: 'h',
  MAX_THINKING_TOKENS: '100',
};
const claude = { tool: 'claude', command: ['claude', '-p'] };

test('a Claude worker keeps its own sign-in and ordinary variables, not the other secrets', () => {
  const { env, held } = workerEnvironment(shell, { worker: claude });
  assert.deepEqual(Object.keys(env).sort(), ['ANTHROPIC_API_KEY', 'MAX_THINKING_TOKENS', 'PATH']);
  assert.deepEqual(held, ['AWS_SECRET_ACCESS_KEY', 'DATABASE_URL', 'GH_TOKEN', 'NPM_TOKEN', 'OPENAI_API_KEY', 'STRIPE_SECRET_KEY', 'SUPABASE_SERVICE_ROLE_KEY']);
});

test('Claude on Bedrock keeps the AWS keys it signs in with', () => {
  const { env } = workerEnvironment(shell, { worker: claude, own: { CLAUDE_CODE_USE_BEDROCK: '1' } });
  assert.equal(env.AWS_SECRET_ACCESS_KEY, 'h');
});

test('another tool keeps the model provider keys', () => {
  const { env } = workerEnvironment(shell, { worker: { tool: 'opencode' } });
  assert.equal(env.OPENAI_API_KEY, 'g');
  assert.equal(env.STRIPE_SECRET_KEY, undefined);
});

test('passEnv, a reference in the config and the worker env all reach the worker', () => {
  const { env } = workerEnvironment(shell, {
    worker: { ...claude, passEnv: ['NPM_TOKEN'] },
    own: { DATABASE_URL: 'mine', AUTH: '{env:GH_TOKEN}' },
    texts: ['{"headers":{"Authorization":"Bearer ${STRIPE_SECRET_KEY}"}}'],
  });
  assert.equal(env.NPM_TOKEN, 'e');
  assert.equal(env.GH_TOKEN, 'd');
  assert.equal(env.STRIPE_SECRET_KEY, 'a');
  assert.equal(env.DATABASE_URL, 'mine');
  assert.equal(env.SUPABASE_SERVICE_ROLE_KEY, undefined);
});

// Run: node --test templates/scripts/secret-read-guard.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decideFromPayload, isSecretFile, printedSecretFile } from './secret-read-guard.mjs';

const allowed = (tool_name, tool_input) => decideFromPayload(JSON.stringify({ tool_name, tool_input })).allow;

test('env files are secret, example files are not', () => {
  for (const name of ['.env', '.env.setup', 'apps/web/.env.local', 'C:\\x\\.env.production', '.dev.vars']) assert.ok(isSecretFile(name), name);
  for (const name of ['.env.example', '.env.local.sample', 'env.mjs', '.envrc.md', 'src/environment.ts']) assert.ok(!isSecretFile(name), name);
});

test('commands that print an env file are found', () => {
  for (const command of [
    'cat .env.setup',
    'cd app && cat ./.env.local | sed s/x/y/',
    'echo "$(cat .env)"',
    'FOO=1 head -n 3 apps/web/.env',
    'grep STRIPE .env.local',
    'Get-Content -Path "C:\\a b\\.env"',
    'sed -n p < .env',
    '/usr/bin/cat .env*',
  ]) assert.ok(printedSecretFile(command), command);
});

test('commands that load a file, or show only names, pass', () => {
  for (const command of [
    'source .env',
    'node --env-file=.env.local server.js',
    'cp .env.example .env',
    'cut -d= -f1 .env.setup',
    "grep -c '^STRIPE_KEY=' .env",
    'cat .env.example',
    'git commit -m "cat .env is blocked"',
    'ls -a',
  ]) assert.equal(printedSecretFile(command), '', command);
});

test('commands that print the environment are refused', () => {
  for (const command of ['printenv', 'env', 'cd app && printenv | grep STRIPE', 'echo "$(env)"', '/usr/bin/printenv 2>/dev/null', 'printenv -0', 'printenv STRIPE_SECRET_KEY', 'printenv HOME SUPABASE_ACCESS_TOKEN', 'printenv DATABASE_URL']) {
    assert.equal(allowed('Bash', { command }), false, command);
  }
});

test('one harmless variable, names only, and env as a launcher pass', () => {
  for (const command of ['printenv PATH', 'printenv | cut -d= -f1', 'env NODE_ENV=test npm test', 'env -u CI npm test', 'python -m venv env', 'which printenv', 'git commit -m "printenv is blocked"']) {
    assert.equal(allowed('Bash', { command }), true, command);
  }
});

test('the Read and Grep tools are covered, and an unreadable payload passes', () => {
  assert.equal(allowed('Read', { file_path: '/p/.env' }), false);
  assert.equal(allowed('Read', { file_path: '/p/.env.example' }), true);
  assert.equal(allowed('Grep', { path: '.env', output_mode: 'content' }), false);
  assert.equal(allowed('Grep', { path: '.env' }), true);
  assert.equal(allowed('Edit', { file_path: '.env' }), true);
  assert.equal(decideFromPayload('not json').allow, true);
});

test('as a hook it exits 2 and says how to see the names', () => {
  const script = fileURLToPath(new URL('./secret-read-guard.mjs', import.meta.url));
  const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'cat .env' } });
  assert.throws(() => execFileSync('node', [script], { input, stdio: 'pipe' }), (error) => error.status === 2 && /cut -d= -f1/.test(error.stderr));
});

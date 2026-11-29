// The pr-description skill gets ONE optional step for the token watcher. It must stay conditional (a project without the
// watcher is unaffected), must use the safe command (the current session only, no file written) and must never let the
// writer invent numbers.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const skill = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'pr-description', 'SKILL.md'), 'utf8');
const stepAt = skill.indexOf('token-watcher');
const step = stepAt === -1 ? '' : skill.slice(Math.max(0, skill.lastIndexOf('\n\n', stepAt)), skill.indexOf('\n\n', stepAt));

test('the skill has a token usage step, and it appears exactly once', () => {
  assert.ok(stepAt !== -1, 'no step mentions the token watcher');
  assert.equal(skill.split('token-watcher').length - 1, 2, 'the existence check and the command, nothing more');
});

test('the step runs only when the watcher is installed', () => {
  assert.match(step, /if `scripts\/token-watcher\.mjs` exists/i);
});

test('the step uses the current session only and writes no file', () => {
  assert.match(step, /node scripts\/token-watcher\.mjs --current --no-write/);
});

test('the step adds the table unchanged, leaves the section out on failure, and never invents numbers', () => {
  assert.match(step, /unchanged/i);
  assert.match(step, /leave the section out/i);
  assert.match(step, /never (write|type|estimate)[^.]*number/i);
});

test('the step tells the writer to keep the HTML comments, which a later refresh of the table needs', () => {
  assert.match(step, /keep (its|the) (HTML )?comments/i);
});

test('the skill stays read-only: no instruction to save or edit a file was added', () => {
  assert.match(skill, /Read-only: do not commit, push, create the PR, or edit files\./);
  assert.doesNotMatch(step, /token-usage\.md/);
});

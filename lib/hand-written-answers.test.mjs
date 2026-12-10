import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { apply } from './apply.mjs';
import { init } from './init.mjs';

// Run 13, auth-package: answers written by hand left out the project overview writer, which the interview preselects, and nothing
// said so, so no AGENTS.md was written.
const fresh = (choices) => {
  const dir = mkdtempSync(join(tmpdir(), 'wk-handwritten-'));
  try {
    init({ dir });
    return apply({ dir, choices: { profile: 'solo', tools: ['claude-code'], ...choices } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test('a first install from a hand-written list names the default-on options it leaves out', () => {
  const report = fresh({ enabled: ['rule.verification'] });
  const note = report.notices.find((item) => /On by default for the solo profile but not in your answers/.test(item));
  assert.ok(note, 'a notice says what was left out');
  assert.match(note, /skill\.write-project-overview/);
  assert.doesNotMatch(note, /rule\.verification/, 'what was chosen is not listed');
});

test('does not name an option that the answers enable', () => {
  const report = fresh({ enabled: ['skill.write-project-overview'] });
  const note = report.notices.find((item) => /On by default for the solo profile but not in your answers/.test(item)) ?? '';
  assert.doesNotMatch(note, /skill\.write-project-overview/);
});

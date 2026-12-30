// Run: node --test lib/security-rule.test.mjs
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { apply } from './apply.mjs';
import { init } from './init.mjs';

const KIT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MAX_TOKENS = 250;

function installed(tools, enabled) {
  const dir = mkdtempSync(join(tmpdir(), 'wk-security-'));
  try {
    init({ dir });
    apply({ dir, choices: { profile: 'solo', tools, enabled, project: { commands: { test: 'npm test' }, protectedBranch: 'main' } } });
    const read = (path) => (existsSync(join(dir, path)) ? readFileSync(join(dir, path), 'utf8') : '');
    return { agents: read('AGENTS.md'), claude: read('CLAUDE.md'), hasDetails: existsSync(join(dir, '.claude/workspace-kit/rules/security-details.md')) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the rule reaches the instruction file of every supported tool', () => {
  for (const tool of ['claude-code', 'codex', 'opencode', 'cursor', 'cline']) {
    const { agents, claude, hasDetails } = installed([tool], ['rule.security']);
    assert.match(tool === 'claude-code' ? claude : agents, /# Rule: security\r?\n[\s\S]*Outside input is hostile/, tool);
    assert.ok(hasDetails, 'the details file the rule points to is there');
  }
});

test('with several tools, the rule is in AGENTS.md and Claude Code imports that file', () => {
  const { agents, claude } = installed(['claude-code', 'cursor'], ['rule.security']);
  assert.match(agents, /# Rule: security/);
  assert.match(claude, /@AGENTS\.md/);
});

test('a project that did not choose the rule does not get it', () => {
  assert.doesNotMatch(installed(['claude-code'], ['rule.verification']).claude, /# Rule: security/);
});

test('the rule stays short, because every session loads it', () => {
  const tokens = Math.round(readFileSync(join(KIT, 'rules', 'security.md'), 'utf8').length / 4);
  assert.ok(tokens <= MAX_TOKENS, `${tokens} tokens, budget ${MAX_TOKENS}`);
});

test('the details file has no markers: it is read from the kit folder, where nothing removes them', () => {
  assert.doesNotMatch(readFileSync(join(KIT, 'rules', 'security-details.md'), 'utf8'), /wk:(if|endif)/);
});

test('the reviewer checks security itself, so a project with an older REVIEW.md gets it too', () => {
  const reviewer = readFileSync(join(KIT, 'templates', 'agents', 'reviewer.md'), 'utf8').replace(/\s+/g, ' ');
  assert.match(reviewer, /## Security and architecture .* also when `REVIEW\.md` has no security section/);
  assert.match(reviewer, /blocking only when you can say \*\*who\*\* could abuse it/);
});

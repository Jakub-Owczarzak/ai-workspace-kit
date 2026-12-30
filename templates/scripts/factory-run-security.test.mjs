// Run: node --test templates/scripts/factory-run-security.test.mjs
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { git, makeProject, roots } from '../../test-support/factory-run-fixtures.mjs';
import { securityRule } from './factory-run.mjs';

const RULE = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'rules', 'security.md'), 'utf8');
const BLOCK = `\n<!-- workspace-kit:start rules -->\n# Rule: one\n\n- first\n\n${RULE}\n# Rule: other\n\n- not security\n<!-- workspace-kit:end rules -->\n`;

afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

function withFiles(files, run) {
  const root = mkdtempSync(join(tmpdir(), 'wk-rule-'));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return run(root);
}

test('the rule is read from the instruction file, without the rules around it', () => {
  for (const file of ['AGENTS.md', 'CLAUDE.md']) {
    withFiles({ [file]: BLOCK.replaceAll('\n', '\r\n') }, (root) => {
      const rule = securityRule(root);
      assert.match(rule, /^- \*\*Outside input is hostile/);
      assert.match(rule, /security-details\.md`\.$/);
      assert.doesNotMatch(rule, /not security|first/);
    });
  }
});

test('the rule is found when it is the last one, and when the project imports it', () => {
  withFiles({ 'AGENTS.md': `${RULE}<!-- workspace-kit:end rules -->\nmore` }, (root) => {
    assert.doesNotMatch(securityRule(root), /workspace-kit:end|more/);
  });
  withFiles({ 'CLAUDE.md': '@.claude/workspace-kit/rules/security.md\n', '.claude/workspace-kit/rules/security.md': RULE }, (root) => {
    assert.match(securityRule(root), /^- \*\*Outside input is hostile/);
  });
});

test('a project without the rule has none, even with the kit folder there', () => {
  withFiles({ 'AGENTS.md': '# App\n', '.claude/workspace-kit/rules/security.md': RULE }, (root) => {
    assert.equal(securityRule(root), null);
  });
});

test('a worker that writes code gets the rule when it is installed, and nothing when it is not', async () => {
  for (const installed of [true, false]) {
    const project = makeProject({});
    if (installed) {
      appendFileSync(join(project.root, 'AGENTS.md'), BLOCK);
      git(project.root, 'add', 'AGENTS.md');
      git(project.root, 'commit', '-q', '--no-verify', '-m', 'rules');
    }
    const result = await project.run();
    assert.equal(result.status, 'done', JSON.stringify(result));
    const builds = project.calls().filter((call) => call.role === 'builder');
    assert.ok(builds.length > 0);
    for (const { prompt } of builds) assert.equal(/## Security rule[\s\S]*Outside input is hostile/.test(prompt), installed);
  }
});

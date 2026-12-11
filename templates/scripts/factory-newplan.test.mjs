// Run: node --test factory-newplan.test.mjs
// A second plan in a folder that already ran one starts from nothing.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { git, makeProject } from '../../test-support/factory-run-fixtures.mjs';

describe('a new plan in a folder that already ran one', () => {
  it('builds its bucket 1, and keeps the old progress in the archive', async () => {
    const project = makeProject({ names: ['Alpha'] });
    const first = await project.run();
    assert.equal(first.status, 'done', project.output.join('\n'));
    const file = join(project.root, 'PLAN.md');
    writeFileSync(file, readFileSync(file, 'utf8').replaceAll('Alpha', 'Another').replace(/\| done[^|]*\|/, '| todo |'));
    git(project.root, 'commit', '-q', '-a', '-m', 'a new plan');
    const before = project.allCalls().length;
    await project.run();
    assert.match(project.output.join('\n'), /PLAN\.md is a new plan: the saved progress of the earlier one was moved to \.claude\/factory\/archive\//);
    assert.ok(project.allCalls().length > before, 'a worker was started for the new bucket');
    const archive = join(project.root, '.claude', 'factory', 'archive');
    assert.ok(existsSync(join(archive, readdirSync(archive)[0], 'driver-state.json')));
  });
});

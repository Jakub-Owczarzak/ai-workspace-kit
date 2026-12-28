// Run: node --test factory-newplan.test.mjs
// A second plan in a folder that already ran one starts from nothing.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ENV, git, makeProject } from '../../test-support/factory-run-fixtures.mjs';

const renamePlan = (project) => {
  const file = join(project.root, 'PLAN.md');
  writeFileSync(file, readFileSync(file, 'utf8').replaceAll('Alpha', 'Another').replace(/\| done[^|]*\|/, '| todo |'));
  git(project.root, 'commit', '-q', '-a', '-m', 'a new plan');
};

describe('a new plan in a folder that already ran one', () => {
  it('builds its bucket 1, and keeps the old progress in the archive', async () => {
    const project = makeProject({ names: ['Alpha'] });
    const first = await project.run();
    assert.equal(first.status, 'done', project.output.join('\n'));
    git(project.root, 'checkout', '-q', 'main');
    renamePlan(project);
    const before = project.allCalls().length;
    await project.run();
    assert.match(project.output.join('\n'), /PLAN\.md is a new plan: the saved progress of the earlier one was moved to \.claude\/factory\/archive\//);
    assert.ok(project.allCalls().length > before, 'a worker was started for the new bucket');
    const archive = join(project.root, '.claude', 'factory', 'archive');
    assert.ok(existsSync(join(archive, readdirSync(archive)[0], 'driver-state.json')));
  });

  // The new plan's bucket 1 has the number and name of the old one's, and the rest is different.
  const retitle = (project, edit) => {
    const file = join(project.root, 'PLAN.md');
    writeFileSync(file, edit(readFileSync(file, 'utf8').replace(/^#\s+.+$/m, '# Another plan')));
    git(project.root, 'commit', '-q', '-a', '-m', 'retitled');
  };
  const afterFirstPlan = async (edit) => {
    const project = makeProject({ names: ['Alpha', 'Beta'] });
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
    git(project.root, 'checkout', '-q', 'main');
    retitle(project, edit);
    await project.run();
    return project;
  };

  it('does not take over a bucket that only shares its number and name with an old one', async () => {
    const project = await afterFirstPlan((plan) => plan.replaceAll('Beta', 'Gamma').replace(/\| done[^|\n]*\|/g, '| todo |'));
    assert.match(project.output.join('\n'), /PLAN\.md is a new plan/);
  });

  it('keeps the progress when only the title changed', async () => {
    const project = await afterFirstPlan((plan) => plan);
    assert.doesNotMatch(project.output.join('\n'), /PLAN\.md is a new plan/);
  });
});

describe('a start that saved no bucket yet', () => {
  const factory = (project, ...names) => join(project.root, '.claude', 'factory', ...names);
  const started = async (lastPlanTitle) => {
    const project = makeProject({ names: ['Alpha'] });
    const plan = readFileSync(join(project.root, 'PLAN.md'), 'utf8');
    assert.equal((await project.run({ sourcesOnly: true })).status, 'done', project.output.join('\n'));
    writeFileSync(factory(project, 'driver-state.json'), JSON.stringify({ buckets: {}, startBranch: 'feat/earlier' }));
    writeFileSync(factory(project, 'plan-last.md'), lastPlanTitle ? plan.replace(/^#\s+.+$/m, `# ${lastPlanTitle}`) : plan);
    assert.equal((await project.run({ sourcesOnly: true })).status, 'done', project.output.join('\n'));
    return project;
  };

  it('drops what it saved when the plan is another one', async () => {
    const project = await started('The plan before this one');
    assert.match(project.output.join('\n'), /PLAN\.md is a new plan/);
    const state = factory(project, 'driver-state.json');
    assert.notEqual(existsSync(state) ? JSON.parse(readFileSync(state, 'utf8')).startBranch : undefined, 'feat/earlier');
  });

  it('keeps it when the plan is the same', async () => {
    const project = await started();
    assert.doesNotMatch(project.output.join('\n'), /PLAN\.md is a new plan/);
    assert.equal(JSON.parse(readFileSync(factory(project, 'driver-state.json'), 'utf8')).startBranch, 'feat/earlier');
  });
});

describe('the first branch of a plan', () => {
  const onFeatureBranch = () => {
    const project = makeProject({ names: ['Alpha'] });
    git(project.root, 'checkout', '-q', '-b', 'feat/unrelated');
    writeFileSync(join(project.root, 'unrelated.txt'), 'work of something else');
    git(project.root, 'add', 'unrelated.txt');
    git(project.root, 'commit', '-q', '-m', 'unrelated work');
    return project;
  };

  it('is not started on top of commits main does not have', async () => {
    const project = onFeatureBranch();
    const result = await project.run();
    assert.equal(result.status, 'stopped', project.output.join('\n'));
    assert.match(readFileSync(join(project.root, '.claude', 'factory', 'report.md'), 'utf8'), /feat\/unrelated, which has 1 commit that main does not/);
    assert.equal(git(project.root, 'branch', '--show-current'), 'feat/unrelated');
    assert.equal(project.allCalls().length, 0);
  });

  it('is started there when the owner asks for it', async () => {
    const project = onFeatureBranch();
    const result = await project.run({ env: { ...ENV, FACTORY_START_HERE: '1' } });
    assert.equal(result.status, 'done', project.output.join('\n'));
  });
});

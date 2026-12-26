// Run: node --test factory-run-recovery.test.mjs
// The factory driver: limits and retries, recovery, time-outs, the changelog and resuming.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { autoAnswerText, joinReviews, leftForEarlier, loadOrchestratorConfig, neededForReferences, reviewPairsPerCall, scopeDesignShots, scopeReferences, timeLimitFor, transientWorkerError } from './factory-run.mjs';
import { ENV, roots, git, makeProject } from '../../test-support/factory-run-fixtures.mjs';

describe('the reports of a split review as one', () => {
  const part = (items, blocking) => `Blocking findings\n${items.map((item, index) => `${index + 1}. ${item}`).join('\n')}\n\nBlocking: ${blocking}`;
  it('counts one finding that two parts both name once', () => {
    const joined = joinReviews([part(['The `dcf` shot is overwritten by another spec (e2e/dcf.spec.ts:132).'], 1), part(['the dcf shot is overwritten by another spec (e2e/dcf.spec.ts:132)'], 1)]);
    assert.match(joined, /Blocking: 1\s*$/);
  });
  it('adds up findings that differ', () => {
    assert.match(joinReviews([part(['A is wrong.'], 1), part(['B is wrong.'], 1)]), /Blocking: 2\s*$/);
  });
});

describe('a failure of the model server', () => {
  const failure = (details, extra = {}) => ({ reason: 'the reviewer worker failed (exit code 1).', details, ...extra });
  it('is recognised in the output of a worker that failed', () => {
    assert.ok(transientWorkerError(failure('{"type":"error","error":{"type":"provider.internal","message":"failed to process mtmd chunk"}}')));
    assert.ok(transientWorkerError(failure('Error: read ECONNRESET')));
  });
  it('is not assumed for a time-out, a hard stop, or a failure without such a sign', () => {
    assert.equal(transientWorkerError(failure('npm test failed')), false);
    assert.equal(transientWorkerError(failure('server_error', { timedOut: true })), false);
    assert.equal(transientWorkerError(failure('provider.internal', { hard: true })), false);
    assert.equal(transientWorkerError(null), false);
  });
});

describe('which pictures a bucket review compares', () => {
  const shots = ['a/home-360-dark.png', 'a/dcf-simple-360-dark.png', 'a/company-detail-360-dark.png'];
  it('uses the filter of the Design line when there is one', () => {
    assert.deepEqual(scopeDesignShots({ shots, only: ['home-*'], dirs: ['design/dcf-simple'] }), ['a/home-360-dark.png']);
  });
  it('without a filter keeps the pictures named after a Design folder', () => {
    assert.deepEqual(scopeDesignShots({ shots, only: [], dirs: ['design/dcf-simple', 'design/company-detail/'] }), ['a/dcf-simple-360-dark.png', 'a/company-detail-360-dark.png']);
  });
  it('without a filter falls back to the first word of the folder name (dcf-simple -> dcf*)', () => {
    const named = ['a/dcf-360-dark.png', 'a/dcf-1440-light.png', 'a/home-360-dark.png'];
    assert.deepEqual(scopeDesignShots({ shots: named, only: [], dirs: ['design/dcf-simple', 'design/dcf-calculator'] }), ['a/dcf-360-dark.png', 'a/dcf-1440-light.png']);
  });
  it('without a filter and without a name match keeps all pictures', () => {
    assert.deepEqual(scopeDesignShots({ shots, only: [], dirs: ['design/other'] }), shots);
  });
});

describe('which pictures a review compares when the folder name covers only some of them', () => {
  const refs = ['d/dcf-steady-phone-360-dark.png', 'd/dcf-steady-tablet-834-dark.png', 'd/dcf-steady-web-1920-dark.png'];
  const shots = ['s/dcf-calculator-tablet-834-dark.png', 's/dcf-steady-mobile-360-dark.png', 's/dcf-steady-web-1920-dark.png', 's/ruletexts-netdebt-en-mobile-360-dark.png'];

  it('widens the scope when the folder name would leave references without a picture (run 13 bucket 5)', () => {
    assert.deepEqual(scopeDesignShots({ shots, dirs: ['design/dcf-calculator'], refs }), shots.slice(0, 3).concat(shots[3]).filter((file) => /^s\/dcf-/.test(file)));
  });

  it('keeps the narrow scope when it covers every reference', () => {
    const covered = ['s/dcf-calculator-phone-360-dark.png', 's/dcf-calculator-tablet-834-dark.png', 's/dcf-calculator-web-1920-dark.png', 's/other-web-1920-dark.png'];
    assert.deepEqual(scopeDesignShots({ shots: covered, dirs: ['design/dcf-calculator'], refs }), covered.slice(0, 3));
  });
});

describe('which reference images a bucket is reviewed against', () => {
  const refs = ['d/dcf-steady-phone-360-dark.png', 'd/dcf-steady-phone-360-light.png', 'd/dcf-custom-phone-360-dark.png', 'd/dcf-custom-phone-360-light.png'];

  it('keeps only the images the bucket lists when the folder is shared', () => {
    const images = [{ node: '1:1', name: 'dcf-steady-phone-360-dark' }, { node: '1:2', name: 'DCF-steady-phone-360-light' }];
    assert.deepEqual(scopeReferences({ refs, images }), ['d/dcf-steady-phone-360-dark.png', 'd/dcf-steady-phone-360-light.png']);
  });

  it('keeps every image when the bucket lists none, or none of them is in the folder', () => {
    assert.deepEqual(scopeReferences({ refs }), refs);
    assert.deepEqual(scopeReferences({ refs, images: [{ node: '1:1', name: 'other-web-1920-dark' }] }), refs);
  });
});

describe('pictures of earlier buckets that come out again', () => {
  const taken = { 'old.png': { hash: 'a', where: 'factory/1' }, 'mine.png': { hash: 'b', where: 'factory/4' }, 'same.png': { hash: 'c', where: 'factory/1' } };
  const hashes = { 'old.png': 'a2', 'mine.png': 'b2', 'same.png': 'c', 'new.png': 'n' };
  const hashOf = (file) => hashes[file];

  it("leaves a changed picture of an earlier bucket alone, but not one of the bucket's own screens", () => {
    const keep = ['old.png', 'mine.png', 'same.png', 'new.png'];
    assert.deepEqual(leftForEarlier({ keep, taken, hashOf, own: new Set(['mine.png', 'new.png']) }), ['old.png']);
  });

  it('leaves nothing alone when all pictures are own or nothing is taken', () => {
    assert.deepEqual(leftForEarlier({ keep: ['old.png'], taken, hashOf, own: new Set(['old.png']) }), []);
    assert.deepEqual(leftForEarlier({ keep: ['old.png'], hashOf, own: new Set() }), []);
  });

  it('takes back what a design reference has no other picture for, one per viewport and theme, own screens first', () => {
    const refs = ['d/dcf-phone-360-dark.png', 'd/dcf-phone-360-light.png', 'd/dcf-web-1920-light.png'];
    const all = ['data-phone-360-dark.png', 'dcf-phone-360-dark.png', 'data-phone-360-light.png', 'dcf-web-1920-light.png'];
    const needed = neededForReferences({ keep: ['dcf-web-1920-light.png'], all, refs, own: new Set(['dcf-phone-360-dark.png']) });
    assert.deepEqual(needed, ['dcf-phone-360-dark.png', 'data-phone-360-light.png']);
  });

  it('takes nothing back when every reference has a picture, or there are no references', () => {
    assert.deepEqual(neededForReferences({ keep: ['a-web-1920-light.png'], all: ['a-web-1920-light.png', 'b-web-1920-light.png'], refs: ['d/web-1920-light.png'] }), []);
    assert.deepEqual(neededForReferences({ keep: [], all: ['a-web-1920-light.png'] }), []);
  });
});

describe('limits, retries and escalation', () => {
  const reportOf = (project) => readFileSync(join(project.root, '.claude', 'factory', 'report.md'), 'utf8');
  const roles = (project) => project.calls().map((call) => call.role);

  it('tries the builder again after a crash; the second attempt may only finish the report and is told the files may be partly changed', async () => {
    // The first attempt builds everything and dies before the handoff; the second writes the same file, so only the handoff is new.
    const project = makeProject({ names: ['Alpha'], limits: { maxAttempts: 2 }, scenario: { '1:builder:1': { writes: { '1.txt': 'built 1' }, crashAfterWrite: true } } });
    const result = await project.run();
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.deepEqual(roles(project), ['builder', 'builder']);
    assert.match(project.calls()[1].prompt, /partly changed/);
    assert.ok(project.output.some((line) => /builder attempt 1 of 2 failed/.test(line)));
  });

  it('stops with a report after the attempts are used up and says how many there were', async () => {
    const project = makeProject({ names: ['Alpha'], limits: { maxAttempts: 2 }, scenario: { '1:builder': { exit: 3 } } });
    assert.equal((await project.run()).status, 'stopped');
    assert.deepEqual(roles(project), ['builder', 'builder']);
    assert.match(reportOf(project), /exit code 3\)\. \(after 2 attempts\)/);
    assert.equal(git(project.root, 'log', '--format=%s', 'main..HEAD'), '');
  });

  it('hands the bucket to the escalation worker once the builder attempts are used up, and shows it as its own row in the table', async () => {
    const project = makeProject({
      names: ['Alpha'], limits: { maxAttempts: 2 }, extraWorkers: { escalation: { tool: 'strong', side: 'paid' } },
      scenario: { '1:builder': { exit: 3 }, '1:escalation': { writes: { '1.txt': 'built 1' } } }
    });
    const result = await project.run();
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.deepEqual(roles(project), ['builder', 'builder', 'escalation']);
    assert.match(project.calls()[2].prompt, /partly changed/);
    const usage = readFileSync(join(project.root, '.claude', 'factory', 'usage.md'), 'utf8');
    assert.match(usage, /\| escalation \| strong \|/);
  });

  it('stops when the escalation worker fails too, and the report says it was tried', async () => {
    const project = makeProject({
      names: ['Alpha'], limits: { maxAttempts: 2 }, extraWorkers: { escalation: { tool: 'strong', side: 'paid' } },
      scenario: { '1:builder': { exit: 3 }, '1:escalation': { exit: 4 } }
    });
    assert.equal((await project.run()).status, 'stopped');
    assert.match(reportOf(project), /escalation worker failed \(exit code 4\)\. \(the escalation worker was tried after 2 builder attempts\)/);
  });

  it('does not start any worker when the prompt is over the limit, and does not try the same worker again', async () => {
    const project = makeProject({ names: ['Alpha'], limits: { maxAttempts: 3, maxPromptTokens: 50 } });
    assert.equal((await project.run()).status, 'stopped');
    assert.equal(project.calls().length, 0, 'no worker was started');
    assert.match(reportOf(project), /over the limit of 50/);
    assert.equal(project.output.filter((line) => /builder attempt/.test(line)).length, 1, 'one attempt, not three');
    assert.ok(readdirSync(join(project.root, '.claude', 'factory', 'prompts')).length === 1, 'the prompt file is kept for a look');
  });

  it('sends a prompt that is too large for the builder straight to the escalation worker, which has no limit of its own here', async () => {
    const project = makeProject({
      names: ['Alpha'], limits: { maxAttempts: 2 },
      worker: { side: 'local' }, extraWorkers: { escalation: { tool: 'strong', side: 'paid' } },
      scenario: { '1:escalation': { writes: { '1.txt': 'built 1' } } }
    });
    // The local default limit is 25,000 tokens; make the builder's prompt exceed it with a long goal in the plan.
    const plan = readFileSync(join(project.root, 'PLAN.md'), 'utf8');
    writeFileSync(join(project.root, 'PLAN.md'), plan.replace('- Goal: build Alpha.', `- Goal: build Alpha. ${'filler '.repeat(16000)}`));
    git(project.root, 'commit', '-q', '-am', 'long plan');
    const result = await project.run();
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.deepEqual(roles(project), ['escalation']);
  });

  it('counts a builder call that changes no file and writes no handoff as a failed attempt', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder': { writes: {}, handoff: 'none' } } });
    assert.equal((await project.run()).status, 'stopped');
    assert.match(reportOf(project), /changed no files and wrote no handoff/);
  });

  it('stages a bucket that moved a file a second time, after a fix round (round 6, bucket 16)', async () => {
    const project = makeProject({
      names: ['Alpha'],
      review: {},
      scenario: {
        '1:builder:1': { writes: { 'moved.txt': 'the same content\n' }, gitRemoves: ['old.txt'] },
        '1:reviewer:1': { say: 'Plan used: yes\n\n1. [bug] something is wrong\n\nBlocking: 1' },
        '1:fixer:1': { writes: { 'moved.txt': 'the same content\nfixed\n' } },
      },
    });
    writeFileSync(join(project.root, 'old.txt'), 'the same content\n');
    git(project.root, 'add', 'old.txt');
    git(project.root, 'commit', '-q', '--amend', '--no-edit');
    const result = await project.run({ env: { ...ENV, REVIEW_MODE: 'advisory' } });
    assert.equal(result.status, 'done', `${JSON.stringify(result)}\n${project.output.join('\n')}`);
    assert.equal(project.calls().filter((call) => call.role === 'fixer').length, 1, 'the review sent the bucket back once');
    const changed = git(project.root, 'show', '--name-status', '--no-renames', '--format=', 'HEAD').split('\n');
    assert.ok(changed.includes('D\told.txt'), changed.join('\n'));
    assert.ok(changed.includes('A\tmoved.txt'), changed.join('\n'));
  });

  it('does not count a repeated builder call as failed when the bucket is already built and its handoff says done (round 5, buckets 9 and 10)', async () => {
    // The first run ends in the review loop: the reviewer keeps finding a blocking problem, the run stops after the fix rounds, and
    // the bucket goes back to the build step. The second run calls the builder again, and it has nothing left to change.
    const blocking = { say: 'Plan used: yes\n\n1. [bug] something is wrong\n\nBlocking: 1' };
    const project = makeProject({
      names: ['Alpha'],
      review: {},
      scenario: {
        '1:reviewer:1': blocking,
        '1:reviewer:2': blocking,
        '1:reviewer:3': blocking,
        '1:reviewer:4': blocking,
        '1:builder:2': { writes: {}, handoff: 'none', say: 'The bucket was already built; there is nothing to change.\n\nStatus: done' },
      },
    });
    const env = { ...ENV, REVIEW_MODE: 'advisory' };
    const first = await project.run({ env });
    assert.equal(first.status, 'stopped', JSON.stringify(first));
    assert.match(JSON.stringify(first), /still finds problems after 3 fix rounds/);
    const second = await project.run({ env });
    assert.equal(second.status, 'done', project.output.join('\n'));
    assert.equal(project.calls().filter((call) => call.role === 'builder').length, 2);
    const [fresh, restarted] = project.calls().filter((call) => call.role === 'builder').map((call) => call.prompt);
    assert.doesNotMatch(fresh, /something is wrong/);
    assert.match(restarted, /The last review of this bucket still had open findings[\s\S]*\[bug\] something is wrong/);
    assert.ok(project.output.some((line) => /found nothing left to build/.test(line)));
  });

  it('tells the worker to name each changed file by its full path in the handoff, and the stop message says so when it did not', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { writes: { '1.txt': 'built 1', 'sneaky.txt': 'x' }, hideFromHandoff: ['sneaky.txt'] }, '1:fixer': { hideFromHandoff: ['sneaky.txt'] } } });
    assert.equal((await project.run()).status, 'stopped');
    assert.match(project.calls()[0].prompt, /full path from the project folder/);
    assert.match(readFileSync(join(project.root, '.claude', 'factory', 'report.md'), 'utf8'), /full path from the project folder; a short form/);
  });

  it('tells a fixer that the handoff must list every file of the bucket, not only the files of the fix', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { writes: { FAIL: 'x', '1.txt': 'built 1' } }, '1:fixer:1': { removes: ['FAIL'] } } });
    assert.equal((await project.run()).status, 'done');
    const fixer = project.calls().find((call) => call.role === 'fixer');
    assert.match(fixer.prompt, /every file of this bucket that differs from the last commit/);
  });

  it('records the estimated prompt size in each usage record', async () => {
    const project = makeProject({ names: ['Alpha'] });
    assert.equal((await project.run()).status, 'done');
    const record = JSON.parse(readFileSync(join(project.root, '.claude', 'factory', 'usage.jsonl'), 'utf8').split('\n').filter(Boolean)[0]);
    assert.equal(record.promptTokens, Math.ceil(record.promptChars / 4));
  });

  it('reads the limits from the settings file, with the defaults of two attempts and no explicit prompt limit', () => {
    const base = mkdtempSync(join(tmpdir(), 'factory-limits-'));
    roots.push(base);
    mkdirSync(join(base, '.claude'), { recursive: true });
    const write = (data) => writeFileSync(join(base, '.claude', 'orchestrator.json'), JSON.stringify(data));
    const workers = { builder: { command: ['x'], side: 'local' } };
    write({ workers });
    const defaults = { maxPromptTokens: null, maxAttempts: 2, maxOutputChars: 200000, checkTimeoutSeconds: 600, e2eTimeoutSeconds: 7200, reviewPairsPerCall: null, maxBucketSteps: null, crawlTimeoutSeconds: 2700, e2eWorkers: null, handoffQuietSeconds: 300 };
    assert.deepEqual(loadOrchestratorConfig(base).limits, defaults);
    assert.equal(reviewPairsPerCall({ limits: defaults, workers: { reviewer: { side: 'local' } } }), 3);
    assert.equal(reviewPairsPerCall({ limits: defaults, workers: { reviewer: { side: 'paid' } } }), 6);
    assert.equal(reviewPairsPerCall({ limits: { reviewPairsPerCall: 5 }, workers: { reviewer: { side: 'local' } } }), 5);
    write({ workers, limits: { maxAttempts: 1, maxPromptTokens: 20000 } });
    assert.deepEqual(loadOrchestratorConfig(base).limits, { ...defaults, maxPromptTokens: 20000, maxAttempts: 1 });
    write({ workers, limits: { maxAttempts: 0, maxPromptTokens: 'many' } });
    const bad = loadOrchestratorConfig(base);
    assert.equal(bad.problems.filter((problem) => /limits\./.test(problem)).length, 2);
    assert.deepEqual(bad.limits, defaults);
  });
});

describe('recovery: a second run after each kind of stop', () => {
  const REVIEWED = { ...ENV, REVIEW_MODE: 'required' };
  const roles = (project) => project.calls().map((call) => call.role);
  const commits = (project) => git(project.root, 'log', '--format=%s', 'main..HEAD').split('\n').filter(Boolean);

  it('a handoff that leaves a changed file unlisted: a fixer corrects it in the same run, with no rebuild and one commit', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { writes: { '1.txt': 'built 1', 'sneaky.txt': 'x' }, hideFromHandoff: ['sneaky.txt'] } } });
    const result = await project.run();
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.deepEqual(roles(project), ['builder', 'fixer']);
    assert.equal(commits(project).length, 1);
  });

  it('the same after the unlisted file never gets listed: the stop leaves a state a second run can finish from', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { writes: { '1.txt': 'built 1', 'sneaky.txt': 'x' }, hideFromHandoff: ['sneaky.txt'] }, '1:fixer': { hideFromHandoff: ['sneaky.txt'] } } });
    assert.equal((await project.run()).status, 'stopped');
    project.setScenario({});
    const second = await project.run();
    assert.equal(second.status, 'done', JSON.stringify(second));
    assert.equal(commits(project).length, 1);
  });

  it('a review fix round that leaves the handoff incomplete (the bucket is already staged): a fixer corrects it and the same run finishes with one commit', async () => {
    const project = makeProject({
      names: ['Alpha'], review: {},
      scenario: {
        '1:reviewer:1': { say: 'Other findings\n1. [bug] 1.txt:1 unhandled input\n\nBlocking: 0' },
        '1:fixer:1': { writes: { '1.txt': 'fixed 1' }, hideFromHandoff: ['1.txt'] },
      },
    });
    const first = await project.run({ env: REVIEWED });
    assert.equal(first.status, 'done', JSON.stringify(first));
    assert.deepEqual(roles(project), ['builder', 'reviewer', 'fixer', 'fixer', 'reviewer'], 'the second fixer only corrects the handoff, then the review runs again');
    assert.match(project.calls()[3].prompt, /does not list these changed files:\s*- 1\.txt/);
    assert.equal(commits(project).length, 1);
    assert.equal(git(project.root, 'status', '--short', '--untracked-files=no'), '', 'no tracked file is left staged or modified');
  });

  it('a reviewer that crashed: the second run only reviews again, it does not rebuild', async () => {
    const project = makeProject({ names: ['Alpha'], review: {}, scenario: { '1:reviewer:1': { exit: 3 } } });
    assert.equal((await project.run({ env: REVIEWED })).status, 'stopped');
    const second = await project.run({ env: REVIEWED });
    assert.equal(second.status, 'done', JSON.stringify(second));
    assert.deepEqual(roles(project), ['builder', 'reviewer', 'reviewer']);
    assert.equal(commits(project).length, 1);
  });

  it('a commit hook that refused: once the hook lets it through, the second run only commits, it does not rebuild', async () => {
    const project = makeProject({ names: ['Alpha'] });
    const hook = join(project.root, '.git', 'hooks', 'pre-commit');
    writeFileSync(hook, '#!/bin/sh\necho "hook says no" >&2\nexit 1\n', { mode: 0o755 });
    assert.equal((await project.run()).status, 'stopped');
    writeFileSync(hook, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const second = await project.run();
    assert.equal(second.status, 'done', JSON.stringify(second));
    assert.deepEqual(roles(project), ['builder']);
    assert.equal(commits(project).length, 1);
  });

  it('a builder that is blocked: the question is left for the assistant, and the reply reaches the worker', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { handoff: 'blocked' } } });
    assert.equal((await project.run()).status, 'stopped');
    const report = readFileSync(join(project.root, '.claude', 'factory', 'report.md'), 'utf8');
    assert.match(report, /which format do you want\?/);
    assert.match(report, /--answer "<your answer>"/);
    const question = JSON.parse(readFileSync(join(project.root, '.claude', 'factory', 'question.json'), 'utf8'));
    assert.match(question.questions[0].text, /which format do you want\?/);
    const second = await project.run({ answers: ['Use the JSON format, one file per bucket.'] });
    assert.equal(second.status, 'done', JSON.stringify(second));
    const prompts = project.calls().filter((call) => call.role === 'builder').map((call) => call.prompt);
    assert.equal(prompts.length, 2);
    assert.doesNotMatch(prompts[0], /Use the JSON format/);
    assert.match(prompts[1], /The user's answers to your earlier questions[\s\S]*Use the JSON format, one file per bucket\./);
  });

  it('the answers file goes to the builder, and to the reviewer as decisions to judge against', async () => {
    const project = makeProject({ names: ['Alpha'], review: {} });
    mkdirSync(join(project.root, '.claude', 'factory', 'answers'), { recursive: true });
    writeFileSync(join(project.root, '.claude', 'factory', 'answers', '1.md'), 'Remember: the JSON format.\n');
    assert.equal((await project.run({ env: REVIEWED })).status, 'done');
    const byRole = Object.fromEntries(project.calls().map((call) => [call.role, call.prompt]));
    assert.match(byRole.builder, /The user's answers to your earlier questions[\s\S]*Remember: the JSON format\./);
    assert.match(byRole.reviewer, /Decisions given to the builder[\s\S]*does not excuse a bug[\s\S]*Remember: the JSON format\./);
  });

  it('the script\'s own answer of an unattended run is no decision, so the reviewer does not get it', async () => {
    const project = makeProject({ names: ['Alpha'], review: {} });
    mkdirSync(join(project.root, '.claude', 'factory', 'answers'), { recursive: true });
    writeFileSync(join(project.root, '.claude', 'factory', 'answers', '1.md'), `${autoAnswerText('which format do you want?')}\n`);
    assert.equal((await project.run({ env: REVIEWED })).status, 'done');
    const byRole = Object.fromEntries(project.calls().map((call) => [call.role, call.prompt]));
    assert.match(byRole.builder, /Nobody answers during an unattended run/);
    assert.doesNotMatch(byRole.reviewer, /Nobody answers during an unattended run/);
  });
});

describe('after a time-out', () => {
  const usedTool = JSON.stringify({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npx playwright test' } }] } });
  const planLine = (project, line) => {
    const plan = readFileSync(join(project.root, 'PLAN.md'), 'utf8').replace('- Done when: file 1.txt exists (Alpha).', `- Done when: file 1.txt exists (Alpha).\n${line}`);
    writeFileSync(join(project.root, 'PLAN.md'), plan);
    git(project.root, 'commit', '-q', '-a', '-m', 'plan');
  };

  it('tells the next builder that the last attempt ran out of time, what it did last and where its log is', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { early: [usedTool], sleepMs: 60000 } }, worker: { timeoutSeconds: 4 }, limits: { maxAttempts: 2 } });
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
    const [first, second] = project.calls().map((call) => call.prompt);
    assert.doesNotMatch(first, /ran out of time/);
    assert.match(second, /The last attempt ran out of time[\s\S]*1-builder-1\.log[\s\S]*Bash: npx playwright test/);
  });

  it('gives a bucket with a "Time limit:" line that much time', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { sleepMs: 5000 } }, worker: { timeoutSeconds: 3 } });
    planLine(project, '- Time limit: 40 s');
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
  });

  it('ends a check that runs past its limit, and gives the fixer the log of its whole output', async () => {
    const project = makeProject({ names: ['Alpha'], limits: { maxAttempts: 1, checkTimeoutSeconds: 3 }, scenario: { '1:builder:1': { writes: { SLOW: 'x', '1.txt': 'built 1' } }, '1:fixer:1': { removes: ['SLOW'] } } });
    writeFileSync(join(project.root, 'check.mjs'), 'import { existsSync } from \'node:fs\';\nif (existsSync(\'SLOW\')) { console.log(\'waiting for the browser\'); await new Promise((resolve) => setTimeout(resolve, 8000)); }\n');
    git(project.root, 'commit', '-q', '-a', '-m', 'check');
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
    const fixer = project.calls().find((call) => call.role === 'fixer');
    assert.match(fixer.prompt, /stopped after 3 s[\s\S]*Full output: .*1-check-test\.log/);
  });

  it('asks the supervisor for the cause and a split after two time-outs of a bucket', async () => {
    const project = makeProject({ names: ['Alpha'], settings: { supervisor: true }, worker: { timeoutSeconds: 3 }, limits: { maxAttempts: 2 }, scenario: { '1:builder': { sleepMs: 60000 }, 'supervisor:supervisor:1': { handoff: 'none', stdout: ['Status: not fixed: the bucket is too large'] } } });
    assert.equal((await project.run()).status, 'stopped');
    const { prompt } = project.allCalls().find((call) => call.role === 'supervisor');
    assert.match(prompt, /## Time-outs[\s\S]*Bucket 1: 2 worker calls ran out of time[\s\S]*1-builder-2\.log[\s\S]*split/);
  });

  it('works out a time limit: the plan line first, else raised from the finished buckets, never above twice the setting', () => {
    const done = (bucket, seconds, extra = {}) => ({ bucket, role: 'builder', exit: 0, timedOut: false, seconds, ...extra });
    assert.equal(timeLimitFor({ planText: '- Time limit: 45 min', configured: 900 }).seconds, 2700);
    assert.equal(timeLimitFor({ planText: '- Time limit: 1 h', configured: 900 }).seconds, 3600);
    assert.equal(timeLimitFor({ planText: '', configured: 900 }).seconds, 900);
    assert.equal(timeLimitFor({ planText: '', configured: 900, records: [done('1', 800), done('2', 700)] }).seconds, 1800);
    assert.equal(timeLimitFor({ planText: '', configured: 900, records: [done('1', 100), done('2', 120)] }).seconds, 900);
    assert.equal(timeLimitFor({ planText: '', configured: 900, records: [done('1', 800, { timedOut: true }), done('2', 100)] }).seconds, 900);
    // One finished build is enough: 1.5 times its time (the Qwen4 run waited for two, and bucket 2 lost an attempt to it).
    assert.deepEqual(timeLimitFor({ planText: '', configured: 900, records: [done('1', 800)] }), { seconds: 1200, from: 'history' });
    assert.equal(timeLimitFor({ planText: '', configured: 900, records: [done('1', 800)], bucket: '1' }).seconds, 900, 'its own bucket does not count');
  });

  it('gives a builder that ran out of time after changing files one more try, and one that changed nothing does not get it', async () => {
    const progress = makeProject({ names: ['Alpha'], worker: { timeoutSeconds: 3 }, limits: { maxAttempts: 2 }, scenario: { '1:builder:1': { writesFirst: { PART: 'half' }, sleepMs: 60000 }, '1:builder:2': { sleepMs: 60000 } } });
    assert.equal((await progress.run()).status, 'done', progress.output.join('\n'));
    assert.equal(progress.allCalls().filter((call) => call.role === 'builder').length, 3, 'two tries and the one more');
    assert.match(progress.output.join('\n'), /ran out of time but had changed files, so it gets one more try on top of the 2/);
    const stuck = makeProject({ names: ['Alpha'], worker: { timeoutSeconds: 3 }, limits: { maxAttempts: 2 }, scenario: { '1:builder': { sleepMs: 60000 } } });
    assert.equal((await stuck.run()).status, 'stopped');
    assert.equal(stuck.allCalls().filter((call) => call.role === 'builder').length, 2);
  });
});

describe('project conventions reach the workers', () => {
  const put = (project, files) => {
    for (const [file, text] of Object.entries(files)) writeFileSync(join(project.root, file), text);
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '-m', 'conventions');
  };
  const withLayoutLine = (project) => {
    const plan = readFileSync(join(project.root, 'PLAN.md'), 'utf8').replace('**Goal:** Build the demo.', '**Goal:** Build the demo.\n\n**Layout check:** `node layout.mjs`');
    put(project, { 'PLAN.md': plan, 'layout.mjs': 'import { existsSync } from \'node:fs\';\nif (existsSync(\'LOOSE\')) { console.log(\'layout: LOOSE is a loose file\'); process.exit(1); }\n' });
  };

  it('puts the convention sections of the project files into the builder and the reviewer prompt', async () => {
    const project = makeProject({ names: ['Alpha'], review: {} });
    put(project, {
      'AGENTS.md': '# Demo\n\n**Conventions**\n- Every component folder has an index file.\n\n**Known quirks**\n- QUIRK-LINE\n\n## Commands\n\n```\nnode check.mjs   # test\n```\n',
      'README.md': '# Demo\n\n## Project structure\n\n```\n# src/ holds the code\n```\n### Features\n- one folder per feature\n\n## License\nLICENSE-LINE\n',
      'CLAUDE.md': '@AGENTS.md\n',
    });
    assert.equal((await project.run({ env: { ...ENV, REVIEW_MODE: 'advisory' } })).status, 'done', project.output.join('\n'));
    for (const role of ['builder', 'reviewer']) {
      const { prompt } = project.calls().find((call) => call.role === role);
      assert.match(prompt, /## Project conventions[\s\S]*Every component folder has an index file[\s\S]*src\/ holds the code[\s\S]*one folder per feature/, role);
      assert.match(prompt, /CLAUDE\.md/, role);
      assert.doesNotMatch(prompt, /QUIRK-LINE|LICENSE-LINE/, role);
    }
  });

  it('says so when no project file has such a section', async () => {
    const project = makeProject({ names: ['Alpha'] });
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
    assert.match(project.calls()[0].prompt, /## Project conventions[\s\S]*No project file[\s\S]*neighbouring files/);
    assert.ok(project.output.some((line) => /no conventions or structure section/i.test(line)), project.output.join('\n'));
  });

  it('runs the Layout check of the Intent Anchor for a bucket, and a failure goes to a fixer', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { writes: { LOOSE: 'x', '1.txt': 'built 1' } }, '1:fixer:1': { removes: ['LOOSE'] } } });
    withLayoutLine(project);
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
    const fixer = project.calls().find((call) => call.role === 'fixer');
    assert.match(fixer.prompt, /node layout\.mjs \(from "Layout check"\)[\s\S]*LOOSE is a loose file/);
  });

  it('does not send a bucket back for a Layout check that failed before the run, and says so', async () => {
    const project = makeProject({ names: ['Alpha'] });
    put(project, { LOOSE: 'old' });
    withLayoutLine(project);
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
    assert.deepEqual(project.calls().map((call) => call.role), ['builder']);
    assert.ok(project.output.some((line) => /already fails before the run/.test(line)), project.output.join('\n'));
  });
});

describe('the changelog entry', () => {
  it('makes an entry the user set unique per bucket, because the changelog step refuses a repeated entry', async () => {
    const project = makeProject();
    writeFileSync(join(project.root, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho "$CHANGELOG_ENTRY" >> "$(git rev-parse --show-toplevel)/../outside/entries.txt"\n', { mode: 0o755 });
    const result = await project.run({ env: { ...ENV, CHANGELOG_ENTRY: 'Helpers' } });
    assert.equal(result.status, 'done', JSON.stringify(result));
    const entries = readFileSync(join(project.root, '..', 'outside', 'entries.txt'), 'utf8').split('\n').filter(Boolean);
    assert.deepEqual(entries, ['Helpers (bucket 1)', 'Helpers (bucket 2)']);
  });
});

describe('a worker that edits the changelog', () => {
  const edits = { '1.txt': 'built 1', 'CHANGELOG.md': '# Changelog\n\n## Unreleased\n- by hand\n' };

  it('is put back to its committed text when the commit hook writes the changelog itself, and the run says so', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { writes: edits } } });
    writeFileSync(join(project.root, 'CHANGELOG.md'), '# Changelog\n\n## Unreleased\n');
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '-m', 'changelog');
    writeFileSync(join(project.root, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\n# the changelog step\nexit 0\n', { mode: 0o755 });
    const result = await project.run();
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(git(project.root, 'show', 'HEAD:CHANGELOG.md'), '# Changelog\n\n## Unreleased');
    assert.ok(project.output.some((line) => /CHANGELOG\.md/.test(line) && /commit hook/.test(line)));
  });

  it('is left alone when no commit hook handles the changelog', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { writes: edits } } });
    const result = await project.run();
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.match(git(project.root, 'show', 'HEAD:CHANGELOG.md'), /by hand/);
  });

  it('is told in the prompt that the commit step writes the entry', async () => {
    const project = makeProject({ names: ['Alpha'] });
    await project.run();
    assert.match(project.calls()[0].prompt, /Do not edit CHANGELOG\.md/);
  });
});

describe('resuming', () => {
  it('after a worker died half way, a second run goes on in the same bucket and tells the worker the files may be partly changed', async () => {
    const project = makeProject({ scenario: { '1:builder:1': { crashAfterWrite: true } } });
    const first = await project.run();
    assert.equal(first.status, 'stopped');
    assert.ok(existsSync(join(project.root, '1.txt')), 'the dead worker left its file behind');
    project.setScenario({});
    const second = await project.run();
    assert.equal(second.status, 'done', JSON.stringify(second));
    assert.doesNotMatch(project.calls().at(0).prompt, /partly changed/i);
    assert.match(project.calls().at(1).prompt, /partly changed/i);
    assert.equal(git(project.root, 'log', '--format=%s', 'main..HEAD').split('\n').length, 2);
  });

  it('a finished bucket is not built again by a second run', async () => {
    const project = makeProject({ names: ['Alpha', 'Beta'], scenario: { '2:builder:1': { handoff: 'blocked' } } });
    assert.equal((await project.run()).status, 'stopped');
    project.setScenario({});
    const second = await project.run();
    assert.equal(second.status, 'done', project.output.join('\n'));
    assert.equal(project.calls().filter((call) => call.bucket === '1').length, 1, 'bucket 1 was built once');
  });

  it('with nothing left to build it says so and calls no worker', async () => {
    const project = makeProject({ names: ['Alpha'] });
    await project.run();
    const calls = project.calls().length;
    const again = await project.run();
    assert.equal(again.status, 'not-ready');
    assert.equal(project.calls().length, calls);
  });
});

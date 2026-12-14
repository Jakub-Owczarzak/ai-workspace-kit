// Run: node --test factory-run-features.test.mjs
// The factory driver: the ledger, other stacks, the diagnoser, evidence and the crawl.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createServer } from 'node:http';
import { contextFullWarning, planLineChanges, restoreDependencies, savedSourcesText, verifyBy } from './factory-run.mjs';
import { ENV, git, makeProject } from '../../test-support/factory-run-fixtures.mjs';

// The design values the plan names are read from Figma once, before any bucket (scripts/figma-spec.mjs).
describe('the carry-forward ledger in the factory run', () => {
  const read = (project, ...path) => readFileSync(join(project.root, ...path), 'utf8');
  const OPEN = { say: 'Other findings\n1. [pre-existing] `check.mjs:1` the app on a real phone\n\nBlocking: 0' };
  const UNCHECKED = { say: 'Not checked: the app on a real phone\n\nBlocking: 0' };
  const env = { ...ENV, REVIEW_MODE: 'advisory' };

  it('never holds a commit for what nobody could check: it stays listed', async () => {
    const project = makeProject({ names: ['Alpha', 'Beta', 'Gamma'], review: {}, scenario: { '1:reviewer': UNCHECKED }, settings: { autonomy: 'off' } });
    const result = await project.run({ env });
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.match(read(project, '.claude', 'factory', 'ledger.md'), /\| L1 \| 1 \| not checked \| open \|/);
    assert.match(read(project, '.claude', 'factory', 'pr-3.md'), /Carried forward L1 \(bucket 1, not checked\)/);
  });

  it('gives an open item to the next reviewer, and holds the third bucket until the owner answers it', async () => {
    const project = makeProject({ names: ['Alpha', 'Beta', 'Gamma'], review: {}, scenario: { '1:reviewer': OPEN }, settings: { autonomy: 'off' } });
    const held = await project.run({ env });
    assert.equal(held.status, 'stopped', project.output.join('\n'));
    assert.match(held.reason, /^Bucket 3: .*older than one bucket.*only you/);
    assert.match(read(project, '.claude', 'factory', 'report.md'), /If you are an AI agent .*ask the user now .*Never choose for them/s);
    const question = JSON.parse(read(project, '.claude', 'factory', 'question.json'));
    assert.deepEqual(question.questions.map((one) => one.options), [['L1: keep open', 'L1: accepted']]);
    const prompt = project.calls().find((call) => call.role === 'reviewer' && String(call.bucket) === '2').prompt;
    assert.match(prompt, /L1 \(bucket 1, pre-existing\): .*the app on a real phone/);
    assert.match(read(project, '.claude', 'factory', 'pr-2.md'), /Carried forward L1 \(bucket 1, pre-existing\)/);
    assert.match(read(project, '.claude', 'factory', 'ledger.md'), /\| L1 \| 1 \| pre-existing \| open \|/);
    const report = read(project, '.claude', 'factory', 'report.md');
    assert.match(report, /L1: accepted/);
    assert.match(report, /--answer "L1: keep open"/);
    assert.match(report, /Open ledger items/);
    assert.equal(git(project.root, 'log', '--format=%s', '-1'), 'Beta (factory bucket 2)', 'the third bucket was not committed');

    // The reply given in the assistant's chat comes back as --answer: nobody writes a file by hand.
    const done = await project.run({ env, answers: ['L1: accepted'] });
    assert.equal(done.status, 'done', project.output.join('\n'));
    assert.equal(read(project, '.claude', 'factory', 'answers', '3.md'), 'L1: accepted\n');
    assert.equal(existsSync(join(project.root, '.claude', 'factory', 'question.json')), false);
    assert.equal(git(project.root, 'log', '--format=%s', '-1'), 'Gamma (factory bucket 3)');
    assert.match(read(project, '.claude', 'factory', 'ledger.md'), /\| L1 \| 1 \| pre-existing \| accepted \(by an answers file\) \|/);
  });

  it('with full autonomy keeps an old finding in old code open and lists it, instead of waiting for an answer', async () => {
    const project = makeProject({ names: ['Alpha', 'Beta', 'Gamma'], review: {}, scenario: { '1:reviewer': OPEN }, settings: { autonomy: 'full' } });
    const result = await project.run({ env });
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.equal(git(project.root, 'log', '--format=%s', '-1'), 'Gamma (factory bucket 3)');
    assert.match(project.output.join('\n'), /Bucket 3: 1 older open item\(s\) are kept open by the autonomy rule, not answered by anyone/);
    assert.match(read(project, '.claude', 'factory', 'ledger.md'), /\| L1 \| 1 \| pre-existing \| open \(kept by the autonomy rule: yours to decide at the end\) \|/);
    assert.match(read(project, '.claude', 'factory', 'pr-3.md'), /Carried forward L1 .*kept open by the autonomy rule/);
  });

  it('lets the run go on when the next reviewer closes the item', async () => {
    const project = makeProject({ names: ['Alpha', 'Beta', 'Gamma'], review: {}, scenario: { '1:reviewer': UNCHECKED, '2:reviewer': { say: 'Ledger\n- L1: closed: checked on the phone\n\nBlocking: 0' } } });
    const result = await project.run({ env });
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.match(read(project, '.claude', 'factory', 'ledger.md'), /\| L1 \| 1 \| not checked \| closed in bucket 2 \|/);
  });
});

describe('a badly written technical line in the plan', () => {
  it('does not stop the run: each faulty "Design images:" sentence is named and every bucket is built', async () => {
    const project = makeProject({ names: ['Alpha', 'Beta', 'Gamma'] });
    const file = join(project.root, 'PLAN.md');
    const after = (text, number, name, line) => text.replace(`- Done when: file ${number}.txt exists (${name}).`, `- Done when: file ${number}.txt exists (${name}).\n${line}`);
    writeFileSync(file, after(after(readFileSync(file, 'utf8'), 2, 'Beta', '- Design images: (none)'), 3, 'Gamma', '- Design images: (exported by the earlier buckets)'));
    git(project.root, 'commit', '-q', '-a', '-m', 'plan');
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.match(project.output.join('\n'), /note: Bucket 2: .*"\(none\)" is not "<node id> = <image name>"/);
    assert.match(project.output.join('\n'), /note: Bucket 3: /);
  });
});

describe('the context of the local model server', () => {
  it('names 95 percent of the context as the point to warn at', () => {
    assert.equal(contextFullWarning(65536), 62259);
    assert.equal(contextFullWarning(131072), 124518);
  });

  it('a run that must stay local names a server context below the minimum at its start, and a call that filled it', async () => {
    const server = createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(request.url === '/props' ? { default_generation_settings: { n_ctx: 65536 } } : { data: [{ id: 'm/x', loaded: true }] }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const baseURL = `http://127.0.0.1:${server.address().port}/v1`;
      const config = JSON.stringify({ model: 'local/m/x', provider: { local: { options: { baseURL }, models: {} } } });
      const full = JSON.stringify({ type: 'assistant', message: { id: 'm1', usage: { input_tokens: 65000, cache_creation_input_tokens: 0, cache_read_input_tokens: 400, output_tokens: 5 } } });
      const project = makeProject({ names: ['Alpha'], worker: { env: { OPENCODE_CONFIG_CONTENT: config } }, scenario: { '1:builder': { early: [full] } } });
      const result = await project.run({ requireLocalWorkers: true });
      assert.equal(result.status, 'done', project.output.join('\n'));
      const output = project.output.join('\n');
      assert.match(output, /Warning: The server runs the model with a context of 65536 tokens, below 131072/);
      assert.match(output, /Warning: the builder worker of bucket 1 used 65,400 of the server's 65,536 tokens of context/);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe('one run at a time', () => {
  const lock = (project) => join(project.root, '.claude', 'factory', 'run.lock');

  it('does not start while another run of this folder is alive, and starts over a lock nobody holds', async () => {
    const project = makeProject({ names: ['Alpha'] });
    mkdirSync(join(project.root, '.claude', 'factory'), { recursive: true });
    // The parent of this test process is alive for as long as the test runs.
    writeFileSync(lock(project), JSON.stringify({ pid: process.ppid, startedAt: 'earlier' }));
    const refused = await project.run();
    assert.equal(refused.status, 'not-ready');
    assert.match(refused.problems[0], /another factory run is already working in this folder/);
    assert.equal(project.calls().length, 0);
    writeFileSync(lock(project), JSON.stringify({ pid: 999999999, startedAt: 'long ago' }));
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
    assert.ok(!existsSync(lock(project)), 'the lock goes when the run ends');
  });
});

describe('changes to the plan between two starts', () => {
  it('lists the added and removed lines, without the table rows the script marks itself', () => {
    const before = '| 1 | Alpha | todo |\n- Design: a\n- Goal: x\n';
    const now = '| 1 | Alpha | done |\n- Design: a, b\n- Goal: x\n- Note: owner-approved\n';
    assert.deepEqual(planLineChanges(before, now), { added: ['- Design: a, b', '- Note: owner-approved'], removed: ['- Design: a'] });
  });

  it('says at the next start what was changed, and nothing when nothing was', async () => {
    const project = makeProject({ names: ['Alpha'] });
    assert.equal((await project.run()).status, 'done');
    project.output.length = 0;
    await project.run();
    assert.ok(!project.output.some((line) => /PLAN\.md was changed/.test(line)), project.output.join('\n'));
    appendFileSync(join(project.root, 'PLAN.md'), '\n- Note: owner-approved\n');
    project.output.length = 0;
    await project.run();
    assert.ok(project.output.some((line) => /^Warning: PLAN\.md was changed since the script last ended \(1 line\(s\) added, 0 removed\)/.test(line)), project.output.join('\n'));
    assert.match(readFileSync(join(project.root, '.claude', 'factory', 'plan-changes.md'), 'utf8'), /\+ - Note: owner-approved/);
  });
});

describe('the run log', () => {
  it('keeps everything the run prints in .claude/factory/run-log.txt as UTF-8, whatever the shell does to its output', async () => {
    const project = makeProject({ names: ['Alpha'] });
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    const bytes = readFileSync(join(project.root, '.claude', 'factory', 'run-log.txt'));
    assert.notEqual(bytes[0], 0xff, 'not UTF-16');
    // Each line of the file starts with the time it was written; the screen output does not have it.
    const lines = bytes.toString('utf8').split('\n');
    assert.match(lines[0], /^\[\d\d:\d\d:\d\d\] /, 'a line has a time (the rest of a many-line message has none)');
    assert.equal(lines.map((line) => line.replace(/^\[\d\d:\d\d:\d\d\] /, '')).join('\n'), `${project.output.join('\n')}\n`);
    assert.match(bytes.toString('utf8'), /Bucket 1 Alpha: built and committed/);
  });
});

describe('projects on other stacks', () => {
  const restored = (files) => {
    const root = mkdtempSync(join(tmpdir(), 'factory-stack-'));
    for (const file of files) writeFileSync(join(root, file), '');
    const calls = [];
    const result = restoreDependencies(root, { run: (program, args) => { calls.push([program, ...args].join(' ')); return { status: 0, stderr: '' }; } });
    rmSync(root, { recursive: true, force: true });
    return { ...result, calls };
  };

  it('restores what the lockfile or project file of each stack says', () => {
    const cases = [
      [['uv.lock'], ['uv sync --frozen']],
      [['poetry.lock'], ['poetry install --no-interaction']],
      [['Pipfile.lock'], ['pipenv sync']],
      [['packages.lock.json'], ['dotnet restore --locked-mode']],
      [['App.sln'], ['dotnet restore']],
      [['Api.csproj'], ['dotnet restore']],
      [['go.mod', 'go.sum'], ['go mod download']],
    ];
    for (const [files, expected] of cases) assert.deepEqual(restored(files).calls, expected, files.join(', '));
  });

  it('restores both halves of a project with two stacks, and only one JavaScript manager', () => {
    const both = restored(['package-lock.json', 'yarn.lock', 'App.sln']);
    assert.deepEqual(both.calls, ['npm ci', 'dotnet restore']);
    assert.match(both.note, /package-lock\.json[\s\S]*App\.sln/);
  });

  it('installs nothing from a requirements.txt, and says why', () => {
    const result = restored(['requirements.txt']);
    assert.equal(result.ok, false);
    assert.deepEqual(result.calls, []);
    assert.match(result.note, /requirements\.txt[\s\S]*environment/);
  });

  it('answers a builder that asks to run a Python or .NET command', async () => {
    for (const question of ['may I run pytest again after the change?', 'Can I run dotnet test?']) {
      const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { handoff: 'blocked', question } } });
      assert.equal((await project.run()).status, 'done', project.output.join('\n'));
      assert.match(project.output.join('\n'), /Recovered \(command-permission\)/);
    }
  });

  it('has the reviewer check changed test files of Python, C# and Go projects, and no look-alikes', async () => {
    const tests = ['app/test_total.py', 'app/total_test.py', 'pkg/total_test.go', 'Api.Tests/OrderFlow.cs', 'Api/OrderServiceTests.cs'];
    const others = ['app/latest.py', 'pkg/contest.go', 'Api/Contests.cs', 'app/protest_note.py'];
    const changed = Object.fromEntries([...tests, ...others].map((file) => [file, 'changed']));
    const project = makeProject({ names: ['Alpha'], review: {}, scenario: { '1:builder:1': { writes: { '1.txt': 'built 1', ...changed } } } });
    for (const file of Object.keys(changed)) {
      mkdirSync(join(project.root, file, '..'), { recursive: true });
      writeFileSync(join(project.root, file), 'original');
    }
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '--amend', '--no-edit');
    const result = await project.run({ env: { ...ENV, REVIEW_MODE: 'advisory' } });
    assert.equal(result.status, 'done', project.output.join('\n'));
    const [, listed] = project.calls().find((call) => call.role === 'reviewer').prompt.match(/Existing test files this bucket changed: (.*?)\. Check that/);
    assert.deepEqual(listed.split(', ').sort(), [...tests].sort());
  });

  it('runs a dotnet command from a "Verify by" or "Layout check" line', () => {
    assert.deepEqual(verifyBy('- Verify by: `dotnet test Api.Tests`, `uv run pytest` and a look at `Api/Orders.cs`').commands, ['dotnet test Api.Tests', 'uv run pytest']);
  });
});

describe('the diagnoser before the owner', () => {
  const env = { ...ENV, REVIEW_MODE: 'advisory' };
  // The finding must point at a file this bucket changes, or it counts as found in old code and holds nothing.
  const FINDING = 'Blocking findings\n1. `1.txt:1` the total is wrong\n\nBlocking: 1';
  const DIAGNOSIS = 'In `check.mjs` add the lines up before printing.';
  const stuck = (extra = {}) => makeProject({ names: ['Alpha'], review: {}, scenario: { '1:reviewer': { say: FINDING }, '1:diagnoser': { handoff: 'none', say: DIAGNOSIS }, ...extra } });
  const roles = (project) => project.calls().map((call) => call.role);

  it('is called once, after two fix rounds, and its instruction goes to the third; the stop shows it', async () => {
    const project = stuck();
    const result = await project.run({ env });
    assert.equal(result.status, 'stopped', project.output.join('\n'));
    assert.deepEqual(roles(project), ['builder', 'reviewer', 'fixer', 'reviewer', 'fixer', 'reviewer', 'diagnoser', 'fixer', 'reviewer']);
    const fixers = project.calls().filter((call) => call.role === 'fixer');
    assert.doesNotMatch(fixers[1].prompt, /add the lines up/);
    assert.match(fixers[2].prompt, /## The diagnosis[\s\S]*add the lines up/);
    const asked = project.calls().find((call) => call.role === 'diagnoser').prompt;
    assert.match(asked, /the total is wrong/);
    assert.doesNotMatch(asked, /screenshot|design image|browser/i, 'a project without screens hears nothing about them');
    assert.match(readFileSync(join(project.root, '.claude', 'factory', 'report.md'), 'utf8'), /after 3 fix rounds[\s\S]*add the lines up/);
  });

  it('is not called again after a restart; the saved diagnosis is used', async () => {
    const project = stuck();
    await project.run({ env });
    await project.run({ env });
    assert.equal(project.calls().filter((call) => call.role === 'diagnoser').length, 1);
    assert.match(project.calls().filter((call) => call.role === 'fixer').at(-1).prompt, /add the lines up/);
  });

  it('is not needed when the second fix round settles the findings', async () => {
    const project = stuck({ '1:reviewer:3': { say: 'Blocking: 0' } });
    assert.equal((await project.run({ env })).status, 'done', project.output.join('\n'));
    assert.equal(roles(project).includes('diagnoser'), false);
  });

  it('may only read: a diagnoser that writes a file stops the run', async () => {
    const project = stuck({ '1:diagnoser': { handoff: 'none', say: DIAGNOSIS, writes: { 'helpful.txt': 'x' } } });
    const result = await project.run({ env });
    assert.equal(result.status, 'stopped');
    assert.match(result.reason, /diagnoser changed files/);
    assert.equal(roles(project).filter((role) => role === 'fixer').length, 2);
  });

  it('that fails does not stop the third round', async () => {
    const project = stuck({ '1:diagnoser': { handoff: 'none', exit: 1 } });
    await project.run({ env });
    assert.equal(roles(project).filter((role) => role === 'fixer').length, 3);
    assert.match(project.output.join('\n'), /no diagnosis/);
  });
});

describe('evidence written by the driver itself', () => {
  it('records what the checks ran for a bucket whose builder never called the guard, so the reviewer has it', async () => {
    const project = makeProject({ names: ['Alpha'] });
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    const evidence = readFileSync(join(project.root, '.claude', 'factory', 'evidence', '1.md'), 'utf8');
    assert.match(evidence, /by factory-run\.mjs \(the driver\)\. Result: all passed\./);
    assert.match(evidence, /Handoff: complete and done/);
  });
});

describe('the changelog when git has no hook that writes it (round 5: no entry for any bucket)', () => {
  // The kit's changelog script, reduced to what the driver calls: `should-skip` (exit 1 = do not skip) and `add`, which reads the
  // bump and the entry from the environment.
  const FAKE_CHANGELOG = `import { readFileSync, writeFileSync } from 'node:fs';
const command = process.argv[2];
if (command === 'should-skip') process.exit(1);
if (command === 'add') {
  const text = readFileSync('CHANGELOG.md', 'utf8');
  writeFileSync('CHANGELOG.md', text.replace('## Unreleased\\n', \`## Unreleased\\n\\n- \${process.env.CHANGELOG_ENTRY} [\${process.env.CHANGELOG_BUMP}]\\n\`));
}
`;
  const withChangelog = () => {
    const project = makeProject({ names: ['Alpha', 'Beta'] });
    writeFileSync(join(project.root, 'CHANGELOG.md'), '# Changelog\n\n## Unreleased\n');
    mkdirSync(join(project.root, 'scripts'), { recursive: true });
    writeFileSync(join(project.root, 'scripts', 'changelog.mjs'), FAKE_CHANGELOG);
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '-m', 'add the changelog');
    return project;
  };

  it('writes the entry itself before the commit of each bucket, and the entry is in the commit', async () => {
    const project = withChangelog();
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    const changelog = spawnSync('git', ['show', 'HEAD:CHANGELOG.md'], { cwd: project.root, encoding: 'utf8' }).stdout;
    assert.match(changelog, /Alpha \(bucket 1\) \[patch\]/);
    assert.match(changelog, /Beta \(bucket 2\) \[patch\]/);
    assert.match(project.output.join('\n'), /the changelog entry was written by the script, because git has no hook that writes it/);
  });

  it('puts the changelog back when the hook refuses the commit, so a restart writes the entry once and not twice (round 6)', async () => {
    const project = withChangelog();
    writeFileSync(join(project.root, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const result = await project.run();
    assert.equal(result.status, 'stopped', project.output.join('\n'));
    const changed = spawnSync('git', ['diff', 'HEAD', '--name-only', '--', 'CHANGELOG.md'], { cwd: project.root, encoding: 'utf8' }).stdout.trim();
    assert.equal(changed, '', 'CHANGELOG.md is back at its committed text, in the index and in the folder');
    assert.match(project.output.join('\n'), /the changelog entry was written by the script/);
  });

  it('uses the bump a bucket asks for with a Changelog line', async () => {
    const project = withChangelog();
    const plan = join(project.root, 'PLAN.md');
    writeFileSync(plan, readFileSync(plan, 'utf8').replace(/(\*\*Bucket 1:[^\n]*\n)/, '$1- Changelog: minor\n'));
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '-m', 'ask for a minor bump');
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.match(spawnSync('git', ['show', 'HEAD:CHANGELOG.md'], { cwd: project.root, encoding: 'utf8' }).stdout, /Alpha \(bucket 1\) \[minor\]/);
  });

  it('does nothing about the changelog in a project without the script', async () => {
    const project = makeProject({ names: ['Alpha'] });
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.doesNotMatch(project.output.join('\n'), /changelog entry/);
  });
});

describe('savedSourcesText: the saved design values as the text of a prompt', () => {
  it('is empty for a project that saved nothing', () => {
    assert.equal(savedSourcesText(makeProject().root), '');
  });
  it('lists the text styles of design/figma-spec.json with their exact numbers', () => {
    const project = makeProject();
    mkdirSync(join(project.root, 'design'), { recursive: true });
    const style = { fontFamily: 'Manrope', fontWeight: 700, fontSize: 13, lineHeightPx: 16.9, letterSpacingPx: 1.04, textCase: 'UPPER', uses: 2, nodes: ['72:20251'] };
    writeFileSync(join(project.root, 'design', 'figma-spec.json'), JSON.stringify({ source: { fileKey: 'K', fetchedAt: 'T' }, textStyles: [style], frames: [] }));
    const text = savedSourcesText(project.root);
    assert.match(text, /design\/figma-spec\.json holds the exact values of the design/);
    assert.match(text, /Manrope 700, size 13, line height 16\.9 px, letter spacing 1\.04 px, UPPER \(2 uses, e\.g\. node 72:20251\)/);
  });
  it('says so when a saved file cannot be read, instead of leaving it out', () => {
    const project = makeProject();
    mkdirSync(join(project.root, 'design', 'sources', 'figma'), { recursive: true });
    writeFileSync(join(project.root, 'design', 'figma-spec.json'), '{ broken');
    writeFileSync(join(project.root, 'design', 'sources', 'figma', 'index.json'), '{ broken');
    const text = savedSourcesText(project.root);
    assert.match(text, /design\/figma-spec\.json could not be read/);
    assert.match(text, /design\/sources\/figma\/index\.json could not be read/);
  });
});

// The driver runs the real crawl runner; only Playwright's command line is a stand-in. It "sees" a control that was
// dead before the run, and one that appears once the first bucket's file exists.
describe('the interaction crawl in the factory run', () => {
  const CRAWL_E2E = "import { mkdirSync, writeFileSync } from 'node:fs';\nmkdirSync('e2e-out', { recursive: true });\nwriteFileSync('e2e-out/home.png', 'png');\n";
  const FAKE_PLAYWRIGHT = `
const fs = require('node:fs');
fs.mkdirSync('.claude/factory', { recursive: true });
fs.appendFileSync('.claude/factory/crawl-runs.txt', 'run\\n');
const dead = (name) => ({ route: '/', state: '', width: 1920, kind: 'button', name, cursor: 'pointer', hoverChanged: false, clickChanged: false });
const controls = [dead('Old'), ...(fs.existsSync('1.txt') ? [dead('Fresh')] : [])];
fs.writeFileSync(process.env.FACTORY_CRAWL_OUT, JSON.stringify({ states: 1, controls }));
process.exit(fs.existsSync('.claude/factory/CRAWL_FAILS') ? 1 : 0);
`;
  const ENVIRONMENT = { ...ENV, TEST_E2E: 'browser', REVIEW_MODE: 'advisory' };

  function crawlProject({ names = ['Alpha'], e2e = true, settings = {}, scenario = {} } = {}) {
    const project = makeProject({ names, review: {}, settings, scenario });
    const write = (path, text) => {
      mkdirSync(join(project.root, path, '..'), { recursive: true });
      writeFileSync(join(project.root, path), text);
    };
    let plan = readFileSync(join(project.root, 'PLAN.md'), 'utf8');
    if (e2e) plan = plan.replace(/^- Done when: .*$/gm, '$&\n- E2E: yes');
    write('PLAN.md', plan);
    write('AGENTS.md', '# Demo\n\n## Commands\n\n```\nnode check.mjs   # test\nnode e2e.mjs   # e2e\n```\n');
    write('e2e.mjs', CRAWL_E2E);
    write('playwright.config.mjs', 'export default {};\n');
    write('.gitignore', '.claude/factory/\nnode_modules/\n');
    write('node_modules/@playwright/test/package.json', '{ "name": "@playwright/test", "version": "0.0.0" }');
    write('node_modules/@playwright/test/cli.js', FAKE_PLAYWRIGHT);
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '--amend', '--no-edit');
    const runs = () => {
      const file = join(project.root, '.claude', 'factory', 'crawl-runs.txt');
      return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).length : 0;
    };
    const prText = (id) => readFileSync(join(project.root, '.claude', 'factory', `pr-${id}.md`), 'utf8');
    return { ...project, runs, prText };
  }
  const of = (project, role) => project.calls().filter((call) => call.role === role);

  it('sends what is new since before the bucket to one fixer, lists everything for the reviewer, and does not stop', async () => {
    const project = crawlProject();
    const result = await project.run({ env: ENVIRONMENT });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(project.runs(), 3, 'before the bucket, after it, and after the fix');
    assert.equal(of(project, 'fixer').length, 1);
    assert.match(of(project, 'fixer')[0].prompt, /interaction crawl[\s\S]*dead-control: "Fresh"/);
    assert.doesNotMatch(of(project, 'fixer')[0].prompt, /dead-control: "Old"/);
    const [reviewer] = of(project, 'reviewer');
    assert.match(reviewer.prompt, /New with this bucket:[\s\S]*"Fresh"[\s\S]*Already there before it:[\s\S]*"Old"/);
    assert.match(project.prText(1), /Interaction crawl[\s\S]*"Fresh"/);
    assert.equal(existsSync(join(project.root, '.factory-crawl')), false);
  });

  it('does not crawl on a review fix round, and crawls once the review is clean', async () => {
    const blocking = { say: 'Plan used: yes\n\n1. [bug] something is wrong\n\nBlocking: 1' };
    const project = crawlProject({ scenario: { '1:reviewer:1': blocking, '1:reviewer:2': blocking } });
    const result = await project.run({ env: ENVIRONMENT });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(project.runs(), 4, 'before the bucket, after it, after the crawl fix, and after the clean review');
    const reviews = of(project, 'reviewer');
    assert.equal(reviews.length, 3);
    assert.doesNotMatch(reviews[2].prompt, /New with this bucket/);
    assert.match(project.output.join('\n'), /the interaction crawl waits until the review is clean/);
  });

  it('does not send a finding of an earlier bucket to a later one again', async () => {
    const project = crawlProject({ names: ['Alpha', 'Beta'] });
    const result = await project.run({ env: ENVIRONMENT });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.deepEqual(of(project, 'fixer').map((call) => call.bucket), ['1']);
    assert.equal(project.runs(), 4);
  });

  const sweepOf = (project) => join(project.root, '.claude', 'factory', 'final-sweep.md');

  it('sweeps after the last bucket, clicking through again only when something was built since the last look', async () => {
    const single = crawlProject();
    await single.run({ env: ENVIRONMENT });
    assert.equal(single.runs(), 3, 'the look after the last fix is still current');
    assert.match(readFileSync(sweepOf(single), 'utf8'), /# Final sweep[\s\S]*dead-control/);
    assert.match(single.prText(1), /### Final sweep[\s\S]*dead-control: "Fresh"/);

    const later = crawlProject({ names: ['Alpha', 'Beta'] });
    const plan = readFileSync(join(later.root, 'PLAN.md'), 'utf8').replace(/(\*\*Bucket 2[\s\S]*?)\n- E2E: yes/, '$1');
    writeFileSync(join(later.root, 'PLAN.md'), plan);
    git(later.root, 'add', '-A');
    git(later.root, 'commit', '-q', '--amend', '--no-edit');
    const result = await later.run({ env: ENVIRONMENT });
    assert.equal(result.status, 'done', later.output.join('\n'));
    assert.equal(later.runs(), 4, 'before, after bucket 1, after its fix, and once more because bucket 2 came after');
    assert.match(later.output.join('\n'), /Final sweep/);
    assert.match(later.prText(2), /### Final sweep[\s\S]*dead-control/);
    assert.doesNotMatch(later.prText(1), /### Final sweep/);
  });

  it('has nothing to sweep in a project without a user interface', async () => {
    const plain = crawlProject({ e2e: false });
    await plain.run({ env: ENVIRONMENT });
    assert.equal(plain.runs(), 0);
    assert.equal(existsSync(sweepOf(plain)), false);
    assert.doesNotMatch(plain.output.join('\n'), /Final sweep/);
  });

  it('does not click through the app again for a bucket that changed only backend files, and says so', async () => {
    const project = crawlProject();
    for (const folder of ['api', 'e2e']) mkdirSync(join(project.root, folder));
    project.setScenario({ '1:builder': { writes: { '1.txt': 'built 1', 'api/orders.py': 'x = 1', 'api/test_orders.py': 'pass', 'e2e/orders.spec.ts': '// spec' } } });
    const result = await project.run({ env: ENVIRONMENT });
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.equal(project.runs(), 1, 'only the look before the first bucket');
    assert.match(project.output.join('\n'), /interaction crawl is skipped[\s\S]*only backend files/);
  });

  it('still clicks through when a backend bucket also touches a page', async () => {
    const mixed = crawlProject();
    for (const folder of ['api', 'app']) mkdirSync(join(mixed.root, folder));
    mixed.setScenario({ '1:builder': { writes: { '1.txt': 'built 1', 'api/orders.py': 'x = 1', 'app/orders.tsx': 'export {};' } } });
    await mixed.run({ env: ENVIRONMENT });
    assert.equal(mixed.runs(), 3, `before the bucket, after its checks and after the fixer that got the new finding\n${mixed.output.join('\n')}`);
    assert.doesNotMatch(mixed.output.join('\n'), /interaction crawl is skipped/);
  });

  it('says why a bucket with a user interface gets no crawl', async () => {
    const off = crawlProject({ names: ['Alpha', 'Beta'], settings: { crawl: false } });
    await off.run({ env: ENVIRONMENT });
    assert.equal(off.output.filter((line) => /interaction crawl is not used[\s\S]*"crawl": false/.test(line)).length, 1, off.output.join('\n'));
    const native = crawlProject();
    await native.run({ env: { ...ENVIRONMENT, TEST_E2E: 'native' } });
    assert.match(native.output.join('\n'), /interaction crawl is not used[\s\S]*tests\.e2e is "native"/);
    const plain = crawlProject({ e2e: false, settings: { crawl: false } });
    await plain.run({ env: ENVIRONMENT });
    assert.doesNotMatch(plain.output.join('\n'), /interaction crawl/i, 'a bucket without a user interface hears nothing');
  });

  it('leaves a bucket without a user interface alone, and can be switched off', async () => {
    const plain = crawlProject({ e2e: false });
    await plain.run({ env: ENVIRONMENT });
    assert.equal(plain.runs(), 0);
    const off = crawlProject({ settings: { crawl: false } });
    await off.run({ env: ENVIRONMENT });
    assert.equal(off.runs(), 0);
  });

  it('a crawl that does not finish is reported as a gap, sends no fixer and does not stop the run', async () => {
    const project = crawlProject();
    mkdirSync(join(project.root, '.claude', 'factory'), { recursive: true });
    writeFileSync(join(project.root, '.claude', 'factory', 'CRAWL_FAILS'), '');
    const result = await project.run({ env: ENVIRONMENT });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(of(project, 'fixer').length, 0);
    assert.match(project.prText(1), /interaction crawl did not finish/i);
  });
});

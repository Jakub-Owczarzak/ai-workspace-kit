// Run: node --test factory-run-pr.test.mjs
// The factory driver: pr mode and the design guard in the review loop.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { capPrBody, contextStats, PR_BODY_LIMIT, pushedSentence, renderContext, parseArgs, stackSection, withStackSection } from './factory-run.mjs';
import { ENV, git, makeProject } from '../../test-support/factory-run-fixtures.mjs';

describe('the size of a pull request description and the last line of a run', () => {
  const image = (n) => `![shot ${n}](https://github.com/o/r/blob/abc/shots/bucket-2/home-web-1440-light-${n}.png?raw=true)`;

  it('leaves a short body alone', () => {
    assert.equal(capPrBody('## Title\n\ntext'), '## Title\n\ntext');
  });

  it('drops screenshot links from the end until the body fits, says how many, and keeps the text around them', () => {
    const body = ['## Title', '### Screenshots', '', ...Array.from({ length: 900 }, (_, n) => image(n)), '', '## Known gaps', '- one'].join('\n');
    assert.ok(body.length > 65536);
    const cut = capPrBody(body);
    assert.ok(cut.length <= PR_BODY_LIMIT, String(cut.length));
    const left = 900 - (cut.match(/^!\[/gm) ?? []).length;
    assert.match(cut, new RegExp(`_${left} more screenshot\\(s\\) are not listed here`));
    assert.ok(cut.includes(image(0)), 'the first screenshots stay');
    assert.match(cut, /## Known gaps\n- one$/, 'the text after the screenshots stays');
  });

  it('cuts a body that is too long without any screenshot', () => {
    const cut = capPrBody('x'.repeat(70000));
    assert.ok(cut.length <= PR_BODY_LIMIT);
    assert.match(cut, /The description was cut here/);
  });

  it('does not claim nothing was pushed when the pull requests of the run are on the remote', () => {
    assert.equal(pushedSentence([], {}), 'Nothing was pushed.');
    assert.match(pushedSentence([], { prs: { a: {}, b: {} } }), /^Nothing new to push; 2 pull requests of this run are on the remote/);
    assert.match(pushedSentence(['a'], { prs: { a: {} } }), /^Pushed 1 branch and opened/);
  });
});

describe('pr mode: push and pull requests (a stand-in gh, a local bare remote)', () => {
  // The stand-in gh keeps its pull requests in a JSON file outside the project and logs every call.
  const FAKE_GH = `import fs from 'node:fs';
const [store, ...args] = process.argv.slice(2);
const data = fs.existsSync(store) ? JSON.parse(fs.readFileSync(store, 'utf8')) : { prs: [], calls: [] };
data.calls.push(args);
const flag = (name) => args[args.indexOf(name) + 1];
let out = '';
if (args[0] === 'pr' && args[1] === 'list') out = JSON.stringify(data.prs.filter((pr) => pr.head === flag('--head')).map(({ number, url }) => ({ number, url })));
if (args[0] === 'pr' && args[1] === 'create') {
  const number = data.prs.length + 1;
  const url = 'https://github.com/owner/repo/pull/' + number;
  data.prs.push({ number, url, head: flag('--head'), base: flag('--base'), title: flag('--title'), body: fs.readFileSync(flag('--body-file'), 'utf8') });
  out = url;
}
if (args[0] === 'pr' && args[1] === 'edit') { const pr = data.prs.find((item) => String(item.number) === args[2]); if (args.includes('--base')) pr.base = flag('--base'); pr.body = fs.readFileSync(flag('--body-file'), 'utf8'); }
let code = 0;
let err = '';
if (args[0] === 'pr' && args[1] === 'view') { const pr = data.prs.find((item) => String(item.number) === args[2]); out = JSON.stringify({ body: pr.body }); }
// data.stackFail makes "gh stack link" fail the way gh does when the extension is not installed.
if (args[0] === 'stack' && args[1] === 'link' && data.stackFail) { code = 1; err = 'unknown command "stack" for "gh"'; }
if (args[0] === 'stack' && args[1] === 'link' && !data.stackFail) data.linked = true;
if (args[0] === 'extension') out = data.noStackExtension ? '' : 'gh stack github/gh-stack v0.3.0';
// What GitHub says about a pull request's stack; data.stackUnseen is a link that reports success and makes no stack.
if (args[0] === 'api') out = data.linked && !data.stackUnseen ? '1' : '';
// CI: data.checks maps a PR number to the results of its next watches ('pass', 'fail' or 'none'); a missing one passes.
if (args[0] === 'pr' && args[1] === 'checks') {
  if (args.includes('--json')) out = JSON.stringify([{ name: 'test', state: 'FAILURE', link: 'https://github.com/owner/repo/actions/runs/77/job/1' }]);
  else {
    const next = (data.checks?.[args[2]] ?? []).shift() ?? 'pass';
    if (next === 'none') { code = 1; err = "no checks reported on the 'x' branch"; }
    else if (next === 'fail') { code = 1; out = 'test\\tfail'; }
    else out = 'test\\tpass';
  }
}
if (args[0] === 'run' && args[1] === 'view') out = data.log ?? 'test\\tError: expected 2 to equal 3';
fs.writeFileSync(store, JSON.stringify(data));
if (out) console.log(out);
if (err) console.error(err);
process.exit(code);
`;
  const prProject = (options = {}) => {
    const project = makeProject(options);
    const outside = join(dirname(project.root), 'outside');
    writeFileSync(join(outside, 'fake-gh.mjs'), FAKE_GH);
    const remote = join(dirname(project.root), 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', remote]);
    git(project.root, 'remote', 'add', 'origin', remote);
    git(project.root, 'push', '-q', 'origin', 'main');
    const store = join(outside, 'gh.json');
    writeFileSync(store, JSON.stringify({ prs: [], calls: [], ...(options.ci ?? {}) }));
    const gh = () => (existsSync(store) ? JSON.parse(readFileSync(store, 'utf8')) : { prs: [], calls: [] });
    const runPr = (extra = {}, env = {}) => project.run({ env: { ...ENV, FACTORY_MODE: 'pr', FACTORY_HOST: 'github', FACTORY_PUSH_CONFIRM: 'auto', ...env }, ghCommand: ['node', join(outside, 'fake-gh.mjs'), store], ciWaitMs: 0, ...extra });
    return { ...project, remote, gh, runPr };
  };
  const remoteHas = (project, branch) => execFileSync('git', ['--git-dir', project.remote, 'rev-parse', branch], { encoding: 'utf8' }).trim();
  const reportText = (project) => readFileSync(join(project.root, '.claude', 'factory', 'report.md'), 'utf8');

  it('watches CI bottom up; a red layer gets a fixer, a commit, a push, and the layer above is restacked by merge', async () => {
    const project = prProject({ ci: { checks: { 1: ['fail', 'pass'], 2: ['pass'] } }, scenario: { '1:fixer:1': { writes: { 'ci.txt': 'fixed' } } } });
    const result = await project.runPr();
    assert.equal(result.status, 'done', JSON.stringify(result));
    const fixer = project.calls().find((call) => call.role === 'fixer');
    assert.match(fixer.prompt, /The CI of pull request .*pull\/1 .* is red/);
    assert.match(fixer.prompt, /expected 2 to equal 3/, 'the failed log reached the fixer');
    assert.match(git(project.root, 'log', '-1', '--format=%s', 'factory/1-alpha'), /fix CI \(factory bucket 1\)/);
    assert.equal(remoteHas(project, 'factory/1-alpha'), git(project.root, 'rev-parse', 'factory/1-alpha'), 'the fix was pushed');
    assert.equal(spawnSync('git', ['-C', project.root, 'merge-base', '--is-ancestor', 'factory/1-alpha', 'factory/2-beta']).status, 0, 'the upper layer contains the fix');
    assert.equal(remoteHas(project, 'factory/2-beta'), git(project.root, 'rev-parse', 'factory/2-beta'), 'the restacked layer was pushed');
    const watches = project.gh().calls.filter((call) => call[1] === 'checks' && call.includes('--watch')).map((call) => call[2]);
    assert.deepEqual(watches, ['1', '1', '2'], 'bottom layer first, then again after the fix, then the next layer');
    assert.equal(project.gh().prs.length, 2, 'no new pull request for a fix');
  });

  describe('the security step at the start', () => {
    const BRANCH = 'factory/security-2026-12-30';
    /** Stands in for security-start.mjs: the first call commits an upgrade to its own branch, a continued one only looks. */
    const upgrade = (project, seen = []) => async ({ root, continued }) => {
      seen.push(continued);
      if (continued) return { status: 'clean', summary: 'Security: looked again.' };
      const base = git(root, 'rev-parse', 'HEAD');
      git(root, 'switch', '-q', '-c', BRANCH);
      writeFileSync(join(root, 'package-lock.json'), '{}');
      git(root, 'add', 'package-lock.json');
      git(root, 'commit', '-q', '-m', 'Upgrade 1 package');
      mkdirSync(join(root, '.claude', 'factory'), { recursive: true });
      writeFileSync(join(root, '.claude', 'factory', 'pr-security.md'), '## Upgrade 1 package\n\nws 1 to 2\n');
      return { status: 'fixed', branch: BRANCH, base, summary: 'Security: 1 fixed.' };
    };

    it('gets the lowest pull request, and the plan is built on top of it', async () => {
      const project = prProject({});
      const result = await project.runPr({ securityCheck: upgrade(project) });
      assert.equal(result.status, 'done', JSON.stringify(result));
      assert.deepEqual(project.gh().prs.map(({ head, base }) => [head, base]), [[BRANCH, 'main'], ['factory/1-alpha', BRANCH], ['factory/2-beta', 'factory/1-alpha']]);
      assert.equal(project.gh().prs[0].title, 'Upgrade 1 package');
      assert.equal(git(project.root, 'diff', '--name-only', `main..${BRANCH}`), 'package-lock.json');
      assert.equal(spawnSync('git', ['-C', project.root, 'merge-base', '--is-ancestor', BRANCH, 'factory/1-alpha']).status, 0);
      const summary = readFileSync(join(project.root, '.claude', 'factory', 'summary.md'), 'utf8');
      assert.match(summary, /- Security: 1 fixed\.\n {2}Pull request: https/);
    });

    it('with one pull request per run it is a commit of its own in it, and its branch is gone', async () => {
      const project = prProject({});
      const result = await project.runPr({ securityCheck: upgrade(project) }, { FACTORY_PR_LAYOUT: 'single' });
      assert.equal(result.status, 'done', JSON.stringify(result));
      const { prs } = project.gh();
      assert.equal(prs.length, 1);
      assert.equal(prs[0].base, 'main');
      assert.match(prs[0].body, /## Upgrade 1 package\n\nws 1 to 2/);
      assert.match(git(project.root, 'log', '--format=%s', `main..${prs[0].head}`), /Upgrade 1 package/);
      assert.equal(git(project.root, 'branch', '--list', 'factory/security-*'), '');
    });

    it('a red security layer gets no fixer; the layers above are still watched, then the run says so', async () => {
      const project = prProject({ ci: { checks: { 1: ['fail', 'fail', 'fail', 'fail'] } } });
      const result = await project.runPr({ securityCheck: upgrade(project) }, { FACTORY_SUPERVISOR: 'off' });
      assert.equal(result.status, 'stopped');
      assert.match(result.reason, /CI is red on the security upgrade/);
      assert.equal(project.calls().filter((call) => call.role === 'fixer').length, 0);
      assert.ok(project.output.some((line) => /factory\/2-beta: CI is green/.test(line)));
    });

    it('waits for the yes to push like every other branch, and a second start only looks', async () => {
      const project = prProject({});
      const seen = [];
      const securityCheck = upgrade(project, seen);
      const asked = await project.runPr({ securityCheck }, { FACTORY_PUSH_CONFIRM: 'ask' });
      assert.match(asked.reason, /Waiting for your yes/);
      assert.match(reportText(project), new RegExp(`- ${BRANCH} -> main: "Upgrade 1 package"`));
      const result = await project.runPr({ securityCheck, pushApproved: true }, { FACTORY_PUSH_CONFIRM: 'ask' });
      assert.equal(result.status, 'done', JSON.stringify(result));
      assert.deepEqual(seen, [false, true]);
      assert.equal(project.gh().prs.length, 3);
    });

    it('a malicious package stops the start before any check or worker runs', async () => {
      const project = prProject({});
      const result = await project.runPr({ securityCheck: async () => ({ status: 'malicious', summary: 'Security: MALICIOUS package: bad@1.0.0.' }) });
      assert.equal(result.status, 'not-ready');
      assert.match(result.problems[0], /bad@1\.0\.0/);
      assert.equal(project.calls().length, 0);
      assert.equal(existsSync(join(project.root, '.claude', 'factory', 'baseline.json')), false);
    });

    it('a check that crashes does not stop the run, and the summary says it was not checked', async () => {
      const project = prProject({});
      const result = await project.runPr({ securityCheck: async () => { throw new Error('fetch failed'); } });
      assert.equal(result.status, 'done', JSON.stringify(result));
      assert.match(readFileSync(join(project.root, '.claude', 'factory', 'summary.md'), 'utf8'), /NOT CHECKED: fetch failed/);
    });

    it('does not upgrade on top of the commits of another branch, where the plan cannot start either', async () => {
      const project = prProject({});
      git(project.root, 'switch', '-q', '-c', 'someone/else');
      writeFileSync(join(project.root, 'other.txt'), 'x');
      git(project.root, 'add', 'other.txt');
      git(project.root, 'commit', '-q', '-m', 'Other work');
      const seen = [];
      const result = await project.runPr({ securityCheck: upgrade(project, seen) }, { FACTORY_SUPERVISOR: 'off' });
      assert.equal(result.status, 'stopped');
      assert.deepEqual(seen, [true]);
      git(project.root, 'switch', '-q', 'main');
      assert.equal((await project.runPr({ securityCheck: upgrade(project, seen) })).status, 'done');
      assert.deepEqual(seen, [true, false], 'from the default branch the upgrade is made after all');
    });

    it('without the option nothing about security is said or saved', async () => {
      const project = prProject({});
      assert.equal((await project.runPr()).status, 'done');
      assert.equal(project.output.filter((line) => /security/i.test(line)).length, 0);
      assert.equal(JSON.parse(readFileSync(join(project.root, '.claude', 'factory', 'driver-state.json'), 'utf8')).security, undefined);
    });
  });

  it('waits for checks that appear late instead of calling the repository one without CI', async () => {
    const project = prProject({ ci: { checks: { 1: ['none', 'none', 'pass'] } } });
    const result = await project.runPr();
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.ok(project.output.some((line) => /factory\/1-alpha: CI is green/.test(line)), project.output.join('\n'));
    assert.ok(!project.output.some((line) => /no CI checks reported/.test(line)));
  });

  it('no checks reported: looks a few more times, then says there is no CI to watch and finishes', async () => {
    const project = prProject({ ci: { checks: { 1: ['none', 'none', 'none', 'none'], 2: ['none', 'none'] } } });
    const result = await project.runPr();
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.ok(project.output.some((line) => /no CI checks reported/.test(line)));
    // The wait for checks that have not started is paid once: the first pull request is looked at four times, the next once (the
    // repository has no CI, so waiting again for each of 12 pull requests would be 36 minutes of nothing).
    assert.equal(project.gh().calls.filter((call) => call[1] === 'checks').length, 5, 'four looks for the first pull request, one for the next');
    assert.equal(project.output.filter((line) => /no CI checks reported/.test(line)).length, 2, 'both pull requests are reported as having no CI');
  });

  it('stops with a report when CI is still red at the cap of fix attempts', async () => {
    const project = prProject({ ci: { checks: { 1: ['fail', 'fail'] } }, scenario: { '1:fixer': { writes: { 'ci.txt': String(Math.random()) } } } });
    const result = await project.runPr({}, { FACTORY_CI_FIX_ATTEMPTS: '1' });
    assert.equal(result.status, 'stopped');
    assert.match(reportText(project), /CI is still red on .*pull\/1 after 1 fix attempt/);
    assert.match(reportText(project), /## CI fix attempts used\n- factory\/1-alpha: 1/, 'the report counts the driver\'s own attempts');
  });

  it('with factory.ciFixAttempts 0 it only reports a red CI', async () => {
    const project = prProject({ ci: { checks: { 1: ['fail'] } } });
    const result = await project.runPr({}, { FACTORY_CI_FIX_ATTEMPTS: '0' });
    assert.equal(result.status, 'stopped');
    assert.match(reportText(project), /only reports it/);
    assert.ok(!project.calls().some((call) => call.role === 'fixer'));
  });

  it('stops when the CI log says it waits for an approval from outside the run', async () => {
    const project = prProject({ ci: { checks: { 1: ['fail'] }, log: 'deploy: Waiting for approval from a required reviewer' } });
    const result = await project.runPr();
    assert.equal(result.status, 'stopped');
    assert.match(reportText(project), /waits for an approval from outside the run/);
    assert.ok(!project.calls().some((call) => call.role === 'fixer'));
  });

  it('with pushConfirm ask a CI fix needs its own yes before it is pushed', async () => {
    const project = prProject({ ci: { checks: { 1: ['fail', 'pass'] } }, scenario: { '1:fixer:1': { writes: { 'ci.txt': 'fixed' } } } });
    const first = await project.runPr({ pushApproved: true }, { FACTORY_PUSH_CONFIRM: 'ask' });
    assert.equal(first.status, 'stopped');
    assert.match(reportText(project), /factory\/1-alpha: new commits on pull request #1 \(last: ".*fix CI/);
    assert.notEqual(remoteHas(project, 'factory/1-alpha'), git(project.root, 'rev-parse', 'factory/1-alpha'), 'the fix is not pushed yet');
    const second = await project.runPr({ pushApproved: true }, { FACTORY_PUSH_CONFIRM: 'ask' });
    assert.equal(second.status, 'done', JSON.stringify(second));
    assert.equal(remoteHas(project, 'factory/1-alpha'), git(project.root, 'rev-parse', 'factory/1-alpha'));
  });

  it('pushes every branch and opens chained pull requests bottom up, with the PR text as the body', async () => {
    const project = prProject();
    const result = await project.runPr();
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.deepEqual(result.pushed, ['factory/1-alpha', 'factory/2-beta']);
    const prs = project.gh().prs;
    assert.deepEqual(prs.map((pr) => [pr.head, pr.base]), [['factory/1-alpha', 'main'], ['factory/2-beta', 'factory/1-alpha']]);
    assert.match(prs[0].body, /### Verification/);
    assert.equal(execFileSync('git', ['--git-dir', project.remote, 'rev-parse', 'factory/2-beta'], { encoding: 'utf8' }).trim(), git(project.root, 'rev-parse', 'factory/2-beta'), 'the branch reached the remote');
    assert.match(readFileSync(join(project.root, '.claude', 'factory', 'summary.md'), 'utf8'), /Pull request: https:\/\/github\.com\/owner\/repo\/pull\/2/);
  });

  it('with pushConfirm ask it stops before any push and lists the branches; --push-approved then pushes', async () => {
    const project = prProject();
    const first = await project.runPr({}, { FACTORY_PUSH_CONFIRM: 'ask' });
    assert.equal(first.status, 'stopped');
    const report = readFileSync(join(project.root, '.claude', 'factory', 'report.md'), 'utf8');
    assert.match(report, /Waiting for your yes to push/);
    assert.match(report, /factory\/1-alpha -> main/);
    assert.equal(project.gh().prs.length, 0, 'nothing opened');
    assert.notEqual(spawnSync('git', ['--git-dir', project.remote, 'rev-parse', '--verify', 'factory/1-alpha']).status, 0, 'nothing pushed');
    const second = await project.runPr({ pushApproved: true }, { FACTORY_PUSH_CONFIRM: 'ask' });
    assert.equal(second.status, 'done', JSON.stringify(second));
    assert.equal(project.gh().prs.length, 2);
    assert.equal(project.calls().filter((call) => call.role === 'builder').length, 2, 'nothing was built again');
  });

  it('a second run updates the existing pull requests instead of opening new ones', async () => {
    const project = prProject();
    assert.equal((await project.runPr()).status, 'done');
    const state = JSON.parse(readFileSync(join(project.root, '.claude', 'factory', 'driver-state.json'), 'utf8'));
    delete state.prs;
    writeFileSync(join(project.root, '.claude', 'factory', 'driver-state.json'), JSON.stringify(state));
    assert.equal((await project.runPr()).status, 'done');
    assert.equal(project.gh().prs.length, 2, 'no duplicates');
    assert.ok(project.gh().calls.some((call) => call[0] === 'pr' && call[1] === 'edit'));
  });

  it('adds a Stack section to each pull request and links the branches into a GitHub stack', async () => {
    const project = prProject();
    assert.equal((await project.runPr()).status, 'done');
    const { prs, calls } = project.gh();
    assert.equal(prs.length, 2);
    assert.match(prs[0].body, /## Stack\n\nThis pull request is layer 1 of 2 of one stack/);
    assert.match(prs[1].body, /layer 2 of 2 of one stack/);
    assert.match(prs[1].body, /merge them from the bottom up: #1, then #2/);
    assert.match(prs[1].body, /\| 2 \| #2 .* \(this pull request\) \|/);
    assert.match(prs[0].body, /stacked-pull-requests/);
    assert.deepEqual(calls.find((call) => call[0] === 'stack' && call[1] === 'link'), ['stack', 'link', '--base', 'main', 'factory/1-alpha', 'factory/2-beta']);
  });

  it('a run that updates the pull requests again keeps one Stack section per body and links the stack once', async () => {
    const project = prProject();
    assert.equal((await project.runPr()).status, 'done');
    const file = join(project.root, '.claude', 'factory', 'driver-state.json');
    const state = JSON.parse(readFileSync(file, 'utf8'));
    delete state.prs;
    writeFileSync(file, JSON.stringify(state));
    assert.equal((await project.runPr()).status, 'done');
    const { prs, calls } = project.gh();
    for (const pr of prs) assert.equal(pr.body.split('<!-- factory-stack:start -->').length - 1, 1);
    assert.equal(calls.filter((call) => call[0] === 'stack').length, 1, 'linked once');
  });

  it('a run whose pull requests GitHub does not show as a stack is not done', async () => {
    const project = prProject({ ci: { stackUnseen: true } });
    const result = await project.runPr();
    assert.notEqual(result.status, 'done', JSON.stringify(result));
    assert.match(project.output.join('\n'), /GitHub does not show them in one stack after gh stack link \(#1, #2\)/);
  });

  it('a stacked run does not start without the gh stack extension', async () => {
    const project = prProject({ ci: { noStackExtension: true } });
    const result = await project.runPr();
    assert.equal(result.status, 'not-ready', JSON.stringify(result));
    assert.equal(project.gh().prs.length, 0);
  });

  it('a failed gh stack link leaves the pull requests chained, ends the run as not done and says how to link them', async () => {
    const project = prProject({ ci: { stackFail: true } });
    const result = await project.runPr();
    assert.notEqual(result.status, 'done', JSON.stringify(result));
    assert.equal(project.gh().prs.length, 2);
    assert.match(project.gh().prs[1].body, /## Stack/);
    assert.match(project.output.join('\n'), /not linked as a GitHub stack: gh stack link failed \(unknown command "stack" for "gh"\)/);
    assert.match(project.output.join('\n'), /gh stack link --base main factory\/1-alpha factory\/2-beta/);
  });

  it('stackSection lists every layer, marks this one and names the merge order; withStackSection adds or replaces it', () => {
    const layers = [{ number: 4, title: 'Tokens' }, { number: 5, title: 'Shell' }, { number: 6, title: 'Footer' }];
    const section = stackSection(layers, 1);
    assert.match(section, /layer 2 of 3 of one stack/);
    assert.match(section, /bottom up: #4, then #5, then #6/);
    assert.match(section, /\| 2 \| #5 Shell \(this pull request\) \|/);
    assert.doesNotMatch(section, /\(this pull request\).*\n.*\(this pull request\)/);
    const added = withStackSection('Body\r\n', section);
    assert.equal(added, `Body\n\n${section}\n`);
    const replaced = withStackSection(added, stackSection([{ number: 9, title: 'X' }, { number: 10, title: 'Y' }], 0));
    assert.equal(replaced.split('<!-- factory-stack:start -->').length - 1, 1);
    assert.match(replaced, /bottom up: #9, then #10/);
    assert.doesNotMatch(replaced, /#4/);
    assert.match(replaced, /^Body\n/);
  });

  // Round 5: the first pull request was based on the branch the run started on, so a stack merged from the bottom up folded into that
  // branch and nothing reached main. The first pull request targets the default branch; the others stack on each other.
  it('the first pull request targets the default branch whatever branch the run started on, and the start branch is not pushed', async () => {
    const project = prProject();
    git(project.root, 'switch', '-q', '-c', 'feature/start');
    const result = await project.runPr();
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.deepEqual(project.gh().prs.map((pr) => [pr.head, pr.base]), [['factory/1-alpha', 'main'], ['factory/2-beta', 'factory/1-alpha']]);
    assert.notEqual(spawnSync('git', ['--git-dir', project.remote, 'rev-parse', '--verify', 'feature/start']).status, 0, 'the run no longer pushes the branch it started on: it is not a base');
    assert.deepEqual(project.gh().calls.find((call) => call[0] === 'stack' && call[1] === 'link')?.slice(0, 4), ['stack', 'link', '--base', 'main'], 'the stack is linked from the default branch');
  });

  it('says how many commits of the start branch the default branch lacks, because the first pull request carries them', async () => {
    const project = prProject();
    git(project.root, 'switch', '-q', '-c', 'feature/start');
    writeFileSync(join(project.root, 'kit-settings.txt'), 'x');
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '-m', 'the run settings');
    const result = await project.runPr({}, { FACTORY_START_HERE: '1' });
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.match(project.output.join('\n'), /The first pull request targets main and also carries the 1 commit of feature\/start that main does not have/);
    assert.equal(project.gh().prs[0].base, 'main');
  });

  it('a project that git-ignores PLAN.md: the row is marked in the local file, and PLAN.md is never committed', async () => {
    const project = makeProject({ names: ['Alpha'] });
    writeFileSync(join(project.root, '.gitignore'), '.claude/factory/\nPLAN.md\n');
    git(project.root, 'rm', '-q', '--cached', 'PLAN.md');
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '-m', 'keep the plan local');
    const result = await project.run();
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.doesNotMatch(git(project.root, 'show', '--name-only', '--format=', 'HEAD'), /PLAN\.md/);
    assert.match(git(project.root, 'show', '--name-only', '--format=', 'HEAD'), /1\.txt/);
    assert.match(readFileSync(join(project.root, 'PLAN.md'), 'utf8'), /\| 1 \| Alpha \|.*built by the driver/);
  });

  it('a file the builder deleted with git rm (a staged deletion) is committed as deleted, without a git add failure', async () => {
    const project = makeProject({ names: ['Alpha'] });
    writeFileSync(join(project.root, 'OLD.txt'), 'old\n');
    git(project.root, 'add', 'OLD.txt');
    git(project.root, 'commit', '-q', '-m', 'add OLD.txt');
    project.setScenario({ '1:builder': { writes: { '1.txt': 'built 1' }, gitRemoves: ['OLD.txt'] } });
    const result = await project.run();
    assert.equal(result.status, 'done', JSON.stringify(result));
    const shown = git(project.root, 'show', '--name-status', '--format=', 'HEAD');
    assert.match(shown, /^D\s+OLD\.txt$/m);
    assert.match(shown, /^A\s+1\.txt$/m);
  });

  it('parses --push-approved', () => {
    assert.equal(parseArgs(['--push-approved']).pushApproved, true);
    assert.equal(parseArgs([]).pushApproved, false);
  });
});

describe('context size of a worker call', () => {
  it('reads the largest context, compaction events and context drops from an OpenCode event stream', () => {
    const step = (input, read) => JSON.stringify({ type: 'step_finish', part: { tokens: { input, output: 5, reasoning: 0, cache: { read, write: 0 } } } });
    const output = [step(1000, 9000), step(2000, 18000), JSON.stringify({ type: 'session_compacted' }), step(500, 4500), step(800, 6200)].join('\n');
    const stats = contextStats(output);
    assert.equal(stats.maxContext, 20000);
    assert.equal(stats.firstContext, 10000);
    assert.equal(stats.turns, 4);
    assert.equal(stats.compactions, 1);
    assert.equal(stats.drops, 1, 'the turn that fell from 20000 to 5000');
  });

  it('counts each Claude message once and only the main session, and a compact boundary as a compaction', () => {
    const message = (id, input, parent = null) => JSON.stringify({ type: 'assistant', parent_tool_use_id: parent, message: { id, usage: { input_tokens: input, cache_creation_input_tokens: 100, cache_read_input_tokens: 900 } } });
    const output = [message('m1', 10), message('m1', 10), message('m2', 20), message('sub', 5000, 'toolu_1'), JSON.stringify({ type: 'system', subtype: 'compact_boundary' }), message('m3', 30)].join('\n');
    const stats = contextStats(output);
    assert.equal(stats.turns, 3);
    assert.equal(stats.maxContext, 1030);
    assert.equal(stats.compactions, 1);
    assert.deepEqual(contextStats('not json'), { maxContext: null, firstContext: null, turns: 0, compactions: 0, drops: 0, eventTypes: {} });
  });

  it('shows the context table in the usage report of a run and writes the figures into the usage record', async () => {
    const project = makeProject({ names: ['Alpha'], worker: { side: 'local' } });
    const result = await project.run();
    assert.equal(result.status, 'done', JSON.stringify(result));
    const records = readFileSync(join(project.root, '.claude', 'factory', 'usage.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.ok(records.every((record) => record.context && 'maxContext' in record.context && 'compactions' in record.context));
    assert.match(renderContext([{ role: 'builder', context: { maxContext: 52310, turns: 80, compactions: 0, drops: 2 } }]), /\| builder \| 1 \| 80 \| 52,310 \| 0 \| 2 \|/);
  });
});

describe('the design guard in the review loop (scripts/design-guard.mjs)', () => {
  // A bucket with `Design: design/home` and `E2E: yes`: the fake e2e saves one screenshot per viewport and theme, the design
  // folder holds the matching references, and its README says "always dark" (the rule that was wrong in the experiment).
  const SHOT_NAMES = ['home-web-1440-dark', 'home-web-1440-light', 'home-phone-360-dark', 'home-phone-360-light'];
  const REF_NAMES = ['web-1440-dark', 'web-1440-light', 'phone-360-dark', 'phone-360-light'];
  const E2E_SHOTS = `import { mkdirSync, writeFileSync } from 'node:fs';\nmkdirSync('e2e-out', { recursive: true });\nfor (const name of ${JSON.stringify(SHOT_NAMES)}) writeFileSync('e2e-out/' + name + '.png', name);\n`;
  const PAIRS = SHOT_NAMES.map((shot, index) => `- ${shot}.png <-> ${REF_NAMES[index]}.png: same`);
  const COMPLETE = ['Compared:', ...PAIRS, '', 'Blocking: 0'].join('\n');
  const claudeRead = (path) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: path } }] } });
  const opencodeRead = (path) => JSON.stringify({ type: 'tool_use', part: { type: 'tool', tool: 'read', state: { status: 'completed', input: { path } } } });
  const readsOf = (read, names) => names.map((name) => read(name.startsWith('home-') ? `e2e-out/${name}.png` : `design/home/${name}.png`));
  const ENV_DESIGN = { ...ENV, REVIEW_MODE: 'advisory', TEST_E2E: 'browser' };

  const designProject = ({ scenario = {}, refs = true, e2e = true, saveShots = true, refNames = REF_NAMES } = {}) => {
    const project = makeProject({ names: ['Alpha'], review: {}, scenario });
    const plan = readFileSync(join(project.root, 'PLAN.md'), 'utf8').replace('- Done when: file 1.txt exists (Alpha).', `- Done when: file 1.txt exists (Alpha).\n- Design: design/home${e2e ? '\n- E2E: yes' : ''}`);
    writeFileSync(join(project.root, 'PLAN.md'), plan);
    writeFileSync(join(project.root, 'AGENTS.md'), '# Demo\n\n## Commands\n\n```\nnode check.mjs   # test\nnode e2e.mjs   # e2e\n```\n');
    writeFileSync(join(project.root, 'e2e.mjs'), saveShots ? E2E_SHOTS : "import { mkdirSync } from 'node:fs';\nmkdirSync('e2e-out', { recursive: true });\n");
    if (refs) {
      mkdirSync(join(project.root, 'design', 'home'), { recursive: true });
      for (const name of refNames) writeFileSync(join(project.root, 'design', 'home', `${name}.png`), 'png');
      writeFileSync(join(project.root, 'design', 'home', 'README.md'), 'The two phones always use the dark palette, in the light theme too.\n');
    }
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '--amend', '--no-edit');
    return project;
  };
  const reviewerCalls = (project) => project.calls().filter((call) => call.role === 'reviewer');
  const commits = (project) => git(project.root, 'log', '--oneline').split('\n').length;

  it('tells the reviewer to compare each screenshot with the reference of its own viewport and theme, and shows the README warning', async () => {
    const project = designProject({ scenario: { '1:reviewer:1': { say: COMPLETE } } });
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(reviewerCalls(project).length, 1);
    const { prompt } = reviewerCalls(project)[0];
    assert.match(prompt, /The design this bucket implements is in design\/home/);
    assert.match(prompt, /- web-1440 light: home-web-1440-light\.png <-> web-1440-light\.png/);
    assert.match(prompt, /- phone-360 dark: home-phone-360-dark\.png <-> phone-360-dark\.png/);
    assert.match(prompt, /design\/home\/README\.md:1: .*always use the dark palette.*light references exist/);
    assert.match(prompt, /\[spec-conflict\]/);
    assert.match(prompt, /Compare the WHOLE screenshot with the WHOLE reference/);
    assert.match(prompt, /scrolled or cropped to a component/);
    // A picture at one width hides what scrolls (round 6: a phone table without 15 of its 20 columns passed).
    assert.match(prompt, /column set[\s\S]*scroll width[\s\S]*design\/figma-spec\.json/);
    const builder = project.calls().find((call) => call.role === 'builder').prompt;
    assert.match(builder, /## Structure of the design[\s\S]*column set[\s\S]*scroll width[\s\S]*end-to-end test/);
    assert.ok(project.output.some((line) => /design warning: design\/home\/README\.md:1/.test(line)));
  });

  it('sends a review that left out a variant back to the reviewer, with the reason, and goes on when the second one is complete', async () => {
    const project = designProject({ scenario: { '1:reviewer:1': { say: 'Looks fine.\n\nBlocking: 0' }, '1:reviewer:2': { say: COMPLETE } } });
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(reviewerCalls(project).length, 2);
    assert.match(reviewerCalls(project)[1].prompt, /Your previous report was sent back by the script because:[\s\S]*did not compare web-1440 light/);
    assert.ok(project.output.some((line) => /asking the reviewer again \(1 of 2\)/.test(line)));
    assert.equal(commits(project), 2, 'the bucket was committed after the good review');
  });

  it('stops after two more tries when the review never covers the design, and commits nothing', async () => {
    const project = designProject({ scenario: { default: { say: 'Looks fine.\n\nBlocking: 0' } } });
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'stopped', JSON.stringify(result));
    assert.match(JSON.stringify(result), /did not compare the whole design after 2 more tries/);
    assert.equal(reviewerCalls(project).length, 3, 'the first review and two more tries');
    assert.equal(commits(project), 1, 'nothing was committed');
  });

  // Round 5: the cap of one reviewer call let it open only 2 of N pairs. The pairs are split over several calls instead (R6).
  const splitProject = (scenario, perCall = 2) => {
    const project = designProject({ scenario });
    const file = join(project.root, '.claude', 'orchestrator.json');
    const config = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...config, limits: { ...config.limits, reviewPairsPerCall: perCall } }));
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '--amend', '--no-edit');
    return project;
  };
  // PAIRS follows SHOT_NAMES; the script orders the pairs by variant, so the phone pairs are part 1 and the web pairs part 2.
  const PHONE = ['Compared:', PAIRS[2], PAIRS[3], '', 'Blocking: 0'].join('\n');
  const WEB = ['Compared:', PAIRS[0], PAIRS[1], '', 'Blocking: 0'].join('\n');
  const pairLines = (prompt) => prompt.split(/\r?\n/).filter((line) => /^- (?:web|phone)-\d+ (?:light|dark): /.test(line));

  it('splits the pairs over several reviewer calls, and commits when every part has compared its own', async () => {
    const project = splitProject({ '1:reviewer:1': { say: PHONE }, '1:reviewer:2': { say: WEB } });
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'done', JSON.stringify(result));
    const [first, second] = reviewerCalls(project).map((call) => call.prompt);
    assert.equal(reviewerCalls(project).length, 2);
    assert.deepEqual(pairLines(first).map((line) => line.split(':')[0]), ['- phone-360 dark', '- phone-360 light']);
    assert.deepEqual(pairLines(second).map((line) => line.split(':')[0]), ['- web-1440 dark', '- web-1440 light']);
    assert.match(first, /part 1 of 2/);
    assert.match(second, /part 2 of 2[\s\S]*do not review the code again/);
    assert.equal(commits(project), 2);
  });

  it('keeps the parts that finished when a later part fails, and starts the next run at the part that failed', async () => {
    // Part 1 compares; part 2 fails (call 2) and the run stops. The next run must not review part 1 again.
    const project = splitProject({ '1:reviewer:1': { say: PHONE }, '1:reviewer:2': { exit: 1 }, default: { say: WEB } });
    const first = await project.run({ env: ENV_DESIGN });
    assert.equal(first.status, 'stopped', JSON.stringify(first));
    const second = await project.run({ env: ENV_DESIGN });
    assert.equal(second.status, 'done', JSON.stringify(second));
    const prompts = reviewerCalls(project).map((call) => call.prompt);
    assert.equal(prompts.filter((prompt) => /part 1 of 2/.test(prompt)).length, 1, 'part 1 was reviewed once, not again after the restart');
    assert.ok(project.output.some((line) => /review parts 1-1 of 2 were finished before the stop/.test(line)));
  });

  it('after a fix, asks again only for the part that reviews the code; a clean picture part with the same pictures is kept', async () => {
    const found = ['Blocking findings', '1. The phone header is missing.', '', 'Compared:', PAIRS[2], PAIRS[3], '', 'Blocking: 1'].join('\n');
    const project = splitProject({ '1:reviewer:1': { say: found }, '1:reviewer:2': { say: WEB }, '1:fixer:1': { writes: { '1.txt': 'fixed' } }, '1:reviewer:3': { say: PHONE } });
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(reviewerCalls(project).length, 3, 'part 1, part 2, then only part 1 again');
    assert.ok(project.output.some((line) => /review part 2 of 2: the pictures are the same/.test(line)));
  });

  it('asks a reviewer or fixer again when its model server answered with an error', async () => {
    const found = ['Blocking findings', '1. The phone header is missing.', '', 'Compared:', PAIRS[2], PAIRS[3], '', 'Blocking: 1'].join('\n');
    // On a failing exit the fake worker prints only its `early` lines.
    const server = { exit: 1, early: ['{"type":"error","error":{"type":"provider.internal","message":"failed to process mtmd chunk"}}'] };
    const project = splitProject({ '1:reviewer:1': server, '1:reviewer:2': { say: found }, '1:reviewer:3': { say: WEB }, '1:fixer:1': server, '1:fixer:2': { writes: { '1.txt': 'fixed' } }, default: { say: PHONE } });
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.ok(project.output.some((line) => /the reviewer failed with an error of the model server/.test(line)));
    assert.ok(project.output.some((line) => /the fixer failed with an error of the model server/.test(line)));
  });

  it('counts the findings of every part, and gives the fixer all of the reports', async () => {
    const found = ['Blocking findings', '1. The web header is missing.', '', 'Compared:', PAIRS[0], PAIRS[1], '', 'Blocking: 1'].join('\n');
    const project = splitProject({ '1:reviewer:1': { say: PHONE }, '1:reviewer:2': { say: found }, '1:fixer:1': { writes: { '1.txt': 'fixed' } }, '1:reviewer:3': { say: PHONE }, '1:reviewer:4': { say: WEB } });
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'done', JSON.stringify(result));
    const fixers = project.calls().filter((call) => call.role === 'fixer');
    assert.equal(fixers.length, 1);
    assert.match(fixers[0].prompt, /The web header is missing/);
    assert.match(fixers[0].prompt, /phone-360-dark\.png/);
    assert.equal(reviewerCalls(project).length, 4);
  });

  it('asks again only for the part that left a pair out', async () => {
    const project = splitProject({ '1:reviewer:1': { say: PHONE }, '1:reviewer:2': { say: 'Looks fine.\n\nBlocking: 0' }, '1:reviewer:3': { say: WEB } });
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(reviewerCalls(project).length, 3);
    const third = reviewerCalls(project)[2].prompt;
    assert.match(third, /part 2 of 2/);
    assert.match(third, /Your previous report was sent back by the script because:[\s\S]*did not compare web-1440 dark/);
    assert.doesNotMatch(third, /did not compare phone-360/);
  });

  it('commits nothing while one part never compares its pairs', async () => {
    const project = splitProject({ '1:reviewer:1': { say: PHONE }, default: { say: 'Looks fine.\n\nBlocking: 0' } });
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'stopped', JSON.stringify(result));
    assert.match(JSON.stringify(result), /did not compare the whole design after 2 more tries/);
    assert.equal(reviewerCalls(project).length, 4, 'two parts, then two more tries of the second');
    assert.equal(commits(project), 1, 'nothing was committed');
  });

  it('stops when a part has no Blocking line, so that another part cannot answer for it', async () => {
    // The first part of every try (calls 1, 3, 5: the run repeats a review without the line) has none; the second has one.
    const bare = { say: ['Compared:', PAIRS[2], PAIRS[3]].join('\n') };
    const project = splitProject({ '1:reviewer:1': bare, '1:reviewer:3': bare, '1:reviewer:5': bare, default: { say: WEB } });
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'stopped', JSON.stringify(result));
    assert.match(JSON.stringify(result), /has no \\"Blocking: <number>\\" line|has no "Blocking: <number>" line/);
    assert.equal(commits(project), 1);
  });

  it('sends a screenshot copied under the name of another viewport back to be fixed, before any review', async () => {
    const project = designProject();
    writeFileSync(join(project.root, 'e2e.mjs'), E2E_SHOTS.replace("'.png', name)", "'.png', 'one picture')"));
    git(project.root, 'commit', '-q', '-a', '--amend', '--no-edit');
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'stopped', JSON.stringify(result));
    assert.match(result.reason, /copied under the name of another viewport/);
    assert.equal(reviewerCalls(project).length, 0);
    assert.match(project.calls().find((call) => call.role === 'fixer').prompt, /are the same picture under different viewport names/);
  });

  // The build saves a phone light shot the design has no reference for (round 5, arm 2, bucket 5: light Polish shots, a dark-only Polish frame).
  const WITHOUT_PHONE_LIGHT_REF = REF_NAMES.filter((name) => name !== 'phone-360-light');
  const THREE_SHOTS = SHOT_NAMES.filter((name) => name !== 'home-phone-360-light');
  const E2E_THREE_SHOTS = `import { mkdirSync, writeFileSync } from 'node:fs';\nmkdirSync('e2e-out', { recursive: true });\nfor (const name of ${JSON.stringify(THREE_SHOTS)}) writeFileSync('e2e-out/' + name + '.png', name);\n`;
  const COMPLETE_THREE = ['Compared:', ...PAIRS.filter((line) => !line.includes('home-phone-360-light')), '', 'Blocking: 0'].join('\n');
  const fixerCalls = (project) => project.calls().filter((call) => call.role === 'fixer');

  it('sends a screenshot with no reference to the fixer, which takes it out of the e2e test, instead of asking the reviewer', async () => {
    const project = designProject({
      refNames: WITHOUT_PHONE_LIGHT_REF,
      scenario: {
        '1:reviewer:1': { say: COMPLETE },
        '1:fixer:1': { writes: { 'e2e.mjs': E2E_THREE_SHOTS }, removes: ['e2e-out/home-phone-360-light.png'] },
        '1:reviewer:2': { say: COMPLETE_THREE },
      },
    });
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(fixerCalls(project).length, 1);
    assert.match(fixerCalls(project)[0].prompt, /has no reference image for: phone-360 light \(home-phone-360-light\.png\)/);
    assert.match(fixerCalls(project)[0].prompt, /Decision policy/);
    assert.equal(reviewerCalls(project).length, 2, 'one review before the fix and one after it, no "asking the reviewer again"');
    assert.ok(project.output.some((line) => /the fixer takes them out of the e2e test/.test(line)));
    assert.ok(!project.output.some((line) => /asking the reviewer again/.test(line)));
    assert.equal(commits(project), 2, 'the bucket was committed');
  });

  it('goes to the fixer only once: when the screenshot is still there, the old stop stays', async () => {
    const project = designProject({
      refNames: WITHOUT_PHONE_LIGHT_REF,
      scenario: { default: { say: COMPLETE }, '1:fixer:1': { writes: { 'note.txt': 'the fixer left the screenshot' } } },
    });
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'stopped', JSON.stringify(result));
    assert.match(JSON.stringify(result), /did not compare the whole design after 2 more tries/);
    assert.equal(fixerCalls(project).length, 1, 'the fixer is asked once, not again');
    assert.equal(commits(project), 1, 'nothing was committed');
  });

  it('treats the light shot compared with a dark reference as no comparison (the bucket 7 instruction of the experiment)', async () => {
    const wrong = ['Compared:', '- home-web-1440-dark.png <-> web-1440-dark.png: same', '- home-web-1440-light.png <-> hero-mockup.png: same', '- home-phone-360-dark.png <-> phone-360-dark.png: same', '- home-phone-360-light.png <-> phone-360-light.png: same', '', 'Blocking: 0'].join('\n');
    const project = designProject({ scenario: { '1:reviewer:1': { say: wrong }, '1:reviewer:2': { say: COMPLETE } } });
    assert.equal((await project.run({ env: ENV_DESIGN })).status, 'done');
    assert.match(reviewerCalls(project)[1].prompt, /did not compare web-1440 light/);
  });

  it('catches the claim "there is no light reference" when light references exist', async () => {
    const claim = ['Compared:', ...PAIRS, '', 'The light phone is a flat grey; there is no light reference image, so I cannot tell.', '', 'Blocking: 0'].join('\n');
    const project = designProject({ scenario: { '1:reviewer:1': { say: claim }, '1:reviewer:2': { say: COMPLETE } } });
    assert.equal((await project.run({ env: ENV_DESIGN })).status, 'done');
    assert.match(reviewerCalls(project)[1].prompt, /says there is no light reference/);
  });

  it('stops for the user on a [spec-conflict] finding, and sends nothing to a fixer', async () => {
    const conflict = ['Compared:', ...PAIRS, '', 'Blocking findings', '1. [spec-conflict] `design/home/README.md:1` says the phones are always dark, but `web-1440-light.png` shows them light.', '', 'Blocking: 1'].join('\n');
    const project = designProject({ scenario: { '1:reviewer:1': { say: conflict } } });
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'stopped', JSON.stringify(result));
    assert.match(JSON.stringify(result), /conflict between the written spec and the design, which only you can decide/);
    assert.equal(project.calls().filter((call) => call.role === 'fixer').length, 0);
    assert.equal(reviewerCalls(project).length, 1);
    assert.equal(commits(project), 1);
  });

  // `- Design images: <node> = <name>, ...`: the driver exports the reference images from Figma itself (REST, no model) before the
    // bucket is built, so a plan that starts from a Figma link needs no hand-made design pack.
    const IMAGE_LINE = '- Design images: 1:1 = web-1440-dark, 2:2 = web-1440-light, 3:3 = phone-360-dark, 4:4 = phone-360-light';
    const withImageLine = (project, line = IMAGE_LINE) => {
      const plan = join(project.root, 'PLAN.md');
      writeFileSync(plan, readFileSync(plan, 'utf8').replace('- Design: design/home', `- Design: design/home\n${line}`));
      // The Sources step has run in these tests: the state already holds the Figma file.
      mkdirSync(join(project.root, '.claude', 'factory'), { recursive: true });
      writeFileSync(join(project.root, '.claude', 'factory', 'driver-state.json'), JSON.stringify({ buckets: {}, sources: { spec: 'design/figma-spec.json', fileKey: 'FILEKEY123456789012345', readAt: 'T' } }));
      git(project.root, 'add', '-A');
      git(project.root, 'commit', '-q', '--amend', '--no-edit');
    };
    const imageServer = async () => {
      const asked = [];
      const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('ref')]);
      const server = createServer((request, response) => {
        const url = new URL(request.url, 'http://127.0.0.1');
        if (url.pathname.startsWith('/img/')) return response.writeHead(200).end(png);
        asked.push({ path: url.pathname, ids: url.searchParams.get('ids'), token: request.headers['x-figma-token'] });
        const images = Object.fromEntries(url.searchParams.get('ids').split(',').map((id) => [id, `http://127.0.0.1:${server.address().port}/img/${id.replace(':', '-')}`]));
        return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ err: null, images }));
      });
      await new Promise((done) => server.listen(0, '127.0.0.1', done));
      return { asked, base: `http://127.0.0.1:${server.address().port}/v1`, close: () => server.close() };
    };

    it('exports the reference images the bucket asks for, before the build, and says so', async () => {
      const stand = await imageServer();
      try {
        const project = designProject({ refs: false });
        withImageLine(project);
        const result = await project.run({ env: { ...ENV_DESIGN, FIGMA_TOKEN: 'test-token', FIGMA_API_BASE: stand.base } });
        for (const name of REF_NAMES) assert.ok(existsSync(join(project.root, 'design', 'home', `${name}.png`)), `${name}.png was exported`);
        assert.equal(stand.asked.length, 1, 'one call for all four nodes');
        assert.deepEqual(stand.asked[0], { path: '/v1/images/FILEKEY123456789012345', ids: '1:1,2:2,3:3,4:4', token: 'test-token' });
        assert.match(project.output.join('\n'), /Bucket 1: exported 4 reference image\(s\) from Figma into design\/home: web-1440-dark\.png, web-1440-light\.png, phone-360-dark\.png, phone-360-light\.png\./);
        assert.doesNotMatch(JSON.stringify(result), /no reference images/, 'the folder is not empty when the stop looks');
      } finally {
        stand.close();
      }
    });
    // Valuation app, December 2026: about 250 exported images were committed bucket by bucket and ended up on main.
    for (const commitDesignSources of [false, true]) {
      it(commitDesignSources ? 'commits the exported images with "commitDesignSources": true' : 'keeps the images it exported out of git, and not the ones the owner put beside them', async () => {
        const stand = await imageServer();
        try {
          const project = designProject({ refs: false });
          if (commitDesignSources) {
            const file = join(project.root, '.claude', 'orchestrator.json');
            writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), commitDesignSources }));
          }
          withImageLine(project);
          await project.run({ env: { ...ENV_DESIGN, FIGMA_TOKEN: 'test-token', FIGMA_API_BASE: stand.base } });
          assert.ok(project.allCalls().some((call) => call.role === 'reviewer'), `the run staged the bucket and reached the review: ${project.output.join('\n')}`);
          writeFileSync(join(project.root, 'design', 'home', 'owner-sketch.png'), 'mine');
          const seen = [git(project.root, 'log', '--all', '--name-only', '--format=', '--', 'design/home'), git(project.root, 'diff', '--cached', '--name-only', '--', 'design/home')].join('\n');
          const untracked = git(project.root, 'status', '--porcelain', '--untracked-files=all', '--', 'design/home');
          for (const name of REF_NAMES) assert.equal(seen.includes(`design/home/${name}.png`), commitDesignSources, `${name}.png staged or committed: ${seen}`);
          assert.match(untracked, /\?\? design\/home\/owner-sketch\.png/);
        } finally {
          stand.close();
        }
      });
    }
    it('does not ask the builder to list the images the script itself exported', async () => {
      const stand = await imageServer();
      try {
        const hidden = REF_NAMES.map((name) => `design/home/${name}.png`);
        const project = designProject({ refs: false, scenario: { '1:builder': { hideFromHandoff: hidden } } });
        withImageLine(project);
        await project.run({ env: { ...ENV_DESIGN, FIGMA_TOKEN: 'test-token', FIGMA_API_BASE: stand.base } });
        const prompts = project.allCalls().map((call) => call.prompt);
        assert.ok(project.allCalls().some((call) => call.role === 'reviewer'), `the run reached the review: ${project.output.join('\n')}`);
        assert.ok(!prompts.some((text) => /does not list these changed files/.test(text)), 'no fix call for the exported images');
      } finally {
        stand.close();
      }
    });

    it('stops before any worker, with the fix, when the images are asked for and there is no token', async () => {
      const project = designProject({ refs: false });
      withImageLine(project);
      const result = await project.run({ env: { ...ENV_DESIGN, FIGMA_TOKEN: '' } });
      assert.equal(result.status, 'stopped');
      assert.match(result.reason, /Bucket 1: Design images: the bucket needs 4 reference image\(s\) from Figma, but the FIGMA_TOKEN environment variable is not set/);
      assert.equal(project.calls().length, 0);
      assert.equal(existsSync(join(project.root, 'design', 'home', 'web-1440-dark.png')), false);
    });
    it('builds without the comparison, and says so, when the Design images line is bad and there are no images', async () => {
      const project = designProject({ refs: false });
      withImageLine(project, '- Design images: 1:1 = landscape-740-dark');
      const result = await project.run({ env: { ...ENV_DESIGN, FIGMA_TOKEN: 'test-token' } });
      assert.doesNotMatch(String(result.reason ?? ''), /Design images|reference images/);
      assert.match(project.output.join('\n'), /note: Bucket 1: .*"landscape-740-dark" does not end in <device>-<width>-<theme>/);
      assert.ok(project.calls().length > 0, 'the builder was started');
    });
    it('does not ask Figma again when the images are in the folder, and keeps them', async () => {
      const stand = await imageServer();
      try {
        const project = designProject({ refs: true });
        withImageLine(project);
        await project.run({ env: { ...ENV_DESIGN, FIGMA_TOKEN: 'test-token', FIGMA_API_BASE: stand.base } });
        assert.equal(stand.asked.length, 0);
        assert.equal(readFileSync(join(project.root, 'design', 'home', 'web-1440-dark.png'), 'utf8'), 'png');
      } finally {
        stand.close();
      }
    });

    it('stops before any review when the Design folder has no reference images, or the bucket made no screenshots', async () => {
    const noRefs = designProject({ refs: false });
    const first = await noRefs.run({ env: ENV_DESIGN });
    assert.equal(first.status, 'stopped');
    assert.match(JSON.stringify(first), /that folder has no reference images/);
    assert.equal(reviewerCalls(noRefs).length, 0);
    const noShots = designProject({ saveShots: false });
    const second = await noShots.run({ env: ENV_DESIGN });
    assert.equal(second.status, 'stopped', JSON.stringify(second));
    assert.match(JSON.stringify(second), /produced no screenshots to compare/);
    assert.equal(reviewerCalls(noShots).length, 0);
  });

  it('starts a plan whose Design bucket has no E2E line, and one that names design images without a Design line', async () => {
    const noE2e = designProject({ e2e: false });
    const first = await noE2e.run({ env: ENV_DESIGN });
    assert.notEqual(first.status, 'not-ready', JSON.stringify(first));
    assert.ok(noE2e.calls().length > 0, 'the builder was started');
    const unnamed = makeProject({ names: ['Alpha'], review: {} });
    const plan = readFileSync(join(unnamed.root, 'PLAN.md'), 'utf8').replace('- Done when: file 1.txt exists (Alpha).', '- Done when: file 1.txt exists (Alpha).\n- Verify by: the page matches `design/home/web-1440-light.png`.');
    writeFileSync(join(unnamed.root, 'PLAN.md'), plan);
    git(unnamed.root, 'add', '-A');
    git(unnamed.root, 'commit', '-q', '--amend', '--no-edit');
    const second = await unnamed.run({ env: ENV_DESIGN });
    assert.notEqual(second.status, 'not-ready', JSON.stringify(second));
    assert.match(unnamed.output.join('\n'), /note: Bucket 1: it names design images but no "Design: <folder>" line/);
  });

  it('rejects a review whose text lists every pair but whose Claude Code log shows a reference was never opened', async () => {
    const opened = readsOf(claudeRead, ['home-web-1440-dark', 'web-1440-dark', 'home-web-1440-light', 'home-phone-360-dark', 'phone-360-dark', 'home-phone-360-light', 'phone-360-light']);
    const project = designProject({ scenario: { '1:reviewer:1': { say: [...opened, COMPLETE].join('\n') }, '1:reviewer:2': { say: [...opened, claudeRead('design/home/web-1440-light.png'), COMPLETE].join('\n') } } });
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(reviewerCalls(project).length, 2);
    assert.match(reviewerCalls(project)[1].prompt, /never opened the light reference \(web-1440-light\.png\)/);
  });

  it('does the same for an OpenCode log (a local model), and passes when everything was opened', async () => {
    const all = readsOf(opencodeRead, [...SHOT_NAMES, ...REF_NAMES]);
    const project = designProject({ scenario: { '1:reviewer:1': { say: [...all.filter((line) => !line.includes('phone-360-light.png') || line.includes('home-phone')), COMPLETE].join('\n') }, '1:reviewer:2': { say: [...all, COMPLETE].join('\n') } } });
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(reviewerCalls(project).length, 2);
    assert.match(reviewerCalls(project)[1].prompt, /never opened the light reference \(phone-360-light\.png\)/);
  });

  it('does not touch a bucket that has no Design line', async () => {
    const project = makeProject({ names: ['Alpha'], review: {} });
    const result = await project.run({ env: ENV_DESIGN });
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.doesNotMatch(reviewerCalls(project)[0].prompt, /The design this bucket implements/);
  });
});

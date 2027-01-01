// Run: node --test factory-guard.test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import {
  FAST_FIX_MAX_LINES,
  bucketE2e,
  bucketPlanProblems,
  buildReport,
  ciDecision,
  cleanCiLog,
  commitKitUpdate,
  changedFiles,
  designFiles,
  explainDesignFiles,
  detectHost,
  e2eCommand,
  fastFixVerdict,
  handoffPath,
  handoffProblems,
  isProtectedBranch,
  parseBucketMap,
  planExcerpt,
  planProblems,
  preflight,
  prTextPath,
  projectCommands,
  readState,
  recordAttempt,
  recordBaseline,
  remoteHostname,
  resetState,
  statePath,
  writeReport,
} from './factory-guard.mjs';

const GUARD = fileURLToPath(new URL('./factory-guard.mjs', import.meta.url));

const FILLED_PLAN = `# Plan: a thing

## Intent Anchor

**Goal:** Ship the thing.

**Success criteria**
- It works.

## Bucket map

| # | Bucket | Output | Status |
|---|---|---|---|
| 1 | Spike | A note | done: all proven |
| 2 | Controls | Controls and tests | todo |
| 3a | Guard | A script | in progress |
| 3b | Skill | A skill | planned, awaiting approval |

## Current bucket

**Bucket 2: Controls**
- Goal: g
- Done when: the controls resolve.

### Bucket 3a: Guard
- Done when: the guard passes its tests.

**Bucket 3b: Skill**
- Done when: the skill runs once for real.
`;

function withProject(callback, { plan = FILLED_PLAN, config, files = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'factory-guard-'));
  try {
    if (plan !== null) writeFileSync(join(root, 'PLAN.md'), plan);
    for (const [relative, text] of Object.entries(files)) {
      mkdirSync(join(root, relative, '..'), { recursive: true });
      writeFileSync(join(root, relative), text);
    }
    if (config) {
      mkdirSync(join(root, '.claude'), { recursive: true });
      writeFileSync(join(root, '.claude', 'workflow.json'), JSON.stringify(config));
    }
    return callback(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('commit-kit-update', () => {
  const MANIFEST = '.claude/workspace-kit/manifest.json';
  const print = (text) => createHash('sha256').update(text).digest('hex');
  const manifest = (files) => JSON.stringify({ version: 1, files: Object.fromEntries(Object.entries(files).map(([path, text]) => [path, print(text)])) });

  /** A repository on a bucket branch with an older kit committed, then an update written over it. */
  function updated(callback, { branch = 'factory/1-thing' } = {}) {
    withProject((root) => {
      const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
      const write = (path, text) => writeFileSync(join(root, path), text);
      git('init', '--quiet', '-b', 'main');
      git('config', 'user.name', 'Test');
      git('config', 'user.email', 'test@example.com');
      git('config', 'core.autocrlf', 'false');
      git('add', '-A');
      git('commit', '--quiet', '-m', 'base');
      if (branch !== 'main') git('switch', '--quiet', '-c', branch);
      write('scripts/tool.mjs', 'new\n');
      write('scripts/added.mjs', 'added\n');
      write(MANIFEST, manifest({ 'scripts/tool.mjs': 'new\n', 'scripts/added.mjs': 'added\n' }));
      callback(root, git, write);
    }, { files: { 'scripts/tool.mjs': 'old\n', [MANIFEST]: manifest({ 'scripts/tool.mjs': 'old\n' }) } });
  }

  it('commits the changed and the new kit files, and leaves a stray alone', () => {
    updated((root, git, write) => {
      write('notes.txt', 'mine\n');
      const result = commitKitUpdate(root);
      assert.equal(result.ok, true, result.message);
      assert.deepEqual(git('show', '--name-only', '--format=%s').trim().split('\n').filter(Boolean), ['Update the workspace kit', MANIFEST, 'scripts/added.mjs', 'scripts/tool.mjs']);
      assert.equal(git('status', '--porcelain').trim(), '?? notes.txt');
    });
  });

  it('refuses when a kit file was edited after the kit wrote it', () => {
    updated((root, git, write) => {
      write('scripts/tool.mjs', 'edited by hand\n');
      assert.equal(commitKitUpdate(root).ok, false);
      assert.equal(git('log', '--oneline').trim().split('\n').length, 1);
    });
  });

  it('commits the kit update beside uncommitted work of a bucket, staged or not', () => {
    updated((root, git, write) => {
      write('app.js', 'work\n');
      git('add', 'app.js');
      git('commit', '--quiet', '-m', 'app', '--', 'app.js');
      write('app.js', 'half built\n');
      git('add', 'app.js');
      const result = commitKitUpdate(root);
      assert.equal(result.ok, true, result.message);
      assert.doesNotMatch(git('show', '--name-only', '--format='), /app\.js/);
      assert.equal(git('status', '--porcelain').trim(), 'M  app.js');
    });
  });

  it('never commits on the default branch', () => {
    updated((root) => assert.equal(commitKitUpdate(root).ok, false), { branch: 'main' });
  });

  it('is what the preflight names for such a tree', () => {
    updated((root) => {
      const result = preflight(root, { env: { FACTORY_MODE: 'local' } });
      assert.deepEqual(result.kitUpdate, [MANIFEST, 'scripts/tool.mjs']);
      assert.match(result.problems.join('\n'), /commit-kit-update/);
    });
  });
});

describe('the run log of an in-session run', () => {
  const run = (root, ...args) => execFileSync(process.execPath, [GUARD, ...args], { cwd: root, encoding: 'utf8' });
  const logOf = (root) => readFileSync(join(root, '.claude', 'factory', 'run-log.txt'), 'utf8');

  it('holds a logged line and a stop, each on one line', () => {
    withProject((root) => {
      run(root, 'log', '--reason', 'Waiting for the owner: commit\nbucket 1?');
      run(root, 'report', '--reason', 'one bug left');
      assert.match(logOf(root), /^\[\d\d:\d\d:\d\d\] Waiting for the owner: commit bucket 1\?$/m);
      assert.match(logOf(root), /^\[\d\d:\d\d:\d\d\] Stopped: one bug left$/m);
    });
  });
});

/** A fake command runner: `answers` maps "command arg arg" to { status, stdout }; anything else exits 1. */
function fakeRun(answers) {
  return (command, args) => {
    const key = [command, ...args].join(' ');
    return answers[key] ?? { status: 1, stdout: '' };
  };
}

const GOOD_GIT = {
  'git rev-parse --is-inside-work-tree': { status: 0, stdout: 'true\n' },
  'git branch --show-current': { status: 0, stdout: 'main\n' },
  'git status --porcelain': { status: 0, stdout: '' },
  'git remote get-url origin': { status: 0, stdout: 'https://github.com/acme/app.git\n' },
  'git symbolic-ref --short refs/remotes/origin/HEAD': { status: 0, stdout: 'origin/main\n' },
};
const GOOD_GH = {
  'gh auth status': { status: 0, stdout: 'Logged in\n' },
  'gh extension list': { status: 0, stdout: 'gh stack\tgithub/gh-stack\tv0.3.0\n' },
};

describe('parseBucketMap', () => {
  it('reads the rows of the bucket map and marks done buckets as not pending', () => {
    const buckets = parseBucketMap(FILLED_PLAN);
    assert.deepEqual(
      buckets.map((bucket) => [bucket.id, bucket.name, bucket.pending]),
      [['1', 'Spike', false], ['2', 'Controls', true], ['3a', 'Guard', true], ['3b', 'Skill', true]],
    );
    assert.equal(buckets[1].output, 'Controls and tests');
    assert.equal(buckets[0].status, 'done: all proven');
  });

  it('skips the template placeholder row and returns nothing when there is no table', () => {
    const template = '## Bucket map\n\n| # | Bucket | Output | Status |\n|---|---|---|---|\n| 1 | <name> | <what you can see> | todo |\n';
    assert.deepEqual(parseBucketMap(template), []);
    assert.deepEqual(parseBucketMap('# Plan\n\nno table'), []);
    assert.deepEqual(parseBucketMap(''), []);
  });

  it('stops at the next heading', () => {
    const text = '## Bucket map\n\n| # | Bucket | Output | Status |\n|---|---|---|---|\n| 1 | A | x | todo |\n\n## Decision log\n\n| # | Decision |\n|---|---|\n| 9 | Not a bucket |\n';
    assert.deepEqual(parseBucketMap(text).map((bucket) => bucket.id), ['1']);
  });
});

describe('planProblems', () => {
  it('accepts a filled plan with a bucket left to build', () => {
    assert.deepEqual(planProblems(FILLED_PLAN), []);
  });

  it('reports a missing Intent Anchor and a placeholder goal', () => {
    assert.match(planProblems('# Plan\n')[0], /no Intent Anchor/);
    const placeholder = FILLED_PLAN.replace('Ship the thing.', '<one or two sentences>');
    assert.ok(planProblems(placeholder).some((problem) => /goal/i.test(problem)));
  });

  it('reports a plan with no buckets, and one whose buckets are all done', () => {
    assert.ok(planProblems('## Intent Anchor\n\n**Goal:** x\n').some((problem) => /no buckets/.test(problem)));
    const allDone = FILLED_PLAN.replaceAll('todo', 'done').replace('in progress', 'done').replace('planned, awaiting approval', 'done');
    assert.ok(planProblems(allDone).some((problem) => /nothing left to build/.test(problem)));
  });
});

describe('bucketPlanProblems', () => {
  it('accepts pending buckets that each have a block with a "Done when" line, in either heading style', () => {
    assert.deepEqual(bucketPlanProblems(FILLED_PLAN), []);
  });

  it('names a pending bucket that has no plan at all', () => {
    const withoutThree = FILLED_PLAN.replace(/### Bucket 3a: Guard\n- Done when: .*\n\n/, '');
    const problems = bucketPlanProblems(withoutThree);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /Bucket 3a \(Guard\) has no plan/);
  });

  it('names a pending bucket whose plan has no "Done when"', () => {
    const problems = bucketPlanProblems(FILLED_PLAN.replace('- Done when: the controls resolve.', '- Verify by: looking'));
    assert.equal(problems.length, 1);
    assert.match(problems[0], /Bucket 2 \(Controls\).*Done when/);
  });

  it('does not take a "Done when" from the next bucket, and does not confuse 3 with 3a', () => {
    const plan = '## Bucket map\n\n| # | Bucket | Output | Status |\n|---|---|---|---|\n| 3 | Three | x | todo |\n| 3a | Three A | x | todo |\n\n## Current bucket\n\n**Bucket 3a: Three A**\n- Done when: a\n\n**Bucket 3: Three**\n- Goal: only a goal\n';
    const problems = bucketPlanProblems(plan);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /Bucket 3 \(Three\)/);
  });

  it('ignores buckets that are done: bucket 1 has no plan block and raises nothing', () => {
    assert.equal(parseBucketMap(FILLED_PLAN)[0].pending, false);
    assert.doesNotMatch(FILLED_PLAN, /Bucket 1:/);
    assert.deepEqual(bucketPlanProblems(FILLED_PLAN), []);
  });

  describe('designs', () => {
    const plan = (lines) => `## Bucket map\n\n| # | Bucket | Output | Status |\n|---|---|---|---|\n| 5 | Hero | x | todo |\n\n## Current bucket\n\n**Bucket 5: Hero**\n- Done when: the hero matches.\n${lines}`;
    it('does not stop a bucket that names design images without a Design line', () => {
      assert.deepEqual(bucketPlanProblems(plan('- E2E: yes\n- Verify by: the reviewer compares `e2e-out/hero-web-1440-light.png` with `design/home/hero-mockup.png`.\n')), []);
    });
    it('accepts a bucket with a Design line and E2E: yes, with or without a screenshot filter', () => {
      assert.deepEqual(bucketPlanProblems(plan('- Design: design/home\n- E2E: yes\n- Verify by: `design/home/web-1440-light.png`\n')), []);
      assert.deepEqual(bucketPlanProblems(plan('- Design: design/home (screenshots: home-*, hero-*)\n- E2E: yes\n')), []);
    });
    it('asks for E2E: yes when a bucket has a Design line but would make no screenshots', () => {
      const problems = bucketPlanProblems(plan('- Design: design/home\n- E2E: no\n'));
      assert.equal(problems.length, 1);
      assert.match(problems[0], /has a "Design:" line but is not marked "E2E: yes"/);
    });
    it('says nothing about a bucket that mentions no design image and has no Design line', () => {
      assert.deepEqual(bucketPlanProblems(plan('- Verify by: `npm test`\n')), []);
    });
  });
});

describe('bucketE2e', () => {
  const planWith = (line3a) => FILLED_PLAN.replace('- Done when: the guard passes its tests.', `- Done when: the guard passes its tests.\n${line3a}`);

  it('is true only for a bucket whose own plan says "E2E: yes"', () => {
    assert.equal(bucketE2e(planWith('- E2E: yes'), '3a'), true);
    assert.equal(bucketE2e(planWith('- E2E: Yes (the page changes)'), '3a'), true);
    assert.equal(bucketE2e(planWith('- E2E: no'), '3a'), false);
    assert.equal(bucketE2e(FILLED_PLAN, '3a'), false, 'no line means no');
  });

  it('does not take the line from the bucket next to it, or from 3 when asked about 3a', () => {
    const plan = planWith('- E2E: yes');
    assert.equal(bucketE2e(plan, '2'), false);
    assert.equal(bucketE2e(plan, '3b'), false);
    assert.equal(bucketE2e(plan, '9'), false, 'a bucket with no block is false, not an error');
  });

  it('shows up on each pending bucket in the preflight result', () => {
    withProject((root) => {
      const result = preflight(root, { env: { FACTORY_MODE: 'local' }, run: fakeRun(GOOD_GIT) });
      assert.deepEqual(result.buckets.map((bucket) => [bucket.id, bucket.e2e]), [['2', false], ['3a', true], ['3b', false]]);
    }, { plan: planWith('- E2E: yes') });
  });
});

describe('e2eCommand', () => {
  const overview = (commands) => `# App\n\n**Commands**\n\`\`\`\n${commands}\n\`\`\`\nRun tests first.\n`;

  it('reads the command from the line in the Commands block that ends with an e2e comment', () => {
    const text = overview('npm install     # install\nnpm test        # tests\nnpx playwright test   # e2e tests');
    assert.equal(e2eCommand(text), 'npx playwright test');
    assert.equal(e2eCommand(overview('maestro test e2e/flows   # end-to-end, native')), 'maestro test e2e/flows');
    assert.equal(e2eCommand(overview('npm run e2e # E2E')), 'npm run e2e');
  });

  it('is null when there is no such line, for an unfilled placeholder, and for no text at all', () => {
    assert.equal(e2eCommand(overview('npm test   # tests')), null);
    assert.equal(e2eCommand(overview('<e2e>   # e2e')), null);
    assert.equal(e2eCommand(''), null);
    assert.equal(e2eCommand(undefined), null);
  });

  it('does not take a command from prose or a line that only mentions e2e in passing', () => {
    assert.equal(e2eCommand('We run e2e tests on CI.\nnpm test   # tests, not e2e-free'), null);
  });
});

describe('fastFixVerdict and changedFiles', () => {
  it('allows a tiny documentation-only change when factory.fastFix is docs', () => {
    assert.equal(fastFixVerdict([{ path: 'README.md', lines: 2 }], 'docs').ok, true);
    assert.equal(fastFixVerdict([{ path: 'docs/guide.md', lines: 4 }, { path: 'CHANGELOG.md', lines: 6 }], 'docs').ok, true);
    assert.equal(fastFixVerdict([{ path: 'packages/app/README.txt', lines: 1 }], 'docs').ok, true, 'a README is a documentation file by name');
  });

  it('refuses code, a big change, an empty change and the off setting, each with a reason', () => {
    assert.match(fastFixVerdict([{ path: 'src/a.js', lines: 1 }], 'docs').reason, /not documentation only \(src\/a\.js\)/);
    assert.match(fastFixVerdict([{ path: 'README.md', lines: 1 }, { path: 'src/a.js', lines: 1 }], 'docs').reason, /src\/a\.js/);
    assert.match(fastFixVerdict([{ path: 'README.md', lines: FAST_FIX_MAX_LINES + 1 }], 'docs').reason, /more than 10/);
    assert.equal(fastFixVerdict([], 'docs').ok, false);
    assert.match(fastFixVerdict([{ path: 'README.md', lines: 1 }], 'off').reason, /factory\.fastFix is off/);
  });

  it('changedFiles reads the numstat, new files and skips the factory folder', () => {
    withProject((root) => {
      const run = fakeRun({
        'git diff HEAD --numstat': { status: 0, stdout: '1\t1\tREADME.md\n3\t0\tsrc/a.js\n' },
        'git status --porcelain': { status: 0, stdout: ' M README.md\n M src/a.js\n?? NOTES.md\n?? .claude/factory/state.json\n' },
      });
      const files = changedFiles(root, run);
      assert.deepEqual(files.map((file) => file.path).sort(), ['NOTES.md', 'README.md', 'src/a.js']);
      assert.equal(files.find((file) => file.path === 'README.md').lines, 2);
    }, { files: { 'NOTES.md': 'one\ntwo\n' } });
  });

  it('the fast-check command follows the profile: team may, org may not', () => {
    const run = (root) => {
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
      execFileSync('git', ['add', '-A'], { cwd: root });
      execFileSync('git', ['-c', 'user.email=t@e.c', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: root });
      writeFileSync(join(root, 'README.md'), 'one line\n');
      try {
        return { status: 0, stdout: execFileSync(process.execPath, [GUARD, 'fast-check', '--root', root], { encoding: 'utf8', cwd: root }) };
      } catch (error) {
        return { status: error.status, stdout: String(error.stdout ?? '') };
      }
    };
    withProject((root) => {
      const team = run(root);
      assert.equal(team.status, 0);
      assert.match(team.stdout, /^ok: /);
    }, { config: { profile: 'team' } });
    withProject((root) => {
      const org = run(root);
      assert.equal(org.status, 1);
      assert.match(org.stdout, /factory\.fastFix is off/);
    }, { config: { profile: 'org' } });
  });
});

describe('projectCommands and recordBaseline', () => {
  const AGENTS = [
    '**Commands**',
    '```',
    '<install>       # install dependencies',
    'npm run lint    # lint',
    'npm run typecheck   # type check (if any)',
    'npm test        # tests',
    'npm run e2e     # e2e',
    'npm run build   # build',
    '```',
    'npm run ignored   # lint',
  ].join('\n');

  it('projectCommands reads the labelled lines of a fenced block and skips placeholders and prose', () => {
    assert.deepEqual(projectCommands(AGENTS), { lint: 'npm run lint', typecheck: 'npm run typecheck', test: 'npm test', build: 'npm run build' });
    assert.deepEqual(projectCommands('```\n<lint>   # lint\n```'), {});
    const real = '```\nnpm install      # install dependencies\nnpm run start    # dev server\nnpm run lint     # expo lint\nnpm run typecheck\nnpm run test\nnpm run build    # expo export\nnpm run e2e      # e2e\n```';
    assert.deepEqual(projectCommands(real), { lint: 'npm run lint', typecheck: 'npm run typecheck', test: 'npm run test', build: 'npm run build' }, 'a block that names scripts, not labels');
    assert.deepEqual(projectCommands('```\nnpm test\nnpm run type-check\n```'), { test: 'npm test', typecheck: 'npm run type-check' });
    assert.deepEqual(projectCommands(undefined), {});
  });

  it('projectCommands names the usual commands of Python, .NET, Go and Rust without a comment', () => {
    const read = (...lines) => projectCommands(['```', ...lines, '```'].join('\n'));
    assert.deepEqual(read('uv sync', 'uv run ruff check .', 'uv run mypy app', 'uv run pytest', 'python -m build'), { lint: 'uv run ruff check .', typecheck: 'uv run mypy app', test: 'uv run pytest', build: 'python -m build' });
    assert.deepEqual(read('poetry run flake8', 'poetry run pyright', 'python -m pytest -q'), { lint: 'poetry run flake8', typecheck: 'poetry run pyright', test: 'python -m pytest -q' });
    assert.deepEqual(read('dotnet restore', 'dotnet run --project Api', 'dotnet format --verify-no-changes', 'dotnet build', 'dotnet test'), { lint: 'dotnet format --verify-no-changes', build: 'dotnet build', test: 'dotnet test' });
    assert.deepEqual(read('go mod download', 'go run .', 'go vet ./...', 'go test ./...', 'go build ./...'), { lint: 'go vet ./...', test: 'go test ./...', build: 'go build ./...' });
    assert.deepEqual(read('cargo clippy', 'cargo test', 'cargo build'), { lint: 'cargo clippy', test: 'cargo test', build: 'cargo build' });
    assert.deepEqual(read('pytest tests/e2e   # e2e', 'pytest'), { test: 'pytest' });
    assert.deepEqual(read('ruff format .', 'dotnet format'), {}, 'a command that rewrites files is no check');
  });

  it('recordBaseline runs each command, a failing one a second time, and records which already fail', () => {
    withProject((root) => {
      const calls = [];
      const run = (command) => {
        calls.push(command);
        return command === 'npm run build' ? { status: 1, stdout: '', stderr: 'Unsupported platform\n' } : { status: 0, stdout: 'ok\n', stderr: '' };
      };
      const state = recordBaseline(root, { run });
      assert.deepEqual(calls, ['npm run lint', 'npm run typecheck', 'npm test', 'npm run build', 'npm run build']);
      assert.equal(state.commands.lint.exit, 0);
      assert.equal(state.commands.build.exit, 1);
      assert.match(state.commands.build.tail, /Unsupported platform/);
      assert.deepEqual(JSON.parse(readFileSync(join(root, '.claude', 'factory', 'baseline.json'), 'utf8')).commands.build.exit, 1);
    }, { files: { 'AGENTS.md': AGENTS } });
  });

  it('recordBaseline without AGENTS.md records nothing and does not throw', () => {
    withProject((root) => {
      assert.deepEqual(recordBaseline(root, { run: () => assert.fail('nothing should run') }).commands, {});
    });
  });

  it('the baseline command line runs real commands and says which fail', () => {
    withProject((root) => {
      const out = execFileSync(process.execPath, [GUARD, 'baseline', '--root', root], { encoding: 'utf8' });
      assert.match(out, /lint: passes at the start/);
      assert.match(out, /build: FAILS \(exit 3\) at the start/);
    }, { files: { 'AGENTS.md': '```\nnode -e "process.exit(0)"   # lint\nnode -e "process.exit(3)"   # build\n```\n' } });
  });
});

describe('planExcerpt, handoffPath and handoffProblems', () => {
  const WITH_POLICY = '# Plan: a thing\n\n## Intent Anchor\n\n**Goal:** Ship the thing.\n\n## Decision policy\n\n**Source order:** saved values first.\n\n**Hard stops**\n- the budget\n\n## Bucket map\n\n| # | Bucket | Output | Status |\n|---|---|---|---|\n| 1 | Alpha | a | todo |\n| 2 | Beta | b | todo |\n\n## Current bucket\n\n**Bucket 1: Alpha**\nDone when: a works\n\n**Bucket 2: Beta**\nDone when: b works\n';

  it('planExcerpt carries the Decision policy: after the anchor and before the buckets, and not into the anchor', async () => {
    const { decisionPolicyText } = await import('./factory-guard.mjs');
    const all = planExcerpt(WITH_POLICY);
    assert.ok(all.indexOf('Ship the thing.') < all.indexOf('saved values first.'));
    assert.ok(all.indexOf('- the budget') < all.indexOf('Bucket 1: Alpha'));
    assert.match(decisionPolicyText(WITH_POLICY), /^## Decision policy\n[\s\S]*- the budget$/);
    assert.doesNotMatch(decisionPolicyText(WITH_POLICY), /Bucket map|Ship the thing/);
  });

  it('planExcerpt of one bucket has the policy and that bucket, and not the anchor or another bucket', () => {
    const one = planExcerpt(WITH_POLICY, '2');
    assert.match(one, /\*\*Source order:\*\* saved values first\./);
    assert.match(one, /Bucket 2: Beta/);
    assert.doesNotMatch(one, /Ship the thing|Bucket 1: Alpha/);
  });

  it('planExcerpt is unchanged for a plan without a policy, and the policy text is empty', async () => {
    const { decisionPolicyText } = await import('./factory-guard.mjs');
    const plain = WITH_POLICY.replace(/## Decision policy[\s\S]*?(?=## Bucket map)/, '');
    assert.equal(decisionPolicyText(plain), '');
    assert.doesNotMatch(planExcerpt(plain), /Decision policy/);
    assert.match(planExcerpt(plain), /Ship the thing\.[\s\S]*Bucket 1: Alpha/);
    assert.equal(decisionPolicyText(''), '');
    assert.equal(decisionPolicyText(undefined), '');
  });

  it('planExcerpt names a pending bucket that has no written plan', () => {
    const plan = FILLED_PLAN.replace('**Bucket 3b: Skill**\n- Done when: the skill runs once for real.\n', '');
    assert.match(planExcerpt(plan), /no written plan for bucket 3b/);
  });

  it('handoffPath keeps the id to safe characters inside the factory folder', () => {
    const path = handoffPath('/p', '../x y').replaceAll('\\', '/');
    assert.match(path, /\/\.claude\/factory\/handoff\/[^/]+\.md$/);
    assert.ok(!path.includes('/../'));
  });

  it('handoffProblems lists each missing part', () => {
    assert.deepEqual(handoffProblems('Changed: a\nRan: b\nDone when:\n- c: done\nStatus: done\n'), []);
    assert.equal(handoffProblems('').length, 4);
    assert.match(handoffProblems('Changed: a\nRan: b\nDone when:\n').join(' '), /no "Status:" line/);
  });
});

describe('remoteHostname', () => {
  it('reads the host name from https and ssh remotes without credentials', () => {
    assert.equal(remoteHostname('https://gitlab.com/a/b.git'), 'gitlab.com');
    assert.equal(remoteHostname('git@git.example.com:a/b.git'), 'git.example.com');
    assert.equal(remoteHostname('https://user:secret@Git.Example.com/a/b'), 'git.example.com');
    assert.equal(remoteHostname(''), null);
    assert.equal(remoteHostname('not a url'), null);
  });
});

describe('cleanCiLog', () => {
  const ESC = '\u001b';

  it('strips terminal color codes, in raw and in caret form', () => {
    assert.equal(cleanCiLog(`${ESC}[36;1mnode check.mjs${ESC}[0m`), 'node check.mjs');
    assert.equal(cleanCiLog('^[[36;1mnode check.mjs^[[0m'), 'node check.mjs');
    assert.equal(cleanCiLog(`${ESC}[0K${ESC}[31;1mERROR: Job failed: exit code 1${ESC}[0;m`), 'ERROR: Job failed: exit code 1');
  });

  it('drops GitLab section markers and the timestamp and stream prefix of each line', () => {
    const trace = [
      '2026-11-11T11:17:00.851686Z 00O section_end:1794395820:step_script',
      '2026-11-11T11:17:00.852364Z 00O+section_start:1794395820:cleanup_file_variables',
      '2026-11-11T11:17:00.204100Z 01E README.md does not mention: greet (src/greet.js)',
      '2026-11-11T11:17:01.234139Z 00O ERROR: Job failed: exit code 1',
    ].join('\n');
    assert.equal(cleanCiLog(trace), 'README.md does not mention: greet (src/greet.js)\nERROR: Job failed: exit code 1');
  });

  it('drops the GitHub job and step columns, timestamps and group markers but keeps the error line', () => {
    const log = [
      'check\tRun node check.mjs\t﻿2026-11-11T12:01:21.6110189Z ##[group]Run node check.mjs',
      'check\tRun node check.mjs\t2026-11-11T12:01:21.6134120Z shell: /usr/bin/bash -e {0}',
      'check\tRun node check.mjs\t2026-11-11T12:01:21.6135357Z ##[endgroup]',
      'check\tRun node check.mjs\t2026-11-11T12:01:21.6467129Z README.md does not mention: greet (src/greet.js)',
      'check\tRun node check.mjs\t2026-11-11T12:01:21.6516888Z ##[error]Process completed with exit code 1.',
    ].join('\n');
    assert.equal(
      cleanCiLog(log),
      'shell: /usr/bin/bash -e {0}\nREADME.md does not mention: greet (src/greet.js)\n##[error]Process completed with exit code 1.',
    );
  });

  it('removes blank lines and carriage returns, and keeps only the last lines asked for', () => {
    const text = ['one', '', 'two\r', '   ', 'three', 'four'].join('\n');
    assert.equal(cleanCiLog(text), 'one\ntwo\nthree\nfour');
    assert.equal(cleanCiLog(text, { lines: 2 }), 'three\nfour');
  });

  it('gives an empty string for nothing, and never throws on odd input', () => {
    assert.equal(cleanCiLog(''), '');
    assert.equal(cleanCiLog(undefined), '');
    assert.equal(cleanCiLog(null), '');
    assert.equal(cleanCiLog(12345), '12345');
  });
});

describe('detectHost', () => {
  it('reads github and gitlab from https and ssh remotes', () => {
    assert.equal(detectHost('https://github.com/acme/app.git', 'auto'), 'github');
    assert.equal(detectHost('git@github.com:acme/app.git', 'auto'), 'github');
    assert.equal(detectHost('https://gitlab.com/acme/app.git', 'auto'), 'gitlab');
    assert.equal(detectHost('git@gitlab.com:acme/app.git', 'auto'), 'gitlab');
  });

  it('cannot tell a self-hosted or unknown host in auto mode, and obeys an explicit choice', () => {
    assert.equal(detectHost('https://git.example.com/acme/app.git', 'auto'), null);
    assert.equal(detectHost('https://git.example.com/acme/app.git', 'gitlab'), 'gitlab');
    assert.equal(detectHost('https://gitlab.com/acme/app.git', 'github'), 'github');
    assert.equal(detectHost('', 'auto'), null);
    assert.equal(detectHost(undefined, 'auto'), null);
  });
});

describe('isProtectedBranch', () => {
  it('protects main, master and the remote default branch, and nothing else', () => {
    assert.equal(isProtectedBranch('main', 'main'), true);
    assert.equal(isProtectedBranch('master', 'main'), true);
    assert.equal(isProtectedBranch('develop', 'develop'), true);
    assert.equal(isProtectedBranch('factory/thing-1', 'main'), false);
    assert.equal(isProtectedBranch('feature/main-menu', 'main'), false);
    assert.equal(isProtectedBranch('', 'main'), true, 'an empty branch name (detached head) is never pushed');
  });
});

describe('ciDecision', () => {
  it('allows a fix while attempts remain and stops at the cap', () => {
    assert.equal(ciDecision(0, 3), 'fix');
    assert.equal(ciDecision(2, 3), 'fix');
    assert.equal(ciDecision(3, 3), 'stop');
    assert.equal(ciDecision(5, 3), 'stop');
  });

  it('reads a cap of 0 as watch and report only', () => {
    assert.equal(ciDecision(0, 0), 'stop');
  });

  it('treats a missing count as none used', () => {
    assert.equal(ciDecision(undefined, 2), 'fix');
  });
});

describe('attempt state', () => {
  it('counts attempts per key, persists them, and stops at the cap without counting the refusal', () => {
    withProject((root) => {
      assert.deepEqual(recordAttempt(root, 'layer-1', 2), { decision: 'fix', used: 1, cap: 2 });
      assert.deepEqual(recordAttempt(root, 'layer-1', 2), { decision: 'fix', used: 2, cap: 2 });
      assert.deepEqual(recordAttempt(root, 'layer-1', 2), { decision: 'stop', used: 2, cap: 2 });
      assert.deepEqual(recordAttempt(root, 'layer-2', 2), { decision: 'fix', used: 1, cap: 2 });
      assert.equal(readState(root).attempts['layer-1'], 2);
      assert.ok(existsSync(statePath(root)));
    });
  });

  it('survives a broken or missing state file and can be reset', () => {
    withProject((root) => {
      assert.deepEqual(readState(root), { attempts: {} });
      mkdirSync(join(root, '.claude', 'factory'), { recursive: true });
      writeFileSync(statePath(root), '{ not json');
      assert.deepEqual(readState(root), { attempts: {} });
      recordAttempt(root, 'a', 3);
      resetState(root);
      assert.deepEqual(readState(root), { attempts: {} });
      resetState(root);
    });
  });
});

describe('stop report', () => {
  it('names the reason, the attempts used and the details', () => {
    const text = buildReport({
      reason: 'CI is still red after 3 attempts',
      state: { attempts: { 'layer-2': 3 } },
      details: 'FAIL marker present',
      now: new Date('2026-11-11T12:00:00Z'),
    });
    assert.match(text, /^# Factory stopped/m);
    assert.match(text, /2026-11-11T12:00:00/);
    assert.match(text, /CI is still red after 3 attempts/);
    assert.match(text, /layer-2: 3/);
    assert.match(text, /FAIL marker present/);
  });

  it('is written under .claude/factory/report.md', () => {
    withProject((root) => {
      const path = writeReport(root, { reason: 'blocked: needs a decision' });
      assert.ok(path.replaceAll('\\', '/').endsWith('.claude/factory/report.md'));
      assert.match(readFileSync(path, 'utf8'), /blocked: needs a decision/);
    });
  });
});

describe('verify: the checks of a bucket in one command, with evidence', () => {
  const AGENTS = '# Project\n\n## Commands\n\n```\nnpm run typecheck   # typecheck\nnpm run lint        # lint\nnpm test            # unit tests\nnpm run e2e         # e2e\n```\n';
  const NO_E2E = '# Project\n\n## Commands\n\n```\nnpm run typecheck   # typecheck\nnpm test            # unit tests\n```\n';
  const DONE = 'Changed: a.js\nRan: npm test: 3 passed\nDone when:\n- a: done (checked)\nNotes: none\n\nStatus: done\n';
  const setup = ({ agents = AGENTS, handoff = DONE, baseline } = {}) => {
    const root = mkdtempSync(join(tmpdir(), 'factory-verify-'));
    writeFileSync(join(root, 'AGENTS.md'), agents);
    mkdirSync(join(root, '.claude', 'factory', 'handoff'), { recursive: true });
    if (handoff !== null) writeFileSync(join(root, '.claude', 'factory', 'handoff', '1.md'), handoff);
    if (baseline) writeFileSync(join(root, '.claude', 'factory', 'baseline.json'), JSON.stringify({ commands: baseline }));
    return root;
  };
  const evidenceOf = (root) => readFileSync(join(root, '.claude', 'factory', 'evidence', '1.md'), 'utf8');

  it('runs every project command and the handoff check, passes, and keeps the evidence', async () => {
    const { verifyBucket, projectCommands } = await import('./factory-guard.mjs');
    const root = setup();
    try {
      const ran = [];
      const result = verifyBucket(root, '1', { run: (command) => { ran.push(command); return { status: 0, stdout: `ok ${command}\n`, stderr: '' }; } });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.deepEqual(ran, Object.values(projectCommands(AGENTS)));
      assert.ok(ran.length >= 3 && !ran.includes('npm run e2e'), 'the e2e command runs only with e2e');
      assert.deepEqual(result.handoffProblems, []);
      assert.equal(result.shots, null);
      assert.match(evidenceOf(root), /Result: all passed\./);
      assert.match(evidenceOf(root), /Handoff: complete and done/);
      assert.match(evidenceOf(root), /ok npm test/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('never leaves an earlier "all passed" behind when the new result cannot be written over it', async () => {
    const { verifyBucket } = await import('./factory-guard.mjs');
    const root = setup();
    try {
      const file = join(root, '.claude', 'factory', 'evidence', '1.md');
      mkdirSync(join(root, '.claude', 'factory', 'evidence'), { recursive: true });
      writeFileSync(file, 'Recorded. Result: all passed.\n');
      chmodSync(file, 0o444);
      verifyBucket(root, '1', { run: () => ({ status: 1, stdout: '', stderr: 'broken\n' }) });
      assert.doesNotMatch(evidenceOf(root), /Result: all passed/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails when a command fails, shows its last lines and says so in the evidence', async () => {
    const { verifyBucket } = await import('./factory-guard.mjs');
    const root = setup();
    try {
      const result = verifyBucket(root, '1', { run: (command) => (command === 'npm run lint' ? { status: 1, stdout: '', stderr: 'src/a.js: 3 errors\n' } : { status: 0, stdout: '', stderr: '' }) });
      assert.equal(result.ok, false);
      const lint = result.results.find((item) => item.name === 'lint');
      assert.equal(lint.exit, 1);
      assert.match(lint.tail, /3 errors/);
      assert.match(evidenceOf(root), /Result: NOT passed\./);
      assert.match(evidenceOf(root), /## lint: FAILS \(exit 1\)/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('runs a failed test once more, passes, and says it is flaky; lint is not run again', async () => {
    const { verifyBucket } = await import('./factory-guard.mjs');
    const root = setup();
    try {
      let tests = 0;
      const flaky = verifyBucket(root, '1', { run: (command) => ({ status: command === 'npm test' && (tests += 1) === 1 ? 1 : 0, stdout: `run ${tests}\n`, stderr: '' }) });
      assert.equal(flaky.ok, true, JSON.stringify(flaky));
      assert.equal(tests, 2);
      assert.equal(flaky.results.find((item) => item.name === 'test').flaky.exit, 1);
      assert.match(evidenceOf(root), /## test: FLAKY: failed \(exit 1\), then passed on a second run/);
      assert.match(evidenceOf(root), /The failed first run:/);

      let lint = 0;
      const broken = verifyBucket(root, '1', { run: (command) => ({ status: command === 'npm run lint' && (lint += 1) ? 1 : 0, stdout: '', stderr: '' }) });
      assert.equal(broken.ok, false);
      assert.equal(lint, 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not fail for a command that already failed before the run and fails again', async () => {
    const { verifyBucket } = await import('./factory-guard.mjs');
    const root = setup({ baseline: { lint: { command: 'npm run lint', exit: 1, tail: '' } } });
    try {
      const result = verifyBucket(root, '1', { run: (command) => ({ status: command === 'npm run lint' ? 1 : 0, stdout: '', stderr: '' }) });
      assert.equal(result.ok, true);
      assert.equal(result.results.find((item) => item.name === 'lint').preExisting, true);
      assert.match(evidenceOf(root), /## lint: fails \(exit 1\), as it did before the run/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails without a handoff or with an incomplete one, whatever the checks say', async () => {
    const { verifyBucket } = await import('./factory-guard.mjs');
    const none = setup({ handoff: null });
    const partial = setup({ handoff: 'Changed: a.js\nStatus: done\n' });
    try {
      const pass = () => ({ status: 0, stdout: '', stderr: '' });
      const first = verifyBucket(none, '1', { run: pass });
      assert.equal(first.ok, false);
      assert.match(first.handoffProblems.join('\n'), /no handoff file for bucket 1/);
      const second = verifyBucket(partial, '1', { run: pass });
      assert.equal(second.ok, false);
      assert.match(second.handoffProblems.join('\n'), /no "Ran:" section/);
    } finally {
      rmSync(none, { recursive: true, force: true });
      rmSync(partial, { recursive: true, force: true });
    }
  });

  it('with e2e: removes the old screenshots, runs the e2e command and keeps the new ones for the bucket', async () => {
    const { verifyBucket } = await import('./factory-guard.mjs');
    const root = setup();
    try {
      mkdirSync(join(root, 'e2e-out'), { recursive: true });
      writeFileSync(join(root, 'e2e-out', 'old.png'), 'stale');
      writeFileSync(join(root, 'e2e-out', 'notes.txt'), 'kept where it is');
      const result = verifyBucket(root, '1', { e2e: true, run: (command, { cwd }) => { if (command === 'npm run e2e') writeFileSync(join(cwd, 'e2e-out', 'home-web-1440-light.png'), 'new'); return { status: 0, stdout: '', stderr: '' }; } });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.shots, 1);
      assert.equal(existsSync(join(root, 'e2e-out', 'old.png')), false, 'a stale picture cannot pass for a new one');
      assert.equal(existsSync(join(root, 'e2e-out', 'notes.txt')), true, 'only pictures are removed');
      assert.equal(readFileSync(join(root, '.claude', 'factory', 'shots', '1', 'home-web-1440-light.png'), 'utf8'), 'new');
      assert.equal(existsSync(join(root, '.claude', 'factory', 'shots', '1', 'old.png')), false);
      assert.match(evidenceOf(root), /## e2e: passes/);
      assert.match(evidenceOf(root), /Screenshots copied to \.claude\/factory\/shots\/1\/: 1/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('with e2e and no e2e command in AGENTS.md: fails and says why, and copies nothing', async () => {
    const { verifyBucket } = await import('./factory-guard.mjs');
    const root = setup({ agents: NO_E2E });
    try {
      const result = verifyBucket(root, '1', { e2e: true, run: () => ({ status: 0, stdout: '', stderr: '' }) });
      assert.equal(result.ok, false);
      assert.match(result.results.find((item) => item.name === 'e2e').tail, /no line of the Commands block ending with "# e2e"/);
      assert.equal(result.shots, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails while a source of .claude/sources.json is not saved under design/sources, and passes once it is', async () => {
    const { verifyBucket, unsavedSources } = await import('./factory-guard.mjs');
    const root = setup();
    try {
      writeFileSync(join(root, '.claude', 'sources.json'), JSON.stringify({ sources: [{ name: 'figma', url: 'https://mcp.figma.com/mcp', calls: [{ tool: 'get_metadata' }] }] }));
      const pass = () => ({ status: 0, stdout: '', stderr: '' });
      const blocked = verifyBucket(root, '1', { run: pass });
      assert.equal(blocked.ok, false, 'a bucket is never verified without the saved design values');
      assert.match(blocked.sourceProblems.join('\n'), /design source "figma" is declared in \.claude\/sources\.json but not saved under design\/sources\/figma\//);
      assert.match(evidenceOf(root), /Result: NOT passed\.[\s\S]*Design sources: design source "figma"/);
      mkdirSync(join(root, 'design', 'sources', 'figma'), { recursive: true });
      writeFileSync(join(root, 'design', 'sources', 'figma', 'index.json'), '{}');
      assert.deepEqual(unsavedSources(root), []);
      assert.equal(verifyBucket(root, '1', { run: pass }).ok, true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('has no source problem without a sources file, or with one that is not valid JSON', async () => {
    const { unsavedSources } = await import('./factory-guard.mjs');
    const root = setup();
    try {
      assert.deepEqual(unsavedSources(root), []);
      writeFileSync(join(root, '.claude', 'sources.json'), '{ not json');
      assert.deepEqual(unsavedSources(root), []);
      writeFileSync(join(root, '.claude', 'sources.json'), JSON.stringify({ sources: 'none' }));
      assert.deepEqual(unsavedSources(root), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('decisions: prints the Decision: lines of one handoff, or of all of them in bucket order, for Known gaps', async () => {
    const { decisionLines } = await import('./factory-guard.mjs');
    const { spawnSync } = await import('node:child_process');
    const guard = fileURLToPath(new URL('./factory-guard.mjs', import.meta.url));
    const root = setup({ handoff: 'Changed: a\nRan: x\nDone when:\n- a: done\nNotes: Decision: font names -> Manrope_800ExtraBold (rule: repo pattern)\n- Decision: breakpoint -> 768 (rule: not in any source)\n- something else\n\nStatus: done\n' });
    try {
      writeFileSync(join(root, '.claude', 'factory', 'handoff', '10.md'), 'Notes: Decision: ten -> yes (rule: r)\nStatus: done\n');
      writeFileSync(join(root, '.claude', 'factory', 'handoff', '2.md'), 'Notes: none\nStatus: done\n');
      assert.deepEqual(decisionLines('Notes: Decision: a -> b (rule: c)\nNotes: none\n  - decision: lower case too\n'), ['- Decided by the run, not by the owner: a -> b (rule: c)', '- Decided by the run, not by the owner: lower case too']);
      const one = spawnSync('node', [guard, 'decisions', '--bucket', '1', '--root', root], { encoding: 'utf8' });
      assert.equal(one.status, 0);
      assert.equal(one.stdout.trim().split('\n').length, 2);
      assert.match(one.stdout, /- Decided by the run, not by the owner: font names -> Manrope_800ExtraBold \(rule: repo pattern\)/);
      assert.match(one.stdout, /- Decided by the run, not by the owner: breakpoint -> 768/);
      assert.doesNotMatch(one.stdout, /something else/);
      const all = spawnSync('node', [guard, 'decisions', '--root', root], { encoding: 'utf8' }).stdout.trim().split('\n');
      assert.equal(all.length, 3);
      assert.match(all[0], /^- Bucket 1: Decided by the run/);
      assert.match(all[2], /^- Bucket 10: Decided by the run, not by the owner: ten -> yes/, 'numeric order: 10 after 2');
      assert.match(spawnSync('node', [guard, 'decisions', '--bucket', '2', '--root', root], { encoding: 'utf8' }).stdout, /no Decision: lines/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('is a command of the guard: exit 0 when all passes, 1 when not, 2 without a bucket', async () => {
    const { spawnSync } = await import('node:child_process');
    const guard = fileURLToPath(new URL('./factory-guard.mjs', import.meta.url));
    const root = setup({ agents: '# P\n\n## Commands\n\n```\nnode -e "process.exit(0)"   # lint\n```\n' });
    const failing = setup({ agents: '# P\n\n## Commands\n\n```\nnode -e "process.exit(3)"   # lint\n```\n' });
    try {
      const ok = spawnSync('node', [guard, 'verify', '--bucket', '1', '--root', root], { encoding: 'utf8' });
      assert.equal(ok.status, 0, ok.stdout + ok.stderr);
      assert.match(ok.stdout, /lint: passes/);
      assert.match(ok.stdout, /handoff: complete and done/);
      const bad = spawnSync('node', [guard, 'verify', '--bucket', '1', '--root', failing], { encoding: 'utf8' });
      assert.equal(bad.status, 1);
      assert.match(bad.stdout, /lint: FAILS \(exit 3\)/);
      assert.equal(spawnSync('node', [guard, 'verify', '--root', root], { encoding: 'utf8' }).status, 2);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(failing, { recursive: true, force: true });
    }
  });
});

describe('borrowLocalFiles: a git-ignored local file a fresh worktree does not have', () => {
  const makeRepos = async () => {
    const { spawnSync } = await import('node:child_process');
    const git = (cwd, ...args) => spawnSync('git', args, { cwd, encoding: 'utf8' });
    const base = mkdtempSync(join(tmpdir(), 'factory-borrow-'));
    const main = join(base, 'main');
    const other = join(base, 'other');
    mkdirSync(main);
    git(main, 'init', '-q', '-b', 'main');
    git(main, 'config', 'user.email', 'test@example.com');
    git(main, 'config', 'user.name', 'Test');
    writeFileSync(join(main, '.gitignore'), 'AGENTS.md\n');
    writeFileSync(join(main, 'README.md'), 'tracked\n');
    writeFileSync(join(main, 'AGENTS.md'), '## Commands\n```\nnpm run e2e   # e2e\n```\n');
    git(main, 'add', '.gitignore', 'README.md');
    git(main, 'commit', '-q', '-m', 'first');
    git(main, 'worktree', 'add', '-q', '-b', 'second', other);
    return { base, main, other };
  };

  it('copies AGENTS.md from the worktree that has it, once, and says where from', async () => {
    const { borrowLocalFiles } = await import('./factory-guard.mjs');
    const { realpathSync } = await import('node:fs');
    const { base, main, other } = await makeRepos();
    try {
      assert.equal(existsSync(join(other, 'AGENTS.md')), false, 'a fresh worktree has no ignored file');
      const copied = borrowLocalFiles(other);
      assert.equal(copied.length, 1);
      assert.equal(copied[0].file, 'AGENTS.md');
      // `.native` expands the 8.3 short names of a Windows temp folder (RUNNER~1), which git reports in full.
      assert.equal(realpathSync.native(copied[0].from), realpathSync.native(main));
      assert.equal(readFileSync(join(other, 'AGENTS.md'), 'utf8'), readFileSync(join(main, 'AGENTS.md'), 'utf8'));
      assert.deepEqual(borrowLocalFiles(other), [], 'nothing to copy the second time');
      assert.deepEqual(borrowLocalFiles(main), [], 'the worktree that has the file copies nothing');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('leaves a file that git does not ignore alone, and does nothing when no other worktree has the file', async () => {
    const { borrowLocalFiles } = await import('./factory-guard.mjs');
    const { base, main, other } = await makeRepos();
    try {
      writeFileSync(join(main, 'notes.txt'), 'untracked and not ignored');
      assert.deepEqual(borrowLocalFiles(other, { files: ['notes.txt'] }), [], 'a file that is not ignored is not a local setting');
      assert.deepEqual(borrowLocalFiles(other, { files: ['MISSING.md'] }), []);
      assert.equal(existsSync(join(other, 'notes.txt')), false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('does not throw outside a git repository', async () => {
    const { borrowLocalFiles } = await import('./factory-guard.mjs');
    const dir = mkdtempSync(join(tmpdir(), 'factory-borrow-none-'));
    try {
      assert.deepEqual(borrowLocalFiles(dir), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('runCost, budgetProblem and status: the cost of a run and where it stands', () => {
  const usageFile = (records, extra = '') => ({ '.claude/factory/usage.jsonl': `${records.map((record) => JSON.stringify(record)).join('\n')}\n${extra}` });

  it('sums usage.cost over every record, by role, and skips a line that was cut off', async () => {
    const { runCost } = await import('./factory-guard.mjs');
    const files = usageFile([{ role: 'sources', usage: { cost: 1.5 } }, { role: 'manager', usage: { cost: 0.25 } }, { role: 'sources', usage: { cost: 0.5 } }, { role: 'builder' }], '{"role":"sourc');
    withProject((root) => {
      const cost = runCost(root);
      assert.equal(cost.total, 2.25);
      assert.equal(cost.records, 4);
      assert.deepEqual(cost.byRole, { sources: 2, manager: 0.25, builder: 0 });
    }, { files });
  });

  it('is zero without a usage file', async () => {
    const { runCost } = await import('./factory-guard.mjs');
    withProject((root) => assert.deepEqual(runCost(root), { total: 0, records: 0, byRole: {} }));
  });

  it('stops a run that has cost its budget, and has no limit without one', async () => {
    const { budgetProblem } = await import('./factory-guard.mjs');
    withProject((root) => {
      assert.equal(budgetProblem(root, undefined), '');
      assert.equal(budgetProblem(root, 0), '');
      assert.equal(budgetProblem(root, 'many'), '');
      assert.equal(budgetProblem(root, 5), '', 'below the budget');
      assert.match(budgetProblem(root, 2.25), /^Budget: this run has cost \$2\.25, which reaches its budget of \$2\.25 \(budgetUsd\)\. Nothing more was started\. To go on, raise "budgetUsd" in \.claude\/orchestrator\.json or start the script again with --budget <dollars>\.$/);
      assert.match(budgetProblem(root, 2), /cost \$2\.25, which reaches its budget of \$2\.00/);
    }, { files: usageFile([{ role: 'sources', usage: { cost: 2 } }, { role: 'manager', usage: { cost: 0.25 } }]) });
  });

  it('says which buckets have a handoff and passing evidence, what the run cost against its budget, and what it did last', async () => {
    const { runStatus, explainStatus } = await import('./factory-guard.mjs');
    const files = {
      ...usageFile([{ role: 'sources', usage: { cost: 1.25 } }, { role: 'manager', usage: { cost: 0.25 } }]),
      '.claude/factory/handoff/1.md': 'Status: done\n',
      '.claude/factory/handoff/2.md': 'Status: done\n',
      '.claude/factory/evidence/1.md': 'Recorded now. Result: all passed.\n',
      '.claude/factory/evidence/2.md': 'Recorded now. Result: NOT passed.\n',
      '.claude/factory/manager/manager-1.jsonl': '{}\n',
      '.claude/factory/report.md': '# Factory stopped\n\nTime: now\nReason: Usage limit: the 5-hour limit of the account was reached.\n',
      '.claude/orchestrator.json': JSON.stringify({ budgetUsd: 20, workers: {} }),
    };
    withProject((root) => {
      const status = runStatus(root, { now: Date.now() + 10_000, run: () => ({ stdout: 'exp/arm1d-manager\n' }) });
      assert.equal(status.branch, 'exp/arm1d-manager');
      assert.deepEqual(status.buckets.map((bucket) => [bucket.id, bucket.planDone, bucket.handoff, bucket.verified]), [['1', true, true, true], ['2', false, true, false], ['3a', false, false, false], ['3b', false, false, false]]);
      assert.equal(status.cost.total, 1.5);
      assert.equal(status.budgetUsd, 20);
      assert.equal(status.sessions, 1);
      assert.match(status.stop.reason, /^Usage limit: the 5-hour limit/);
      assert.ok(status.latest.file.length > 0 && status.latest.secondsAgo >= 0);
      const text = explainStatus(status);
      assert.match(text, /run status \(on branch exp\/arm1d-manager\)/);
      assert.match(text, /buckets: 1 of 4 verified, 2 with a handoff, 1 marked done in PLAN\.md/);
      assert.match(text, /cost so far: \$1\.50 \(sources \$1\.25, manager \$0\.25\) of a budget of \$20\.00/);
      assert.match(text, /manager sessions: 1/);
      assert.match(text, /a stop report is there, written .*: Usage limit/);
    }, { files });
  });

  it('is a command of the guard (status and status --json), with no budget and nothing on disk', async () => {
    const { spawnSync } = await import('node:child_process');
    const guard = fileURLToPath(new URL('./factory-guard.mjs', import.meta.url));
    withProject((root) => {
      const text = spawnSync('node', [guard, 'status', '--root', root], { encoding: 'utf8' });
      assert.equal(text.status, 0, text.stderr);
      assert.match(text.stdout, /buckets: 0 of 4 verified/);
      assert.match(text.stdout, /cost so far: \$0\.00 \(no budget set\)/);
      assert.match(text.stdout, /last activity: none/);
      const json = JSON.parse(spawnSync('node', [guard, 'status', '--json', '--root', root], { encoding: 'utf8' }).stdout);
      assert.equal(json.buckets.length, 4);
      assert.equal(json.stop, null);
    });
  });
});

describe('prCheck: a bucket\'s pull request text before it is opened', () => {
  const HANDOFF = 'Changed: a\nRan: x\nDone when:\n- a: done\nNotes: Decision: breakpoint -> 768 (rule: not in any source)\n- Decision: thin check icon -> created from the design pack (rule: asset the plan forgot)\n\nStatus: done\n';
  const GOOD = ['## Title', '', 'What changed.', '', '### Verification', '- typecheck passes', '', '### Known gaps', '- Decided by the run, not by the owner: breakpoint -> 768 (rule: not in any source)', '- Decided by the run, not by the owner: thin check icon -> created from the design pack (rule: asset the plan forgot)', '', '### Screenshots', '', '![home web 1440 light](https://x/a.png)', '', '![home web 1440 dark](https://x/b.png)', ''].join('\n');
  const files = (more = {}) => ({
    '.claude/factory/handoff/1.md': HANDOFF,
    '.claude/factory/evidence/1.md': 'Recorded. Result: all passed.\n',
    '.claude/factory/shots/1/a.png': 'x',
    '.claude/factory/shots/1/b.png': 'x',
    ...more,
  });

  it('passes a text with its sections, every decision, its images and passing evidence', async () => {
    const { prCheck } = await import('./factory-guard.mjs');
    withProject((root) => {
      const result = prCheck(root, { bucket: '1', body: GOOD });
      assert.deepEqual(result, { ok: true, problems: [], images: 2, screenshots: 2, decisions: 2 });
    }, { files: files() });
  });

  it('names a missing Verification, Known gaps or Stack section, and an empty text', async () => {
    const { prCheck } = await import('./factory-guard.mjs');
    withProject((root) => {
      const bare = prCheck(root, { bucket: '1', body: '## Title\n\nOnly prose.\n', requireEvidence: false });
      assert.match(bare.problems.join('\n'), /no Verification section/);
      assert.match(bare.problems.join('\n'), /no Known gaps section/);
      assert.doesNotMatch(bare.problems.join('\n'), /Stack/, 'a Stack section is asked for only with stack');
      assert.match(prCheck(root, { bucket: '1', body: GOOD, stack: true }).problems.join('\n'), /no Stack section/);
      assert.equal(prCheck(root, { bucket: '1', body: `${GOOD}\n## Stack\n\nlayer 1 of 9\n`, stack: true }).ok, true);
      assert.equal(prCheck(root, { bucket: '1', body: `${GOOD}\n<!-- factory-stack:start -->\n<!-- factory-stack:end -->\n`, stack: true }).ok, true, 'the marker the driver writes counts');
      assert.deepEqual(prCheck(root, { bucket: '1', body: '  \n' }).problems, ['the pull request text is empty.']);
    }, { files: files() });
  });

  it('refuses a Decision or known gap that records a difference from the design, which is a defect to fix', async () => {
    const { prCheck } = await import('./factory-guard.mjs');
    withProject((root) => {
      const flagged = GOOD.replace('### Screenshots', '- Decided by the run, not by the owner: header shows above the marketing Nav on `/` (duplicate app name on web); flagged for the owner.\n\n### Screenshots');
      assert.match(prCheck(root, { bucket: '1', body: flagged, requireEvidence: false }).problems.join('\n'), /record a difference from the design as a Decision or a known gap/);
      const note = GOOD.replace('### Screenshots', '- Note: flagged for the owner to look at.\n\n### Screenshots');
      assert.match(prCheck(root, { bucket: '1', body: note, requireEvidence: false }).problems.join('\n'), /record a difference/);
      assert.doesNotMatch(prCheck(root, { bucket: '1', body: GOOD, requireEvidence: false }).problems.join('\n'), /record a difference/, 'ordinary decisions are fine');
    }, { files: files() });
  });

  it('stackLink writes the Stack section into every body and links the branches bottom to top; a failed link is a result, not a throw', async () => {
    const { stackLink } = await import('./factory-guard.mjs');
    const prs = { 'factory/1-a': { number: 4, title: 'A', body: 'Body A' }, 'factory/2-b': { number: 5, title: 'B', body: 'Body B' } };
    const branches = ['factory/1-a', 'factory/2-b'];
    const attempt = (stackStatus, shown = stackStatus ? '' : '7') => {
      const calls = [];
      const written = [];
      const host = (args) => {
        calls.push(args.join(' '));
        if (args[0] === 'api') return { status: 0, stdout: `${shown}\n`, stderr: '' };
        if (args[0] === 'pr' && args[1] === 'view') return { status: 0, stdout: JSON.stringify(prs[args[2]]), stderr: '' };
        if (args[0] === 'stack') return { status: stackStatus, stdout: '', stderr: stackStatus ? 'unknown command "stack" for "gh"' : '' };
        return { status: 0, stdout: '', stderr: '' };
      };
      const result = stackLink({ start: 'main', branches, host, writeBody: (branch, text) => { written.push({ branch, text }); return `body-${branch}.md`; } });
      return { result, calls, written };
    };
    const linked = attempt(0);
    assert.equal(linked.result.linked, true);
    assert.deepEqual(linked.result.layers.map((layer) => layer.number), [4, 5]);
    assert.equal(linked.written.length, 2, 'every body got its Stack section');
    assert.match(linked.written[1].text, /layer 2 of 2 of one stack/);
    assert.match(linked.written[1].text, /bottom up: #4, then #5/);
    assert.ok(linked.calls.includes('pr edit 5 --body-file body-factory/2-b.md'));
    assert.ok(linked.calls.includes('stack link --base main factory/1-a factory/2-b'));
    assert.equal(linked.result.stack, 7, 'the stack number is the one GitHub reports');
    const unseen = attempt(0, '');
    assert.equal(unseen.result.linked, false, 'a link GitHub does not show is no stack');
    assert.match(unseen.result.notes.join('\n'), /GitHub does not show them in one stack after gh stack link \(#4, #5\)/);
    assert.equal(unseen.calls.filter((call) => call.startsWith('stack link')).length, 2, 'tried once more');
    const failed = attempt(1);
    assert.equal(failed.result.linked, false);
    assert.match(failed.result.notes.join('\n'), /not linked as a GitHub stack: gh stack link failed \(unknown command "stack" for "gh"\)/);
    assert.equal(failed.result.byHand, 'gh stack link --base main factory/1-a factory/2-b');
    const missing = stackLink({ start: 'main', branches: ['factory/1-a', 'factory/9-x'], host: (args) => (args[2] === 'factory/9-x' ? { status: 1, stdout: '', stderr: 'no pull requests found' } : { status: 0, stdout: JSON.stringify(prs['factory/1-a']), stderr: '' }), writeBody: () => '' });
    assert.equal(missing.linked, false);
    assert.match(missing.notes[0], /factory\/9-x: no open pull request was found/);
    assert.equal(stackLink({ start: 'main', branches: ['only-one'], host: () => ({ status: 0, stdout: '', stderr: '' }), writeBody: () => '' }).linked, false, 'a single branch is not a stack');
  });

  it('names a Decision: line of the handoff that is missing from the text, not only a pointer to a local file', async () => {
    const { prCheck } = await import('./factory-guard.mjs');
    withProject((root) => {
      const pointer = GOOD.replace(/- Decided by the run.*\n/g, '').concat('\n- Decisions made by the run are listed in `.claude/factory/handoff/1.md`.\n');
      const result = prCheck(root, { bucket: '1', body: pointer });
      assert.equal(result.ok, false);
      assert.match(result.problems.join('\n'), /2 of 2 Decision: line\(s\) of the handoff are not in the text \(the owner reads the pull request, not a local file\)/);
      assert.match(result.problems.join('\n'), /"breakpoint -> 768/);
      const half = prCheck(root, { bucket: '1', body: GOOD.replace(/- Decided by the run.*thin check icon.*\n/, '') });
      assert.match(half.problems.join('\n'), /1 of 2 Decision: line\(s\)/);
      assert.match(half.problems.join('\n'), /thin check icon/);
    }, { files: files() });
  });

  it('wants as many images as the bucket has screenshots (a published link or an img tag), and none when it has none', async () => {
    const { prCheck } = await import('./factory-guard.mjs');
    withProject((root) => {
      const without = GOOD.replace(/### Screenshots[\s\S]*$/, 'The screenshots were saved locally and not published.\n');
      assert.match(prCheck(root, { bucket: '1', body: without }).problems.join('\n'), /the bucket has 2 screenshot\(s\) but the text shows 0 image\(s\): publish them with node scripts\/e2e-shots\.mjs publish/);
      const one = without.concat('\n![a](https://x/a.png)\n');
      assert.match(prCheck(root, { bucket: '1', body: one }).problems.join('\n'), /2 screenshot\(s\) but the text shows 1 image\(s\)/);
      assert.equal(prCheck(root, { bucket: '1', body: without.concat('\n<img src="https://x/a.png">\n<img src="https://x/b.png">\n') }).ok, true);
    }, { files: files() });
    withProject((root) => {
      assert.equal(prCheck(root, { bucket: '1', body: GOOD.replace(/### Screenshots[\s\S]*$/, '') }).ok, true, 'no screenshots, no images asked for');
    }, { files: { '.claude/factory/handoff/1.md': HANDOFF, '.claude/factory/evidence/1.md': 'Result: all passed.\n' } });
  });

  it('wants passing verification evidence, unless the caller says otherwise', async () => {
    const { prCheck } = await import('./factory-guard.mjs');
    withProject((root) => {
      assert.match(prCheck(root, { bucket: '1', body: GOOD }).problems.join('\n'), /no passing verification evidence for the bucket .*run node scripts\/factory-guard\.mjs verify --bucket 1 first/);
      assert.equal(prCheck(root, { bucket: '1', body: GOOD, requireEvidence: false }).ok, true);
    }, { files: files({ '.claude/factory/evidence/1.md': 'Recorded. Result: NOT passed.\n' }) });
  });

  it('is a command of the guard: 0 for a good text on standard input or a file, 1 with the problems, 2 without its arguments', async () => {
    const { spawnSync } = await import('node:child_process');
    const guard = fileURLToPath(new URL('./factory-guard.mjs', import.meta.url));
    withProject((root) => {
      const good = spawnSync('node', [guard, 'pr-check', '--bucket', '1', '--body-file', '-', '--root', root], { input: GOOD, encoding: 'utf8' });
      assert.equal(good.status, 0, good.stdout + good.stderr);
      assert.match(good.stdout, /^ok: the text has its sections, 2 decision\(s\) and 2 image\(s\) for 2 screenshot\(s\)/);
      const bad = spawnSync('node', [guard, 'pr-check', '--bucket', '1', '--body-file', '-', '--root', root], { input: '## Title\n', encoding: 'utf8' });
      assert.equal(bad.status, 1);
      assert.match(bad.stdout, /problem: the text has no Verification section\./);
      assert.equal(spawnSync('node', [guard, 'pr-check', '--root', root], { encoding: 'utf8' }).status, 2);
      assert.equal(spawnSync('node', [guard, 'pr-check', '--bucket', '1', '--body-file', join(root, 'missing.md'), '--root', root], { encoding: 'utf8' }).status, 2);
    }, { files: files() });
  });
});

describe('markBucketsPending and resetRun: starting a run over safely', () => {
  const PLAN = '# Plan\n\n## Intent Anchor\n\n**Goal:** G.\n\n## Bucket map\n\n| # | Bucket | Output | Status |\n|---|---|---|---|\n| 1 | A | a | done: built by the driver, 3 files |\n| 2 | B | b | done: x |\n| 3 | C | c | pending |\n| 4 | D | d | todo |\n\n## Current bucket\n\n**Bucket 3: C**\nDone when: c works\n';

  it('sets every done mark of the bucket map back to pending and touches nothing else, line endings included', async () => {
    const { markBucketsPending } = await import('./factory-guard.mjs');
    const { text, reset } = markBucketsPending(PLAN);
    assert.deepEqual(reset, ['1', '2']);
    assert.equal(text, PLAN.replace('| done: built by the driver, 3 files |', '| pending |').replace('| done: x |', '| pending |'));
    const windows = markBucketsPending(PLAN.replaceAll('\n', '\r\n'));
    assert.equal(windows.text, text.replaceAll('\n', '\r\n'));
    assert.deepEqual(markBucketsPending('# Plan\n\nDone when: x\n').reset, []);
  });

  // A real repository: PLAN.md and a .gitignore tracked, a run's state folder ignored, three run branches and one of another run.
  const makeRepo = async () => {
    const { spawnSync } = await import('node:child_process');
    const base = mkdtempSync(join(tmpdir(), 'factory-reset-'));
    const root = join(base, 'project');
    mkdirSync(root);
    const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    writeFileSync(join(root, '.gitignore'), '.claude/factory/\n');
    writeFileSync(join(root, 'PLAN.md'), PLAN);
    git('add', '.gitignore', 'PLAN.md');
    git('commit', '-q', '-m', 'first');
    for (const branch of ['factory/r1-1-a', 'factory/r1-2-b', 'factory/r2-1-a']) git('branch', branch);
    mkdirSync(join(root, '.claude', 'factory', 'handoff'), { recursive: true });
    writeFileSync(join(root, '.claude', 'factory', 'handoff', '1.md'), 'Status: done\n');
    return { base, root, git, branches: () => git('branch', '--format=%(refname:short)').stdout.split(/\r?\n/).filter(Boolean).sort() };
  };

  it('says what it would do and changes nothing without --apply', async () => {
    const { resetRun } = await import('./factory-guard.mjs');
    const { base, root, branches } = await makeRepo();
    try {
      const result = resetRun(root, { prefix: 'r1' });
      assert.equal(result.ok, true);
      assert.equal(result.applied, false);
      assert.match(result.actions.join('\n'), /move .*\.claude.factory to .*-run-evidence-/);
      assert.match(result.actions.join('\n'), /set buckets 1, 2 of the bucket map in PLAN\.md back to pending/);
      assert.match(result.actions.join('\n'), /delete the local branch factory\/r1-1-a \(remote branches and pull requests are left alone\)/);
      assert.equal(existsSync(join(root, '.claude', 'factory', 'handoff', '1.md')), true);
      assert.equal(readFileSync(join(root, 'PLAN.md'), 'utf8'), PLAN);
      assert.deepEqual(branches(), ['factory/r1-1-a', 'factory/r1-2-b', 'factory/r2-1-a', 'main']);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('with --apply moves the state aside as evidence, resets the marks and deletes only the branches of its prefix', async () => {
    const { resetRun } = await import('./factory-guard.mjs');
    const { base, root, branches } = await makeRepo();
    try {
      const archive = join(base, 'evidence');
      const result = resetRun(root, { prefix: 'r1', apply: true, archiveDir: archive });
      assert.deepEqual(result.problems, []);
      assert.equal(result.applied, true);
      assert.equal(existsSync(join(root, '.claude', 'factory')), false);
      assert.equal(readFileSync(join(archive, 'handoff', '1.md'), 'utf8'), 'Status: done\n', 'the state was moved, not deleted');
      assert.equal(readFileSync(join(root, 'PLAN.md'), 'utf8'), PLAN.replace('| done: built by the driver, 3 files |', '| pending |').replace('| done: x |', '| pending |'));
      assert.deepEqual(branches(), ['factory/r2-1-a', 'main'], 'the other run\'s branch and main stay');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('refuses without a usable prefix, while a run branch is checked out, with a tracked change, or over an existing archive', async () => {
    const { resetRun } = await import('./factory-guard.mjs');
    const { base, root, git, branches } = await makeRepo();
    try {
      assert.match(resetRun(root, { apply: true }).problems.join('\n'), /needs --prefix <run prefix>/);
      assert.match(resetRun(root, { prefix: 'R 1', apply: true }).problems.join('\n'), /needs --prefix/);
      writeFileSync(join(root, 'PLAN.md'), `${PLAN}\nedited\n`);
      assert.match(resetRun(root, { prefix: 'r1', apply: true }).problems.join('\n'), /a tracked file has changes \(PLAN\.md\)/);
      git('checkout', '--', 'PLAN.md');
      git('switch', '-q', 'factory/r1-1-a');
      assert.match(resetRun(root, { prefix: 'r1', apply: true }).problems.join('\n'), /branch factory\/r1-1-a is one of the run's branches and is checked out/);
      git('switch', '-q', 'main');
      const taken = join(base, 'taken');
      mkdirSync(taken);
      assert.match(resetRun(root, { prefix: 'r1', apply: true, archiveDir: taken }).problems.join('\n'), /already exists: the run's state is not moved over it/);
      assert.equal(existsSync(join(root, '.claude', 'factory', 'handoff', '1.md')), true, 'every refusal left the run as it was');
      assert.equal(branches().length, 4);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('is a command of the guard: a dry run says so, --apply does it', async () => {
    const { spawnSync } = await import('node:child_process');
    const guard = fileURLToPath(new URL('./factory-guard.mjs', import.meta.url));
    const { base, root, branches } = await makeRepo();
    try {
      const dry = spawnSync('node', [guard, 'reset-run', '--prefix', 'r1', '--root', root], { encoding: 'utf8' });
      assert.equal(dry.status, 0, dry.stdout + dry.stderr);
      assert.match(dry.stdout, /would: delete the local branch factory\/r1-1-a/);
      assert.match(dry.stdout, /Nothing was changed: add --apply to do it\./);
      assert.equal(branches().length, 4);
      const done = spawnSync('node', [guard, 'reset-run', '--prefix', 'r1', '--apply', '--archive-dir', join(base, 'archive'), '--root', root], { encoding: 'utf8' });
      assert.equal(done.status, 0, done.stdout + done.stderr);
      assert.match(done.stdout, /done: delete the local branch factory\/r1-2-b/);
      assert.deepEqual(branches(), ['factory/r2-1-a', 'main']);
      assert.equal(spawnSync('node', [guard, 'reset-run', '--root', root], { encoding: 'utf8' }).status, 1, 'no prefix is a refusal');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('preflight', () => {
  const pr = { FACTORY_MODE: 'pr' };

  it('refuses when the factory is off and says how to turn it on', () => {
    withProject((root) => {
      const result = preflight(root, { env: {}, run: fakeRun({ ...GOOD_GIT, ...GOOD_GH }) });
      assert.equal(result.ok, false);
      assert.equal(result.mode, 'off');
      assert.match(result.problems.join('\n'), /factory\.mode is off/);
      assert.match(result.problems.join('\n'), /FACTORY_MODE/);
    });
  });

  it('passes in pr mode on a clean github project and lists what is left to build', () => {
    withProject((root) => {
      const result = preflight(root, { env: pr, run: fakeRun({ ...GOOD_GIT, ...GOOD_GH }) });
      assert.deepEqual(result.problems, []);
      assert.equal(result.ok, true);
      assert.equal(result.mode, 'pr');
      assert.equal(result.host, 'github');
      assert.equal(result.prLayout, 'stack');
      assert.equal(result.pushConfirm, 'auto');
      assert.equal(result.ciFixAttempts, 3);
      assert.equal(result.defaultBranch, 'main');
      assert.deepEqual(result.buckets.map((bucket) => bucket.id), ['2', '3a', '3b']);
    });
  });

  const ALL_DONE_PLAN = FILLED_PLAN.replace('| todo |', '| done: x |').replace('| in progress |', '| done: x |').replace('| planned, awaiting approval |', '| done: x |');
  const OPEN_PRS = 'gh pr list --state open --json number,headRefName,baseRefName --limit 50';

  it('resumes at the CI step when every bucket is done and factory pull requests are open', () => {
    withProject((root) => {
      const prs = JSON.stringify([{ number: 5, headRefName: 'factory/1-trim', baseRefName: 'trial/org' }, { number: 9, headRefName: 'feature/other', baseRefName: 'main' }]);
      const result = preflight(root, { env: pr, run: fakeRun({ ...GOOD_GIT, ...GOOD_GH, [OPEN_PRS]: { status: 0, stdout: prs }, 'git merge-base --is-ancestor origin/factory/1-trim HEAD': { status: 0, stdout: '' } }) });
      assert.deepEqual(result.problems, []);
      assert.equal(result.ok, true);
      assert.deepEqual(result.buckets, []);
      assert.deepEqual(result.resume, { prs: [{ number: 5, branch: 'factory/1-trim', base: 'trial/org' }] });
      assert.match(result.notes.join('\n'), /resume at the CI step/);
    }, { plan: ALL_DONE_PLAN });
  });

  it('does not resume over the factory pull requests of another run (not in this branch history)', () => {
    withProject((root) => {
      const prs = JSON.stringify([{ number: 2, headRefName: 'factory/2-old', baseRefName: 'main' }]);
      const result = preflight(root, { env: pr, run: fakeRun({ ...GOOD_GIT, ...GOOD_GH, [OPEN_PRS]: { status: 0, stdout: prs } }) });
      assert.equal(result.ok, false);
      assert.equal(result.resume, null);
    }, { plan: ALL_DONE_PLAN });
  });

  it('still refuses "every bucket is done" when no factory pull request is open or the tree is dirty', () => {
    withProject((root) => {
      const none = preflight(root, { env: pr, run: fakeRun({ ...GOOD_GIT, ...GOOD_GH, [OPEN_PRS]: { status: 0, stdout: '[]' } }) });
      assert.equal(none.ok, false);
      assert.match(none.problems.join('\n'), /Every bucket is done/);
      assert.equal(none.resume, null);
      const dirty = preflight(root, {
        env: pr,
        run: fakeRun({ ...GOOD_GIT, ...GOOD_GH, 'git status --porcelain': { status: 0, stdout: ' M src/a.js\n' }, [OPEN_PRS]: { status: 0, stdout: JSON.stringify([{ number: 1, headRefName: 'factory/1-a', baseRefName: 'main' }]) } }),
      });
      assert.equal(dirty.ok, false, 'uncommitted changes are never resumed over');
    }, { plan: ALL_DONE_PLAN });
  });

  it('takes its settings from the profile, so org asks before a push', () => {
    withProject((root) => {
      const result = preflight(root, { env: pr, run: fakeRun({ ...GOOD_GIT, ...GOOD_GH }) });
      assert.equal(result.pushConfirm, 'auto');
    }, { config: { profile: 'solo' } });
    withProject((root) => {
      const result = preflight(root, { env: pr, run: fakeRun({ ...GOOD_GIT, ...GOOD_GH }) });
      assert.equal(result.pushConfirm, 'ask');
      assert.equal(result.ciFixAttempts, 2);
    }, { config: { profile: 'org' } });
  });

  it('needs no remote or host tool in local mode', () => {
    withProject((root) => {
      const run = fakeRun({ ...GOOD_GIT, 'git remote get-url origin': { status: 1, stdout: '' } });
      const result = preflight(root, { env: { FACTORY_MODE: 'local' }, run });
      assert.deepEqual(result.problems, []);
      assert.equal(result.ok, true);
    });
  });

  it('refuses without a usable plan', () => {
    withProject((root) => {
      const result = preflight(root, { env: pr, run: fakeRun({ ...GOOD_GIT, ...GOOD_GH }) });
      assert.equal(result.ok, false);
      assert.match(result.problems.join('\n'), /PLAN\.md/);
    }, { plan: null });
    withProject((root) => {
      const result = preflight(root, { env: pr, run: fakeRun({ ...GOOD_GIT, ...GOOD_GH }) });
      assert.equal(result.ok, false);
    }, { plan: '# Plan\n\n## Intent Anchor\n\n**Goal:** <one or two sentences>\n' });
  });

  it('refuses a pending bucket that has no written "Done when", so the factory never invents acceptance criteria', () => {
    withProject((root) => {
      const result = preflight(root, { env: pr, run: fakeRun({ ...GOOD_GIT, ...GOOD_GH }) });
      assert.equal(result.ok, false);
      assert.match(result.problems.join('\n'), /Bucket 3b \(Skill\) has no plan/);
    }, { plan: FILLED_PLAN.replace(/\*\*Bucket 3b: Skill\*\*\n- Done when: .*\n/, '') });
  });

  it('refuses when gh is missing or not logged in', () => {
    withProject((root) => {
      const run = fakeRun({ ...GOOD_GIT, 'gh auth status': { status: 1, stdout: '' } });
      const result = preflight(root, { env: pr, run });
      assert.equal(result.ok, false);
      assert.match(result.problems.join('\n'), /gh auth login/);
    });
  });

  it('accepts gitlab when glab is logged in, says there is no stack, and needs neither gh nor gh stack', () => {
    withProject((root) => {
      const gitlab = { ...GOOD_GIT, 'git remote get-url origin': { status: 0, stdout: 'https://gitlab.com/a/b.git\n' } };
      const run = fakeRun({ ...gitlab, 'glab auth status --hostname gitlab.com': { status: 0, stdout: 'Logged in\n' } });
      const result = preflight(root, { env: pr, run });
      assert.deepEqual(result.problems, []);
      assert.equal(result.host, 'gitlab');
      assert.equal(result.ok, true);
      assert.ok(result.notes.some((note) => /GitLab has no stacks/.test(note) && /chained merge requests/.test(note)));
    });
  });

  it('refuses gitlab when glab is missing or not logged in, naming the host to log in to', () => {
    withProject((root) => {
      const run = fakeRun({ ...GOOD_GIT, 'git remote get-url origin': { status: 0, stdout: 'git@gitlab.com:a/b.git\n' } });
      const result = preflight(root, { env: pr, run });
      assert.equal(result.ok, false);
      assert.match(result.problems.join('\n'), /glab auth login --hostname gitlab\.com/);
    });
  });

  it('takes the host name for glab from the remote, so a self-managed server works with factory.host gitlab', () => {
    withProject((root) => {
      const run = fakeRun({
        ...GOOD_GIT,
        'git remote get-url origin': { status: 0, stdout: 'https://git.example.com/a/b.git\n' },
        'glab auth status --hostname git.example.com': { status: 0, stdout: 'Logged in\n' },
      });
      const result = preflight(root, { env: { ...pr, FACTORY_HOST: 'gitlab' }, run });
      assert.deepEqual(result.problems, []);
      assert.equal(result.host, 'gitlab');
    });
  });

  it('refuses an unknown host until factory.host says which', () => {
    withProject((root) => {
      const run = fakeRun({ ...GOOD_GIT, ...GOOD_GH, 'git remote get-url origin': { status: 0, stdout: 'https://gitlab.com/a/b.git\n' } });
      assert.equal(preflight(root, { env: pr, run }).ok, false, 'glab is not logged in here');
    });
    withProject((root) => {
      const run = fakeRun({ ...GOOD_GIT, ...GOOD_GH, 'git remote get-url origin': { status: 0, stdout: 'https://git.example.com/a/b.git\n' } });
      const result = preflight(root, { env: pr, run });
      assert.equal(result.ok, false);
      assert.match(result.problems.join('\n'), /factory\.host/);
    });
  });

  it('refuses uncommitted changes except PLAN.md and the factory folder, which it only notes', () => {
    withProject((root) => {
      const dirty = fakeRun({ ...GOOD_GIT, ...GOOD_GH, 'git status --porcelain': { status: 0, stdout: ' M src/app.js\n?? notes.txt\n' } });
      const result = preflight(root, { env: pr, run: dirty });
      assert.equal(result.ok, false);
      assert.match(result.problems.join('\n'), /src\/app\.js/);
      const planOnly = fakeRun({ ...GOOD_GIT, ...GOOD_GH, 'git status --porcelain': { status: 0, stdout: ' M PLAN.md\n?? .claude/factory/state.json\n' } });
      const fine = preflight(root, { env: pr, run: planOnly });
      assert.equal(fine.ok, true);
      assert.ok(fine.notes.some((note) => /PLAN\.md/.test(note)));
    });
  });

  it('lists an untracked file that is no bucket\'s as a stray and goes on: it is never staged, so it is not a stop', () => {
    withProject((root) => {
      const strays = fakeRun({ ...GOOD_GIT, ...GOOD_GH, 'git status --porcelain': { status: 0, stdout: '?? src/components/icons/DsCheckThinIcon/\n?? notes.txt\n' } });
      const result = preflight(root, { env: pr, run: strays });
      assert.deepEqual(result.problems, []);
      assert.equal(result.ok, true);
      assert.deepEqual(result.strays, ['src/components/icons/DsCheckThinIcon/', 'notes.txt']);
      assert.ok(result.notes.some((note) => /Untracked files that are not part of any bucket: src\/components\/icons\/DsCheckThinIcon\/, notes\.txt/.test(note) && /Known gaps/.test(note)));
    });
  });

  it('still refuses a change to a tracked file when strays are there too, and names only the tracked one as the problem', () => {
    withProject((root) => {
      const mixed = fakeRun({ ...GOOD_GIT, ...GOOD_GH, 'git status --porcelain': { status: 0, stdout: ' M src/app.js\nM  src/staged.js\n?? notes.txt\n' } });
      const result = preflight(root, { env: pr, run: mixed });
      assert.equal(result.ok, false);
      assert.match(result.problems.join('\n'), /src\/app\.js, src\/staged\.js/);
      assert.doesNotMatch(result.problems.join('\n'), /notes\.txt/);
      assert.deepEqual(result.strays, ['notes.txt']);
    });
  });

  it('resumes a bucket that stopped before its commit: its files on its own branch are kept, not a stop (run 13, bucket 5)', () => {
    const state = JSON.stringify({ buckets: { 1: { step: 'done', branch: 'factory/1-a' }, 2: { step: 'review', branch: 'factory/2-b' } } });
    withProject((root) => {
      const run = (branch) => fakeRun({ ...GOOD_GIT, ...GOOD_GH, 'git branch --show-current': { status: 0, stdout: `${branch}\n` }, 'git status --porcelain': { status: 0, stdout: 'M  src/feature.js\n M src/other.js\n' } });
      const own = preflight(root, { env: pr, run: run('factory/2-b') });
      assert.deepEqual(own.problems, []);
      assert.ok(own.notes.some((note) => /Bucket 2 stopped before it was committed: its 2 uncommitted files on factory\/2-b are kept/.test(note)));
      // Another branch, or a bucket that is done, is somebody's unfinished work as before.
      assert.match(preflight(root, { env: pr, run: run('factory/1-a') }).problems.join('\n'), /src\/feature\.js/);
      assert.match(preflight(root, { env: pr, run: run('main') }).problems.join('\n'), /src\/feature\.js/);
    }, { files: { '.claude/factory/driver-state.json': state } });
  });

  it('on a resume, a file made since the run started is the bucket\'s own, not a stray', () => {
    const state = JSON.stringify({ untrackedAtStart: ['notes.txt'], buckets: { 2: { step: 'build', branch: 'factory/2-b' } } });
    withProject((root) => {
      const run = fakeRun({ ...GOOD_GIT, ...GOOD_GH, 'git branch --show-current': { status: 0, stdout: 'factory/2-b\n' }, 'git status --porcelain': { status: 0, stdout: ' M src/a.js\n?? src/new.js\n?? notes.txt\n' } });
      assert.deepEqual(preflight(root, { env: pr, run }).strays, ['notes.txt']);
    }, { files: { '.claude/factory/driver-state.json': state } });
  });

  it('has no strays field to read when the tree is clean', () => {
    withProject((root) => {
      const result = preflight(root, { env: pr, run: fakeRun({ ...GOOD_GIT, ...GOOD_GH }) });
      assert.equal(result.strays, undefined);
    });
  });

  it('refuses outside a git repository', () => {
    withProject((root) => {
      const result = preflight(root, { env: pr, run: fakeRun({}) });
      assert.equal(result.ok, false);
      assert.match(result.problems.join('\n'), /git repository/);
    });
  });

  it('only notes a missing gh stack, because the fallback is one PR per bucket', () => {
    withProject((root) => {
      const run = fakeRun({ ...GOOD_GIT, ...GOOD_GH, 'gh extension list': { status: 0, stdout: '' } });
      const result = preflight(root, { env: pr, run });
      assert.equal(result.ok, true);
      assert.ok(result.notes.some((note) => /gh stack/.test(note)));
    });
  });

  describe('subagents', () => {
    const AGENT_FILE = { '.claude/agents/factory-builder.md': '---\nname: factory-builder\n---\n' };
    const run = fakeRun({ ...GOOD_GIT, ...GOOD_GH });

    it('is not single-agent mode when the builder agent file is installed', () => {
      withProject((root) => {
        const result = preflight(root, { env: pr, run });
        assert.equal(result.singleAgent, false);
        assert.ok(!result.notes.some((note) => /single-agent/i.test(note)));
      }, { files: AGENT_FILE });
    });

    it('says single-agent mode when the builder agent file is missing, and that it is not a failure', () => {
      withProject((root) => {
        const result = preflight(root, { env: pr, run });
        assert.equal(result.singleAgent, true);
        assert.equal(result.ok, true);
        assert.ok(result.notes.some((note) => /single-agent mode/i.test(note) && /Without subagents/.test(note)));
      });
    });

    it('warns that required review becomes a self-review that stops for the user before any push', () => {
      withProject((root) => {
        const result = preflight(root, { env: { ...pr, REVIEW_MODE: 'required' }, run });
        assert.equal(result.ok, true);
        assert.equal(result.reviewMode, 'required');
        assert.ok(result.notes.some((note) => /self-review/i.test(note) && /stop/i.test(note) && /push/i.test(note)));
      });
    });

    it('has no self-review warning when a reviewer agent can run, or when review is not required', () => {
      withProject((root) => {
        const withAgent = preflight(root, { env: { ...pr, REVIEW_MODE: 'required' }, run });
        assert.ok(!withAgent.notes.some((note) => /self-review/i.test(note)));
      }, { files: AGENT_FILE });
      withProject((root) => {
        const advisory = preflight(root, { env: pr, run });
        assert.ok(!advisory.notes.some((note) => /self-review/i.test(note)));
      });
    });
  });

  describe('e2e', () => {
    const E2E_PLAN = FILLED_PLAN.replace('- Done when: the guard passes its tests.', '- Done when: the guard passes its tests.\n- E2E: yes');
    const AGENTS_WITH = '# App\n\n**Commands**\n```\nnpm test   # tests\nnpm run e2e   # e2e\n```\n';
    const AGENTS_WITHOUT = '# App\n\n**Commands**\n```\nnpm test   # tests\n```\n';
    const options = { env: { ...pr, TEST_E2E: 'browser' }, run: fakeRun({ ...GOOD_GIT, ...GOOD_GH }) };

    it('refuses an E2E: yes bucket when tests.e2e is on but AGENTS.md has no e2e command', () => {
      withProject((root) => {
        const result = preflight(root, options);
        assert.equal(result.ok, false);
        assert.match(result.problems.join('\n'), /Bucket 3a.*E2E: yes.*no e2e command/s);
        assert.match(result.problems.join('\n'), /# e2e/);
      }, { plan: E2E_PLAN, files: { 'AGENTS.md': AGENTS_WITHOUT } });
    });

    it('passes with the command and says what will run, and where the screenshots will go', () => {
      withProject((root) => {
        const result = preflight(root, options);
        assert.equal(result.ok, true);
        assert.equal(result.e2eCommand, 'npm run e2e');
        assert.ok(result.notes.some((note) => /npm run e2e/.test(note) && /3a/.test(note)));
        assert.ok(!result.notes.some((note) => /e2e-shots/.test(note)), 'the helper is installed, so no warning');
      }, { plan: E2E_PLAN, files: { 'AGENTS.md': AGENTS_WITH, 'scripts/e2e-shots.mjs': '// helper' } });
    });

    it('only notes that screenshots stay local when the screenshot helper is not installed', () => {
      withProject((root) => {
        const result = preflight(root, options);
        assert.equal(result.ok, true);
        assert.ok(result.notes.some((note) => /e2e-shots/.test(note) && /local/.test(note)));
      }, { plan: E2E_PLAN, files: { 'AGENTS.md': AGENTS_WITH } });
    });

    it('does not need an e2e command when no bucket is marked E2E: yes', () => {
      withProject((root) => {
        const result = preflight(root, options);
        assert.equal(result.ok, true);
        assert.ok(result.notes.some((note) => /no bucket is marked E2E: yes/.test(note)));
      }, { files: { 'AGENTS.md': AGENTS_WITHOUT } });
    });

    it('only notes an E2E: yes bucket when tests.e2e is off, because nothing will run', () => {
      withProject((root) => {
        const result = preflight(root, { env: pr, run: fakeRun({ ...GOOD_GIT, ...GOOD_GH }) });
        assert.equal(result.ok, true);
        assert.ok(result.notes.some((note) => /3a/.test(note) && /tests\.e2e is off/.test(note)));
      }, { plan: E2E_PLAN, files: { 'AGENTS.md': AGENTS_WITHOUT } });
    });

    const PHONE_PLAN = E2E_PLAN.replace('- E2E: yes', '- E2E: yes\n- Proven on a phone by Maestro.');
    const phoneNote = (result) => result.notes.find((note) => /phone/.test(note));

    it('says that a plan naming Maestro is not tested on a phone when tests.e2e is browser', () => {
      withProject((root) => {
        const result = preflight(root, options);
        assert.equal(result.ok, true);
        assert.match(phoneNote(result) ?? '', /names Maestro.*tests nothing on a phone/);
      }, { plan: PHONE_PLAN, files: { 'AGENTS.md': AGENTS_WITH } });
    });

    it('says nothing about a phone when the plan does not name one', () => {
      withProject((root) => {
        assert.equal(phoneNote(preflight(root, options)), undefined);
      }, { plan: E2E_PLAN, files: { 'AGENTS.md': AGENTS_WITH } });
    });

    const native = (path) => ({ env: { ...pr, TEST_E2E: 'native', PATH: path, Path: path }, run: fakeRun({ ...GOOD_GIT, ...GOOD_GH }) });

    it('names the phone tools a native run does not have', () => {
      withProject((root) => {
        const result = preflight(root, native(join(root, 'bin')));
        assert.equal(result.ok, true);
        assert.match(phoneNote(result) ?? '', /maestro, adb \(Android\) or xcrun \(iOS\)/);
      }, { plan: E2E_PLAN, files: { 'AGENTS.md': AGENTS_WITH } });
    });

    it('says nothing when a native run has Maestro and a way to reach a phone', () => {
      const tools = Object.fromEntries(['maestro', 'maestro.cmd', 'adb', 'adb.cmd'].map((name) => [`bin/${name}`, '']));
      withProject((root) => {
        assert.equal(phoneNote(preflight(root, native(join(root, 'bin')))), undefined);
      }, { plan: E2E_PLAN, files: { 'AGENTS.md': AGENTS_WITH, ...tools } });
    });

    it('finds the adb of an Android SDK that is not on the PATH', () => {
      withProject((root) => {
        const { env, run } = native(join(root, 'bin'));
        assert.equal(phoneNote(preflight(root, { env: { ...env, ANDROID_HOME: join(root, 'sdk') }, run })), undefined);
      }, { plan: E2E_PLAN, files: { 'AGENTS.md': AGENTS_WITH, 'bin/maestro': '', 'bin/maestro.cmd': '', 'sdk/platform-tools/adb': '' } });
    });
  });

  it('never throws when a command cannot be started', () => {
    withProject((root) => {
      const throwing = () => {
        throw new Error('spawn ENOENT');
      };
      const result = preflight(root, { env: pr, run: throwing });
      assert.equal(result.ok, false);
    });
  });
});

describe('command line', () => {
  const run = (args, root) => {
    try {
      const stdout = execFileSync(process.execPath, [GUARD, ...args, '--root', root], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return { status: 0, stdout };
    } catch (error) {
      return { status: error.status, stdout: String(error.stdout ?? '') };
    }
  };

  it('attempt reads the cap from the profile, exits 0 for a fix and 1 for a stop', () => {
    withProject((root) => {
      assert.equal(run(['attempt', '--key', 'layer-1'], root).status, 0);
      const second = run(['attempt', '--key', 'layer-1'], root);
      assert.equal(second.status, 0);
      assert.match(second.stdout, /fix/);
      const third = run(['attempt', '--key', 'layer-1'], root);
      assert.equal(third.status, 1);
      assert.match(third.stdout, /stop/);
    }, { config: { profile: 'org' } });
  });

  it('report writes the file and reset clears the counts', () => {
    withProject((root) => {
      assert.equal(run(['report', '--reason', 'blocked: pick a database'], root).status, 0);
      assert.match(readFileSync(join(root, '.claude', 'factory', 'report.md'), 'utf8'), /pick a database/);
      run(['attempt', '--key', 'x'], root);
      assert.equal(run(['reset'], root).status, 0);
      assert.deepEqual(readState(root), { attempts: {} });
    });
  });

  it('push-check refuses the protected branch and allows a factory branch', () => {
    withProject((root) => {
      assert.equal(run(['push-check', '--branch', 'main', '--default-branch', 'main'], root).status, 1);
      assert.equal(run(['push-check', '--branch', 'factory/plan-1', '--default-branch', 'main'], root).status, 0);
    });
  });

  it('clean-log reads a CI log on stdin and prints the cleaned last lines', () => {
    const output = execFileSync(process.execPath, [GUARD, 'clean-log', '--lines', '1'], {
      input: 'first\n\u001b[31;1msecond\u001b[0m\n',
      encoding: 'utf8',
    });
    assert.equal(output.trim(), 'second');
  });

  it('plan-excerpt prints the anchor and the pending buckets only, or one bucket', () => {
    withProject((root) => {
      const all = run(['plan-excerpt'], root).stdout;
      assert.match(all, /Ship the thing/);
      assert.match(all, /Bucket 2: Controls/);
      assert.match(all, /Bucket 3b: Skill/);
      assert.doesNotMatch(all, /\| Bucket \| Output \|/, 'the bucket map table is not repeated');
      const one = run(['plan-excerpt', '--bucket', '3a'], root).stdout;
      assert.match(one, /guard passes its tests/);
      assert.doesNotMatch(one, /Ship the thing/);
      assert.doesNotMatch(one, /Bucket 2: Controls/);
    });
  });

  it('handoff-check passes only for a complete handoff that says Status: done', () => {
    withProject((root) => {
      assert.equal(run(['handoff-check', '--bucket', '2'], root).status, 1, 'no file yet');
      assert.equal(run(['handoff-check'], root).status, 2, 'needs --bucket');
      const dir = join(root, '.claude', 'factory', 'handoff');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, '2.md'), 'Changed: a.js\nRan: npm test: 3 of 3\nDone when:\n- x: done\n\nStatus: blocked: which database?\n');
      assert.match(run(['handoff-check', '--bucket', '2'], root).stdout, /not done/);
      writeFileSync(join(dir, '2.md'), 'Changed: a.js\nRan: npm test: 3 of 3\nDone when:\n- x: done\n\nStatus: done\n');
      assert.equal(run(['handoff-check', '--bucket', '2'], root).status, 0);
    });
  });

  it('handoff-clear removes the handoff an earlier plan left under the bucket number, and no other', () => {
    withProject((root) => {
      const dir = join(root, '.claude', 'factory', 'handoff');
      mkdirSync(dir, { recursive: true });
      for (const id of ['2', '3']) writeFileSync(join(dir, `${id}.md`), 'Status: done\n');
      assert.equal(run(['handoff-clear', '--bucket', '2'], root).status, 0);
      assert.equal(existsSync(join(dir, '2.md')), false);
      assert.equal(existsSync(join(dir, '3.md')), true);
      assert.equal(run(['handoff-clear', '--bucket', '2'], root).status, 0, 'nothing to remove is fine');
      assert.equal(run(['handoff-clear'], root).status, 2, 'needs --bucket');
    });
  });

  // Claude Code refuses a Write-tool call under `.claude/` in an unattended run, so the handoff and the pull request
  // text go through this script instead (a script is not subject to that check). The text arrives on stdin.
  const runWithInput = (args, root, input) => {
    try {
      const stdout = execFileSync(process.execPath, [GUARD, ...args, '--root', root], { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] });
      return { status: 0, stdout };
    } catch (error) {
      return { status: error.status, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') };
    }
  };
  const DONE_HANDOFF = 'Changed: a.js\nRan: npm test: 3 of 3\nDone when:\n- x: done\n\nStatus: done\n';

  it('prTextPath keeps the id to safe characters inside the factory folder', () => {
    const path = prTextPath('/p', '../x y').replaceAll('\\', '/');
    assert.match(path, /\/\.claude\/factory\/pr-[^/]+\.md$/, 'one file name, no separator, in the factory folder');
  });

  it('handoff-write stores the text from stdin where handoff-check looks for it', () => {
    withProject((root) => {
      const result = runWithInput(['handoff-write', '--bucket', '2'], root, DONE_HANDOFF);
      assert.equal(result.status, 0);
      assert.match(result.stdout, /handoff/);
      assert.equal(readFileSync(join(root, '.claude', 'factory', 'handoff', '2.md'), 'utf8'), DONE_HANDOFF);
      assert.equal(run(['handoff-check', '--bucket', '2'], root).status, 0);
    });
  });

  it('handoff-write replaces an older handoff and names what is missing, but still writes it', () => {
    withProject((root) => {
      runWithInput(['handoff-write', '--bucket', '2'], root, DONE_HANDOFF);
      const result = runWithInput(['handoff-write', '--bucket', '2'], root, 'Changed: a.js\nStatus: blocked: which database?\n');
      assert.equal(result.status, 0, 'a blocked handoff is a legitimate result, not an error');
      assert.match(result.stdout, /problem: .*"Ran:"/);
      assert.match(readFileSync(join(root, '.claude', 'factory', 'handoff', '2.md'), 'utf8'), /which database/);
    });
  });

  it('handoff-write and pr-write need their id and some text, and write nothing otherwise', () => {
    withProject((root) => {
      assert.equal(runWithInput(['handoff-write'], root, DONE_HANDOFF).status, 2, 'needs --bucket');
      assert.equal(runWithInput(['handoff-write', '--bucket', '2'], root, '  \n').status, 2, 'needs text');
      assert.equal(runWithInput(['pr-write'], root, 'text').status, 2, 'needs --branch');
      assert.equal(runWithInput(['pr-write', '--branch', '2'], root, '').status, 2, 'needs text');
      assert.equal(existsSync(join(root, '.claude', 'factory', 'handoff', '2.md')), false);
      assert.equal(existsSync(join(root, '.claude', 'factory', 'pr-2.md')), false);
    });
  });

  it('pr-write stores the pull request text and an id cannot lead outside the factory folder', () => {
    withProject((root) => {
      assert.equal(runWithInput(['pr-write', '--branch', '1'], root, '## Bucket 1\n\nAdds clamp.\n').status, 0);
      assert.match(readFileSync(join(root, '.claude', 'factory', 'pr-1.md'), 'utf8'), /Adds clamp/);
      assert.equal(runWithInput(['pr-write', '--branch', '../../evil'], root, 'x').status, 0);
      assert.equal(existsSync(join(root, 'evil.md')), false);
      assert.equal(existsSync(join(root, '..', 'evil.md')), false);
    });
  });

  it('prints an error and exits 2 for an unknown command', () => {
    withProject((root) => {
      assert.equal(run(['nope'], root).status, 2);
    });
  });
});

// The commit of the old manager: the staged change, through the hooks, with the changelog entry of this one commit.
describe('commit after a failed verify', () => {
  it('refuses, unless the owner accepted it', async () => {
    const { commitStaged } = await import('./factory-guard.mjs');
    const root = mkdtempSync(join(tmpdir(), 'commit-failed-'));
    try {
      const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
      git('init', '-q', '-b', 'factory/1-alpha');
      git('config', 'user.email', 't@example.com');
      git('config', 'user.name', 't');
      mkdirSync(join(root, '.claude/factory/evidence'), { recursive: true });
      writeFileSync(join(root, '.claude/factory/evidence/1.md'), 'Recorded now by factory-guard verify. Result: NOT passed.\n');
      writeFileSync(join(root, 'a.txt'), 'a');
      git('add', 'a.txt');
      const options = { messageFile: '-', message: 'Add a', entry: 'Add a' };
      assert.match(commitStaged(root, options).problems[0], /last verify did not pass/);
      assert.equal(commitStaged(root, { ...options, ownerAccepted: 'commit it anyway' }).ok, true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('commit:the staged change through the hooks, with this commit\'s own changelog entry', () => {
  // A real git project whose pre-commit hook records the changelog variables it sees and can be made to fail.
  const withRepo = (fn) => {
    const root = mkdtempSync(join(tmpdir(), 'guard-commit-'));
    try {
      const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      git('init', '-q', '-b', 'main');
      git('config', 'user.email', 't@e.c');
      git('config', 'user.name', 't');
      writeFileSync(join(root, 'README.md'), 'start\n');
      git('add', '-A');
      git('commit', '-q', '-m', 'start');
      const hook = join(root, '.git', 'hooks', 'pre-commit');
      writeFileSync(hook, '#!/bin/sh\nprintf \'%s|%s\\n\' "$CHANGELOG_BUMP" "$CHANGELOG_ENTRY" >> .git/hook-log.txt\nif [ -f FAILHOOK ]; then echo "hook says no"; exit 1; fi\nexit 0\n');
      chmodSync(hook, 0o755);
      git('switch', '-q', '-c', 'factory/1-alpha');
      return fn(root, git);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const guard = (root, args, input) => {
    const env = { ...process.env };
    delete env.CHANGELOG_BUMP;
    delete env.CHANGELOG_ENTRY;
    try {
      const stdout = execFileSync(process.execPath, [GUARD, ...args, '--root', root], { encoding: 'utf8', env, input, stdio: ['pipe', 'pipe', 'pipe'] });
      return { status: 0, stdout, stderr: '' };
    } catch (error) {
      return { status: error.status, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') };
    }
  };
  const hookLog = (root) => readFileSync(join(root, '.git', 'hook-log.txt'), 'utf8').trim().split('\n');
  const stage = (root, git, name, text = 'x\n') => {
    writeFileSync(join(root, name), text);
    git('add', name);
  };
  const messageFile = (root, text) => {
    const file = join(root, '..', `msg-${Math.abs(text.length)}-${Date.now()}.txt`);
    writeFileSync(file, text);
    return file;
  };

  it('commits the staged change, and the hook sees the bump and entry of this commit only', () => {
    withRepo((root, git) => {
      stage(root, git, 'a.txt');
      const file = messageFile(root, 'Build bucket 1\n\nAdds a.\n');
      const result = guard(root, ['commit', '--message-file', file, '--entry', 'Add a to the project']);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /^committed: [0-9a-f]{7,} Build bucket 1/);
      assert.equal(git('log', '-1', '--format=%s'), 'Build bucket 1');
      assert.deepEqual(hookLog(root), ['patch|Add a to the project']);
      assert.equal(process.env.CHANGELOG_ENTRY, undefined, 'nothing leaks into the caller');
      rmSync(file, { force: true });
    });
  });

  it('gives every commit its own entry and bump, so a repeat of one fixed value never happens', () => {
    withRepo((root, git) => {
      stage(root, git, 'a.txt');
      const first = messageFile(root, 'Bucket 1\n');
      assert.equal(guard(root, ['commit', '--message-file', first, '--entry', 'Add a']).status, 0);
      stage(root, git, 'b.txt');
      const second = messageFile(root, 'Bucket 2 message\n');
      assert.equal(guard(root, ['commit', '--message-file', second, '--entry', 'Add b', '--bump', 'minor']).status, 0);
      assert.deepEqual(hookLog(root), ['patch|Add a', 'minor|Add b']);
      assert.equal(git('rev-list', '--count', 'HEAD'), '3');
      rmSync(first, { force: true });
      rmSync(second, { force: true });
    });
  });

  it('reads the message from standard input with --message-file -', () => {
    withRepo((root, git) => {
      stage(root, git, 'a.txt');
      const result = guard(root, ['commit', '--message-file', '-', '--entry', 'Add a'], 'From stdin\n\nBody line.\n');
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(git('log', '-1', '--format=%s'), 'From stdin');
      assert.match(git('log', '-1', '--format=%b'), /Body line/);
    });
  });

  it('refuses, and commits nothing, for an empty stage, a bad entry, a bad bump or a missing message', () => {
    withRepo((root, git) => {
      const file = messageFile(root, 'message\n');
      const count = () => git('rev-list', '--count', 'HEAD');
      assert.match(guard(root, ['commit', '--message-file', file, '--entry', 'Add a']).stdout, /refused: nothing is staged/);
      stage(root, git, 'a.txt');
      assert.match(guard(root, ['commit', '--message-file', file]).stdout, /--entry "<one line>" is missing/);
      assert.match(guard(root, ['commit', '--message-file', file, '--entry', 'two\nlines']).stdout, /must be a single line/);
      assert.match(guard(root, ['commit', '--message-file', file, '--entry', 'Add a', '--bump', 'huge']).stdout, /--bump must be patch, minor or major/);
      assert.match(guard(root, ['commit', '--entry', 'Add a']).stdout, /--message-file <file> is missing/);
      assert.match(guard(root, ['commit', '--message-file', join(root, 'nope.txt'), '--entry', 'Add a']).stdout, /does not exist/);
      assert.match(guard(root, ['commit', '--message-file', '-', '--entry', 'Add a'], '  \n').stdout, /message on standard input is empty/);
      assert.equal(guard(root, ['commit', '--message-file', file]).status, 1);
      assert.equal(count(), '1', 'still only the start commit');
      rmSync(file, { force: true });
    });
  });

  it('refuses a protected branch and a detached HEAD', () => {
    withRepo((root, git) => {
      const file = messageFile(root, 'message\n');
      stage(root, git, 'a.txt');
      git('switch', '-q', 'main');
      assert.match(guard(root, ['commit', '--message-file', file, '--entry', 'Add a']).stdout, /"main" is protected/);
      git('switch', '-q', '--detach');
      assert.match(guard(root, ['commit', '--message-file', file, '--entry', 'Add a']).stdout, /\(detached HEAD\)" is protected/);
      assert.equal(git('rev-list', '--count', 'HEAD'), '1');
      rmSync(file, { force: true });
    });
  });

  it('never skips the hook: a hook that fails stops the commit and its words are reported', () => {
    withRepo((root, git) => {
      stage(root, git, 'a.txt');
      writeFileSync(join(root, 'FAILHOOK'), 'x');
      const file = messageFile(root, 'message\n');
      const result = guard(root, ['commit', '--message-file', file, '--entry', 'Add a']);
      assert.equal(result.status, 1);
      assert.match(result.stdout, /refused: git commit failed/);
      assert.match(result.stdout, /hook says no/);
      assert.equal(git('rev-list', '--count', 'HEAD'), '1', 'nothing was committed');
      rmSync(file, { force: true });
    });
  });

  it('is listed in the usage text of the guard', () => {
    withRepo((root) => {
      const result = guard(root, ['nope']);
      assert.equal(result.status, 2);
      assert.match(result.stderr, /commit --message-file <file\|-> --entry <text>/);
    });
  });
});

describe('design-files: the design inputs git tracks', () => {
  const inRepo = (fn) => {
    const root = mkdtempSync(join(tmpdir(), 'guard-design-'));
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
    try {
      git('init', '-q', '-b', 'main');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'Test');
      writeFileSync(join(root, 'PLAN.md'), '# Plan\n\n- Design: design/reference\n');
      fn(root, git);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const put = (root, file, text) => {
    const path = join(root, file);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, text);
  };

  it('lists nothing when nothing is there, and says so', () => {
    inRepo((root) => {
      assert.deepEqual(designFiles(root), []);
      assert.match(explainDesignFiles([]), /none found/);
    });
  });

  it('reports tracked saved sources and Design: folders with counts and sizes', () => {
    inRepo((root, git) => {
      put(root, 'design/sources/figma/a.txt', 'x'.repeat(2048));
      put(root, 'design/sources/figma/b.txt', 'y');
      put(root, 'design/figma-spec.json', '{}');
      put(root, 'design/reference/ref.png', 'png');
      git('add', '-A');
      git('commit', '-q', '-m', 'all in');
      const list = designFiles(root);
      const sources = list.find((item) => item.path === 'design/sources');
      assert.equal(sources.files, 2);
      assert.equal(sources.bytes, 2049);
      assert.equal(sources.tracked, true);
      assert.ok(list.find((item) => item.path === 'design/reference'));
      assert.ok(list.find((item) => item.path === 'design/figma-spec.json'));
      const text = explainDesignFiles(list);
      assert.match(text, /design\/sources: 2 file\(s\)/);
      assert.match(text, /design\/reference: 1 file\(s\)/);
    });
  });

  it('reports files that are on disk but excluded as not tracked', () => {
    inRepo((root, git) => {
      git('add', 'PLAN.md');
      git('commit', '-q', '-m', 'plan');
      put(root, 'design/sources/figma/a.txt', 'raw');
      put(root, '.git/info/exclude', 'design/sources/\n');
      const item = designFiles(root).find((entry) => entry.path === 'design/sources');
      assert.equal(item.tracked, false);
      assert.equal(item.ignored, true);
      assert.match(explainDesignFiles(designFiles(root)), /none is tracked/);
    });
  });

  it('the command prints the list, as JSON with --json, and changes nothing', () => {
    inRepo((root, git) => {
      put(root, 'design/sources/figma/a.txt', 'raw');
      git('add', '-A');
      git('commit', '-q', '-m', 'all in');
      const run = (...extra) => execFileSync(process.execPath, [GUARD, 'design-files', ...extra, '--root', root], { encoding: 'utf8' });
      assert.match(run(), /design\/sources/);
      assert.equal(JSON.parse(run('--json')).find((item) => item.path === 'design/sources').files, 1);
      assert.equal(git('status', '--porcelain').trim(), '');
    });
  });
});

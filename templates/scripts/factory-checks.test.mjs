// The factory finds a project's checks itself and runs them, whatever PLAN.md says. Run: node --test factory-checks.test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { projectChecks, recordBaseline } from './factory-guard.mjs';
import { allowChecks } from './factory-run.mjs';
import { git, makeProject } from '../../test-support/factory-run-fixtures.mjs';

const folders = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function folderWith(files) {
  const root = mkdtempSync(join(tmpdir(), 'factory-checks-'));
  folders.push(root);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
  return root;
}

const agents = (...lines) => `## Commands\n\n\`\`\`\n${lines.join('\n')}\n\`\`\`\n`;

describe('projectChecks', () => {
  it('adds the build and check scripts AGENTS.md leaves out, with the package manager of the lock file', () => {
    const root = folderWith({
      'package.json': JSON.stringify({ scripts: { lint: 'eslint .', test: 'vitest run', build: 'tsc -b', 'check:tarballs': 'node pack.mjs', 'check:fix': 'eslint --fix .', dev: 'vite' } }),
      'pnpm-lock.yaml': '',
    });
    assert.deepEqual(projectChecks(root, agents('pnpm lint   # lint', 'pnpm test   # test')), [
      { name: 'lint', command: 'pnpm lint' },
      { name: 'test', command: 'pnpm test' },
      { name: 'build', command: 'pnpm run build' },
      { name: 'check:tarballs', command: 'pnpm run check:tarballs' },
    ]);
  });

  it('does not run a check twice when AGENTS.md already names the script', () => {
    const root = folderWith({ 'package.json': JSON.stringify({ scripts: { 'check:types': 'tsc' } }) });
    assert.deepEqual(projectChecks(root, agents('npm run check:types   # typecheck')), [{ name: 'typecheck', command: 'npm run check:types' }]);
  });

  it('leaves out the placeholder test script of a new package', () => {
    const root = folderWith({ 'package.json': JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) });
    assert.deepEqual(projectChecks(root, ''), []);
  });

  it('takes only AGENTS.md in a project without package.json', () => {
    assert.deepEqual(projectChecks(folderWith({}), agents('dotnet build', 'dotnet test')), [
      { name: 'build', command: 'dotnet build' },
      { name: 'test', command: 'dotnet test' },
    ]);
  });
});

describe('a command that does not exist', () => {
  it('is told apart from a check that fails', () => {
    const root = folderWith({ 'AGENTS.md': agents('missing-tool   # lint', 'npm test   # test') });
    const run = (command) => (command === 'npm test' ? { status: 1, stdout: '2 tests failed\n' } : { status: 127, stderr: 'missing-tool: command not found\n' });
    const { commands } = recordBaseline(root, { run });
    assert.equal(commands.lint.cannotRun, true);
    assert.equal(commands.test.cannotRun, undefined);
  });

  it('stops the run before any worker starts', async () => {
    const project = makeProject({ names: ['Alpha'] });
    writeFileSync(join(project.root, 'AGENTS.md'), agents('no-such-tool-here   # lint', 'node check.mjs   # test'));
    git(project.root, 'commit', '-q', '-am', 'a broken command');
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.match(result.reason, /cannot run: `no-such-tool-here`/);
    assert.equal(project.calls().length, 0);
  });
});

describe('the checks of a bucket', () => {
  it('include a build script that neither AGENTS.md nor the plan names', async () => {
    const project = makeProject({ names: ['Alpha'] });
    writeFileSync(join(project.root, 'package.json'), JSON.stringify({ scripts: { build: 'node check.mjs' } }));
    git(project.root, 'add', 'package.json');
    git(project.root, 'commit', '-q', '-m', 'a build script');
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
    assert.match(readFileSync(join(project.root, '.claude', 'factory', 'evidence', '1.md'), 'utf8'), /## build: passes/);
  });

  it('include a "Verify by" command added to the plan while the bucket was built', async () => {
    const project = makeProject({ names: ['Alpha'] });
    const plan = readFileSync(join(project.root, 'PLAN.md'), 'utf8').replace('- TDD: no', '- TDD: no\n- Verify by: `node check.mjs --again`');
    project.setScenario({ '1:builder': { writes: { '1.txt': 'built', 'PLAN.md': plan } } });
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
    assert.match(readFileSync(join(project.root, '.claude', 'factory', 'evidence', '1.md'), 'utf8'), /verify by: node check\.mjs --again: passes/);
  });
});

describe('allowChecks', () => {
  it('lets a Claude worker run the checks, in both ways a package manager is called', () => {
    const [, , value] = allowChecks(['claude', '--allowedTools', 'Read'], ['pnpm run build']);
    assert.equal(value, 'Read Bash(pnpm run build) Bash(pnpm run build *) Bash(pnpm build) Bash(pnpm build *)');
  });

  it('leaves a command without an allowed list alone', () => {
    assert.deepEqual(allowChecks(['claude', '-p'], ['npm test']), ['claude', '-p']);
  });
});

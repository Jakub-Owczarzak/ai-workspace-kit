import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectStack, formatStack } from './stack-versions.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'stack-versions.mjs');
const roots = [];
afterEach(() => { while (roots.length) rmSync(roots.pop(), { recursive: true, force: true }); });

function project(files) {
  const root = mkdtempSync(join(tmpdir(), 'wk-stack-'));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return root;
}
const stackOf = (result, manifest) => result.stacks.find((stack) => stack.manifest === manifest);
const dependency = (stack, name) => stack.dependencies.find((one) => one.name === name);

describe('the versions a project states', () => {
  it('reads a JavaScript project: what is declared, what is installed, and the runtime it names', () => {
    const root = project({
      'web/package.json': { engines: { node: '>=20' }, dependencies: { react: '^19.0.0' }, devDependencies: { typescript: '~5.9.2', unbuilt: '^1.0.0' } },
      'node_modules/react/package.json': { version: '19.1.4' },
      'web/node_modules/typescript/package.json': { version: '5.9.3' },
    });
    const stack = stackOf(detectStack(root), 'web/package.json');
    assert.equal(stack.language.stated, 'node >=20, typescript ~5.9.2');
    assert.deepEqual(dependency(stack, 'react'), { name: 'react', declared: '^19.0.0', installed: '19.1.4' });
    assert.equal(dependency(stack, 'typescript').installed, '5.9.3');
    assert.equal(dependency(stack, 'unbuilt').installed, null);
  });

  it('reads Python from pyproject.toml and its lockfile, and from requirements.txt', () => {
    const root = project({
      'pyproject.toml': '[project]\nname = "api"\nrequires-python = ">=3.12"\ndependencies = [\n  "fastapi>=0.115",\n  "uvicorn[standard]",\n]\n',
      'uv.lock': '[[package]]\nname = "fastapi"\nversion = "0.115.6"\n',
      'jobs/requirements.txt': '# tools\nrequests==2.32.3\n-r other.txt\n',
    });
    const result = detectStack(root);
    const api = stackOf(result, 'pyproject.toml');
    assert.equal(api.language.stated, '>=3.12');
    assert.deepEqual(dependency(api, 'fastapi'), { name: 'fastapi', declared: '>=0.115', installed: '0.115.6' });
    assert.deepEqual(dependency(api, 'uvicorn'), { name: 'uvicorn', declared: null, installed: null });
    const jobs = stackOf(result, 'jobs/requirements.txt');
    assert.equal(jobs.language.stated, null);
    assert.deepEqual(jobs.dependencies.map((one) => [one.name, one.declared]), [['requests', '==2.32.3']]);
  });

  it('reads .NET project files with their lock, and go.mod', () => {
    const root = project({
      'Api/Api.csproj': '<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework><LangVersion>12</LangVersion></PropertyGroup><ItemGroup><PackageReference Include="Serilog" Version="4.0.0" /><PackageReference Include="Central" /></ItemGroup></Project>',
      'Api/packages.lock.json': { dependencies: { 'net8.0': { Serilog: { resolved: '4.0.2' } } } },
      'svc/go.mod': 'module x/svc\n\ngo 1.23\n\nrequire (\n\tgithub.com/go-chi/chi/v5 v5.1.0\n)\nrequire golang.org/x/sync v0.8.0 // indirect\n',
    });
    const result = detectStack(root);
    const api = stackOf(result, 'Api/Api.csproj');
    assert.equal(api.language.stated, 'net8.0, C# 12');
    assert.deepEqual(dependency(api, 'Serilog'), { name: 'Serilog', declared: '4.0.0', installed: '4.0.2' });
    assert.equal(dependency(api, 'Central').declared, null);
    const svc = stackOf(result, 'svc/go.mod');
    assert.equal(svc.language.stated, 'go 1.23');
    assert.deepEqual(svc.dependencies.map((one) => one.name), ['github.com/go-chi/chi/v5', 'golang.org/x/sync']);
  });

  it('works for any other stack: names the manifests it cannot read and the languages with no manifest at all', () => {
    const root = project({ 'Cargo.toml': '[package]\n', 'src/main.rs': 'fn main() {}', 'tools/build.lua': 'print(1)', 'scripts/a.rb': 'puts 1', 'node_modules/x/index.py': '', '.venv/y.go': '' });
    const result = detectStack(root);
    assert.deepEqual(result.stacks, []);
    assert.deepEqual(result.otherManifests, ['Cargo.toml']);
    assert.deepEqual(result.withoutManifest.map((one) => one.extension).sort(), ['.lua', '.rb']);
  });

  it('says in its report what must be looked up', () => {
    const report = formatStack(detectStack(project({ 'jobs/requirements.txt': 'requests\n', 'a.rb': '' })));
    assert.match(report, /jobs\/requirements\.txt[\s\S]*language version: not stated, look it up/);
    assert.match(report, /requests[^\n]*not stated/);
    assert.match(report, /\.rb[\s\S]*look it up/);
    assert.match(formatStack(detectStack(project({ 'notes.md': '' }))), /nothing recognised/i);
  });

  it('runs as a command, as text or JSON, and does not fail on a broken manifest', () => {
    const root = project({ 'package.json': '{ broken', 'go.mod': 'module a\n\ngo 1.22\n' });
    const run = (...args) => spawnSync(process.execPath, [SCRIPT, '--root', root, ...args], { encoding: 'utf8' });
    assert.equal(run().status, 0);
    assert.match(run().stdout, /package\.json[^\n]*could not be read/);
    assert.equal(JSON.parse(run('--json').stdout).stacks[0].manifest, 'go.mod');
  });
});

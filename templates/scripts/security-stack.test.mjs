// Run: node --test templates/scripts/security-stack.test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { detectStack } from './security-stack.mjs';

function withProject(files, run) {
  const root = mkdtempSync(join(tmpdir(), 'wk-stack-'));
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), typeof content === 'string' ? content : JSON.stringify(content));
    }
    return run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const APP = { dependencies: { lodash: '4.17.21' } };

test('an npm project: language, package manager and lockfile', () => {
  withProject({ 'package.json': APP, 'package-lock.json': '{}', 'src/app.ts': '' }, (root) => {
    const stack = detectStack(root);
    assert.deepEqual(stack.languages, ['javascript']);
    assert.deepEqual(stack.packageManagers, ['npm']);
    assert.deepEqual(stack.lockfiles, [{ path: 'package-lock.json', format: 'package-lock.json', manager: 'npm' }]);
    assert.deepEqual(stack.unlocked, []);
    assert.equal(stack.hasManifest, true);
  });
});

test('a pnpm monorepo: the root lockfile covers the packages below it', () => {
  withProject(
    { 'package.json': APP, 'pnpm-lock.yaml': '', 'apps/web/package.json': APP, 'packages/ui/package.json': APP },
    (root) => {
      const stack = detectStack(root);
      assert.deepEqual(stack.packageManagers, ['pnpm']);
      assert.deepEqual(stack.unlocked, []);
    },
  );
});

test('a package beside a locked one, not below it, is reported as unlocked', () => {
  withProject({ 'web/package.json': APP, 'web/yarn.lock': '', 'api/package.json': APP }, (root) => {
    assert.deepEqual(detectStack(root).unlocked, ['api/package.json']);
  });
});

test('a package.json without dependencies needs no lockfile', () => {
  withProject({ 'package.json': { name: 'x', scripts: { test: 'node --test' } }, 'a.mjs': '' }, (root) => {
    const stack = detectStack(root);
    assert.deepEqual(stack.unlocked, []);
    assert.equal(stack.hasManifest, true);
  });
});

test('a package.json that cannot be parsed counts as unlocked, not as empty', () => {
  withProject({ 'package.json': '{ broken' }, (root) => {
    assert.deepEqual(detectStack(root).unlocked, ['package.json']);
  });
});

test('Python: a lockfile, and requirements files under other names', () => {
  withProject({ 'pyproject.toml': '[project]\ndependencies = ["flask"]\n', 'uv.lock': '', 'main.py': '' }, (root) => {
    const stack = detectStack(root);
    assert.deepEqual(stack.languages, ['python']);
    assert.deepEqual(stack.packageManagers, ['uv']);
    assert.deepEqual(stack.unlocked, []);
  });
  withProject({ 'requirements-dev.txt': 'flask==2.0.0\n' }, (root) => {
    assert.deepEqual(detectStack(root).lockfiles, [
      { path: 'requirements-dev.txt', format: 'requirements.txt', manager: 'pip' },
    ]);
  });
});

test('Python: a pyproject with dependencies and no lockfile is unlocked; a tool-only one is not', () => {
  withProject({ 'pyproject.toml': '[project]\nname = "x"\ndependencies = ["flask"]\n' }, (root) => {
    assert.deepEqual(detectStack(root).unlocked, ['pyproject.toml']);
  });
  withProject({ 'pyproject.toml': '[tool.ruff]\nline-length = 100\n' }, (root) => {
    assert.deepEqual(detectStack(root).unlocked, []);
  });
});

test('C#: a project with packages needs packages.lock.json beside it', () => {
  const project = '<Project><ItemGroup><PackageReference Include="Newtonsoft.Json" Version="12.0.1" /></ItemGroup></Project>';
  withProject({ 'Api/Api.csproj': project, 'Api/Program.cs': '' }, (root) => {
    const stack = detectStack(root);
    assert.deepEqual(stack.languages, ['csharp']);
    assert.deepEqual(stack.unlocked, ['Api/Api.csproj']);
  });
  withProject({ 'Api/Api.csproj': project, 'Api/packages.lock.json': '{}' }, (root) => {
    const stack = detectStack(root);
    assert.deepEqual(stack.unlocked, []);
    assert.deepEqual(stack.packageManagers, ['nuget']);
  });
});

test('GitHub workflows are listed', () => {
  withProject({ '.github/workflows/ci.yml': '', '.github/workflows/release.yaml': '', '.github/dependabot.yml': '' }, (root) => {
    assert.deepEqual(detectStack(root).workflows, ['.github/workflows/ci.yml', '.github/workflows/release.yaml']);
  });
});

test('an empty project has nothing, and says that no manifest was found', () => {
  withProject({}, (root) => {
    assert.deepEqual(detectStack(root), {
      languages: [],
      packageManagers: [],
      lockfiles: [],
      unlocked: [],
      workflows: [],
      hasManifest: false,
    });
  });
});

test('installed packages are never read as part of the project', () => {
  withProject({ 'node_modules/x/package.json': APP, 'node_modules/x/yarn.lock': '' }, (root) => {
    assert.equal(detectStack(root).hasManifest, false);
  });
});

test('in a git repository, ignored files are left out and untracked ones are kept', () => {
  withProject({ '.gitignore': 'vendor-copy/\n', 'vendor-copy/yarn.lock': '', 'package-lock.json': '{}' }, (root) => {
    execFileSync('git', ['init', '-q'], { cwd: root });
    assert.deepEqual(detectStack(root).lockfiles.map((lockfile) => lockfile.path), ['package-lock.json']);
  });
});

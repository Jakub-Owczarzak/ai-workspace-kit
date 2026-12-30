// Installs exactly what the project's lockfiles say. It never adds or upgrades a package.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

// One list per ecosystem: the first lockfile (or project file) found in the folder says what to run. A project with
// two stacks gets both. A requirements.txt is not here: installing from it writes into whatever Python is active.
const DEPENDENCY_LOCKS = [
  [
    ['package-lock.json', 'npm', ['ci']],
    ['pnpm-lock.yaml', 'pnpm', ['install', '--frozen-lockfile']],
    ['yarn.lock', 'yarn', ['install', '--frozen-lockfile']],
    ['bun.lock', 'bun', ['install', '--frozen-lockfile']],
    ['bun.lockb', 'bun', ['install', '--frozen-lockfile']],
  ],
  [
    ['uv.lock', 'uv', ['sync', '--frozen']],
    ['poetry.lock', 'poetry', ['install', '--no-interaction']],
    ['Pipfile.lock', 'pipenv', ['sync']],
  ],
  [
    ['packages.lock.json', 'dotnet', ['restore', '--locked-mode']],
    [/\.(?:slnx?|csproj|fsproj)$/, 'dotnet', ['restore']],
  ],
  [['go.sum', 'go', ['mod', 'download']]],
];

/** Puts back what the lockfiles say (never adds or upgrades a package). `run` is injectable. Returns { ok, note }. */
export function restoreDependencies(root, { run = spawnSync } = {}) {
  const present = readdirSync(root);
  const found = DEPENDENCY_LOCKS.flatMap((stack) => {
    for (const [wanted, program, args] of stack) {
      const file = present.find((name) => (typeof wanted === 'string' ? name === wanted : wanted.test(name)));
      if (file) return [{ file, program, args }];
    }
    return [];
  });
  if (!found.length) {
    return { ok: false, note: present.includes('requirements.txt') ? 'the project has only a requirements.txt, and installing from it could change a Python environment outside the project; install it yourself' : 'the project has no lockfile to restore the dependencies from' };
  }
  for (const { program, args } of found) {
    const result = run(program, args, { cwd: root, encoding: 'utf8', shell: process.platform === 'win32', timeout: 15 * 60_000, windowsHide: true });
    if (result.status !== 0) {
      const tail = String(result.stderr ?? '').trim().split(/\r?\n/).slice(-2).join(' ').slice(0, 200);
      return { ok: false, note: `${program} ${args.join(' ')} failed (exit ${result.status ?? 'none'})${tail ? `: ${tail}` : ''}` };
    }
  }
  return { ok: true, note: `the dependencies were restored from ${found.map(({ file, program, args }) => `${file} (${program} ${args.join(' ')})`).join(' and ')}.` };
}

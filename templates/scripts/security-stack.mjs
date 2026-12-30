// Finds what a security scan can look at in a project: languages, package managers, lockfiles and GitHub workflows.
// It reads files only. In a git repository it sees tracked and untracked files, and leaves ignored ones out.
//
// `unlocked` lists manifests that declare packages but have no lockfile. Their installed versions are unknown, so a
// scan has to report them as not checked.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';

const SKIPPED_FOLDERS = new Set(['node_modules', '.git', '.venv', 'venv', 'bin', 'obj', 'dist', 'build', 'target']);

// Lockfile name -> package manager. Every name here is one that OSV-Scanner can read.
const LOCKFILES = {
  'package-lock.json': 'npm',
  'pnpm-lock.yaml': 'pnpm',
  'yarn.lock': 'yarn',
  'bun.lock': 'bun',
  'uv.lock': 'uv',
  'poetry.lock': 'poetry',
  'Pipfile.lock': 'pipenv',
  'pdm.lock': 'pdm',
  'pylock.toml': 'pip',
  'packages.lock.json': 'nuget',
  'packages.config': 'nuget',
  'go.mod': 'go',
  'Cargo.lock': 'cargo',
  'Gemfile.lock': 'bundler',
  'composer.lock': 'composer',
};

const REQUIREMENTS = /^requirements([-_.][\w.-]+)?\.txt$/;

const JS_MANAGERS = ['npm', 'pnpm', 'yarn', 'bun'];
const PYTHON_MANAGERS = ['uv', 'poetry', 'pipenv', 'pdm', 'pip'];

const LANGUAGES = [
  ['javascript', /\.(?:[cm]?[jt]s|[jt]sx)$/],
  ['python', /\.py$/],
  ['csharp', /\.cs$/],
];

const MANIFESTS = [
  { matches: (name) => name === 'package.json', declares: packageJsonDeclares, managers: JS_MANAGERS, inherits: true },
  { matches: (name) => name === 'pyproject.toml', declares: pyprojectDeclares, managers: PYTHON_MANAGERS, inherits: true },
  { matches: (name) => name === 'Pipfile', declares: () => true, managers: PYTHON_MANAGERS, inherits: false },
  // NuGet writes one lockfile per project, so a lockfile in a folder above does not cover it.
  { matches: (name) => name.endsWith('.csproj'), declares: csprojDeclares, managers: ['nuget'], inherits: false },
  { matches: (name) => name === 'Cargo.toml', declares: () => true, managers: ['cargo'], inherits: true },
];

function packageJsonDeclares(text) {
  try {
    const manifest = JSON.parse(text);
    return ['dependencies', 'devDependencies', 'optionalDependencies'].some(
      (field) => Object.keys(manifest[field] ?? {}).length > 0,
    );
  } catch {
    // Its packages are unknown, so it must not pass as a project without any.
    return true;
  }
}

function pyprojectDeclares(text) {
  return /^\s*dependencies\s*=\s*\[\s*[^\]\s]/m.test(text) || /^\[tool\.poetry\.(?:group\.[^\]]+\.)?dependencies\]/m.test(text);
}

function csprojDeclares(text) {
  return /<PackageReference\b/.test(text);
}

function filesFromGit(root) {
  try {
    const output = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    // A tracked file that was deleted in the working tree is still listed.
    return output.split('\0').filter((path) => path && existsSync(join(root, path)));
  } catch {
    return null;
  }
}

function filesFromDisk(root, folder = '') {
  return readdirSync(join(root, folder), { withFileTypes: true }).flatMap((entry) => {
    const path = posix.join(folder, entry.name);
    if (entry.isDirectory()) return SKIPPED_FOLDERS.has(entry.name) ? [] : filesFromDisk(root, path);
    return entry.isFile() ? [path] : [];
  });
}

function projectFiles(root) {
  const files = filesFromGit(root) ?? filesFromDisk(root);
  return files.filter((path) => !path.split('/').includes('node_modules')).sort();
}

function lockfileFor(path) {
  const name = posix.basename(path);
  if (Object.hasOwn(LOCKFILES, name)) return { path, format: name, manager: LOCKFILES[name] };
  if (REQUIREMENTS.test(name)) return { path, format: 'requirements.txt', manager: 'pip' };
  return null;
}

function covers(lockfile, manifestPath, { managers, inherits }) {
  if (!managers.includes(lockfile.manager)) return false;
  const lockFolder = posix.dirname(lockfile.path);
  const manifestFolder = posix.dirname(manifestPath);
  if (lockFolder === manifestFolder) return true;
  return inherits && (lockFolder === '.' || manifestFolder.startsWith(`${lockFolder}/`));
}

export function detectStack(root) {
  const files = projectFiles(root);
  const lockfiles = files.map(lockfileFor).filter(Boolean);
  const manifests = files.flatMap((path) => {
    const kind = MANIFESTS.find((candidate) => candidate.matches(posix.basename(path)));
    return kind ? [{ path, kind }] : [];
  });

  return {
    languages: LANGUAGES.filter(([, pattern]) => files.some((path) => pattern.test(path))).map(([name]) => name),
    packageManagers: [...new Set(lockfiles.map((lockfile) => lockfile.manager))].sort(),
    lockfiles,
    unlocked: manifests
      .filter(({ path, kind }) => !lockfiles.some((lockfile) => covers(lockfile, path, kind)))
      .filter(({ path, kind }) => kind.declares(readFileSync(join(root, path), 'utf8')))
      .map(({ path }) => path),
    workflows: files.filter((path) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path)),
    hasManifest: manifests.length > 0 || lockfiles.length > 0,
  };
}

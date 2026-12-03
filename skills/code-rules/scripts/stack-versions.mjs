#!/usr/bin/env node
// Which languages and versions a project states, for the code-rules skill. It reads JavaScript, Python, .NET and Go
// manifests itself; for everything else it names what it found, so that nothing is taken for absent. Read only.
//
//   node stack-versions.mjs [--root <dir>] [--json]

import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_DEPTH = 5;
const LISTED_DEPENDENCIES = 60;
const SKIPPED_FOLDERS = new Set(['node_modules', 'bin', 'obj', 'dist', 'build', 'out', 'vendor', 'target', 'venv', '__pycache__', 'coverage', 'Pods']);
const OTHER_MANIFESTS = new Set(['Cargo.toml', 'Gemfile', 'composer.json', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'pubspec.yaml', 'Package.swift', 'mix.exs', 'deno.json', 'CMakeLists.txt', 'build.sbt']);
// Extension to the manifests that would state its version.
const SOURCE_MANIFESTS = {
  '.js': ['package.json', 'deno.json'], '.jsx': ['package.json'], '.ts': ['package.json', 'deno.json'], '.tsx': ['package.json'],
  '.py': ['pyproject.toml', 'requirements.txt'], '.cs': ['.csproj'], '.fs': ['.fsproj'], '.go': ['go.mod'], '.rs': ['Cargo.toml'],
  '.rb': ['Gemfile'], '.php': ['composer.json'], '.java': ['pom.xml', 'build.gradle', 'build.gradle.kts'], '.kt': ['build.gradle', 'build.gradle.kts', 'pom.xml'],
  '.swift': ['Package.swift'], '.dart': ['pubspec.yaml'], '.ex': ['mix.exs'], '.scala': ['build.sbt'], '.c': ['CMakeLists.txt'], '.cpp': ['CMakeLists.txt'],
  '.lua': [], '.r': [], '.jl': [], '.zig': [], '.sh': [], '.ps1': [], '.sql': [],
};

const read = (file) => readFileSync(file, 'utf8').replace(/^﻿/, '');
const entry = (name, declared, installed = null) => ({ name, declared: declared || null, installed });
const stated = (parts) => parts.filter(Boolean).join(', ') || null;

function installedPackage(root, folder, name) {
  for (let at = folder; ; at = dirname(at)) {
    const file = join(at, 'node_modules', name, 'package.json');
    if (existsSync(file)) return JSON.parse(read(file)).version ?? null;
    if (at === root || at === dirname(at)) return null;
  }
}

function javascript(root, file) {
  const manifest = JSON.parse(read(file));
  const all = { ...manifest.dependencies, ...manifest.devDependencies };
  return {
    language: { name: 'JavaScript or TypeScript', stated: stated([manifest.engines?.node && `node ${manifest.engines.node}`, all.typescript && `typescript ${all.typescript}`]) },
    dependencies: Object.entries(all).map(([name, declared]) => entry(name, declared, installedPackage(root, dirname(file), name))),
  };
}

/** `[[package]]` blocks of uv.lock and poetry.lock. */
function lockedPython(folder) {
  const versions = new Map();
  for (const lock of ['uv.lock', 'poetry.lock']) {
    const file = join(folder, lock);
    if (!existsSync(file)) continue;
    for (const match of read(file).matchAll(/^\[\[package\]\]\s*\nname = "([^"]+)"\s*\nversion = "([^"]+)"/gm)) versions.set(match[1].toLowerCase(), match[2]);
  }
  return versions;
}

const requirement = (text) => text.match(/^\s*([A-Za-z0-9_.-]+)(?:\[[^\]]*\])?\s*([<>=!~^][^;#]*)?/);

function pythonVersionFile(folder) {
  const file = join(folder, '.python-version');
  return existsSync(file) ? read(file).trim() : null;
}

function pyproject(root, file) {
  const text = read(file);
  const locked = lockedPython(dirname(file));
  const add = (name, declared) => entry(name, declared?.trim(), locked.get(name.toLowerCase()) ?? null);
  const listedText = text.match(/^dependencies\s*=\s*\[([\s\S]*?)^\s*\]|^dependencies\s*=\s*\[(.*)\]\s*$/m);
  const listed = [...(listedText?.[1] ?? listedText?.[2] ?? '').matchAll(/["']([^"'\n]+)["']/g)].map((match) => requirement(match[1])).filter(Boolean).map((match) => add(match[1], match[2]));
  const poetry = [...(text.match(/^\[tool\.poetry\.dependencies\]\s*\n([\s\S]*?)(?=^\[|(?![\s\S]))/m)?.[1] ?? '').matchAll(/^([A-Za-z0-9_.-]+)\s*=\s*(?:"([^"]*)"|\{[^}]*?version\s*=\s*"([^"]*)")?/gm)]
    .map((match) => [match[1], match[2] ?? match[3]]);
  const python = poetry.find(([name]) => name === 'python')?.[1];
  return {
    language: { name: 'Python', stated: text.match(/^requires-python\s*=\s*["']([^"']+)["']/m)?.[1] ?? python ?? pythonVersionFile(dirname(file)) },
    dependencies: [...listed, ...poetry.filter(([name]) => name !== 'python').map(([name, declared]) => add(name, declared))],
  };
}

function requirements(root, file) {
  const lines = read(file).split(/\r?\n/).filter((line) => line.trim() && !/^\s*[#-]/.test(line));
  return {
    language: { name: 'Python', stated: pythonVersionFile(dirname(file)) },
    dependencies: lines.map(requirement).filter(Boolean).map((match) => entry(match[1], match[2]?.trim())),
  };
}

function dotnet(root, file) {
  const text = read(file);
  const lockFile = join(dirname(file), 'packages.lock.json');
  const locked = existsSync(lockFile) ? Object.assign({}, ...Object.values(JSON.parse(read(lockFile)).dependencies ?? {})) : {};
  const language = text.match(/<LangVersion>([^<]+)</)?.[1];
  return {
    language: { name: extname(file) === '.fsproj' ? 'F#' : 'C#', stated: stated([text.match(/<TargetFrameworks?>([^<]+)</)?.[1], language && `C# ${language}`]) },
    dependencies: [...text.matchAll(/<PackageReference\s+Include="([^"]+)"(?:[^>]*?\sVersion="([^"]+)")?/g)].map((match) => entry(match[1], match[2], locked[match[1]]?.resolved ?? null)),
  };
}

function go(root, file) {
  const text = read(file);
  const blocks = [...text.matchAll(/^require\s*\(([\s\S]*?)^\)/gm)].map((match) => match[1]).join('\n');
  const singles = [...text.matchAll(/^require\s+(?!\()(.+)$/gm)].map((match) => match[1]).join('\n');
  const version = text.match(/^go\s+([\d.]+)/m)?.[1];
  return {
    language: { name: 'Go', stated: version ? `go ${version}` : null },
    dependencies: [...`${blocks}\n${singles}`.matchAll(/^\s*(\S+)\s+(v\S+)/gm)].map((match) => entry(match[1], match[2], match[2])),
  };
}

function readerFor(name) {
  if (name === 'package.json') return javascript;
  if (name === 'pyproject.toml') return pyproject;
  if (name === 'requirements.txt') return requirements;
  if (name === 'go.mod') return go;
  return /\.(?:cs|fs)proj$/.test(name) ? dotnet : null;
}

function walk(folder, depth, files) {
  for (const item of readdirSync(folder, { withFileTypes: true })) {
    if (item.isDirectory()) {
      if (depth < MAX_DEPTH && !item.name.startsWith('.') && !SKIPPED_FOLDERS.has(item.name)) walk(join(folder, item.name), depth + 1, files);
    } else files.push(join(folder, item.name));
  }
  return files;
}

export function detectStack(root) {
  const top = resolve(root);
  const files = walk(top, 0, []);
  const shown = (file) => relative(top, file).replaceAll('\\', '/');
  const stacks = [];
  const otherManifests = [];
  const unreadable = [];
  const present = new Set();
  for (const file of files) {
    const name = basename(file);
    const reader = readerFor(name);
    if (reader || OTHER_MANIFESTS.has(name)) present.add(/\.(?:cs|fs)proj$/.test(name) ? extname(name) : name);
    if (reader) {
      try {
        stacks.push({ manifest: shown(file), ...reader(top, file) });
      } catch (error) {
        unreadable.push({ manifest: shown(file), reason: error.message });
      }
    } else if (OTHER_MANIFESTS.has(name)) otherManifests.push(shown(file));
  }
  const counts = new Map();
  for (const file of files) {
    const extension = extname(file).toLowerCase();
    if (SOURCE_MANIFESTS[extension] && !SOURCE_MANIFESTS[extension].some((manifest) => present.has(manifest))) counts.set(extension, (counts.get(extension) ?? 0) + 1);
  }
  return {
    stacks: stacks.sort((a, b) => a.manifest.localeCompare(b.manifest)),
    otherManifests: otherManifests.sort(),
    unreadable,
    withoutManifest: [...counts].map(([extension, count]) => ({ extension, files: count })),
  };
}

const versionsOf = ({ declared, installed }) => [declared ? `declared ${declared}` : 'version not stated', installed && `installed ${installed}`].filter(Boolean).join(', ');

export function formatStack({ stacks, otherManifests, unreadable, withoutManifest }) {
  const lines = [];
  for (const stack of stacks) {
    lines.push(`## ${stack.manifest} (${stack.language.name})`, `- language version: ${stack.language.stated ?? 'not stated, look it up'}`);
    lines.push(...stack.dependencies.slice(0, LISTED_DEPENDENCIES).map((one) => `- ${one.name}: ${versionsOf(one)}`));
    if (stack.dependencies.length > LISTED_DEPENDENCIES) lines.push(`- and ${stack.dependencies.length - LISTED_DEPENDENCIES} more (--json lists all)`);
    lines.push('');
  }
  if (otherManifests.length) lines.push('## Manifests this script does not read: read them yourself', ...otherManifests.map((file) => `- ${file}`), '');
  if (unreadable.length) lines.push('## Broken', ...unreadable.map((one) => `- ${one.manifest} could not be read: ${one.reason}`), '');
  if (withoutManifest.length) lines.push('## Source files with no manifest that states their version: look it up', ...withoutManifest.map((one) => `- ${one.extension}: ${one.files} file(s), version not stated: look it up`), '');
  return lines.length ? lines.join('\n') : 'Nothing recognised: find the languages of this project yourself.\n';
}

function main(argv) {
  const at = argv.indexOf('--root');
  const result = detectStack(at === -1 ? process.cwd() : argv[at + 1]);
  process.stdout.write(argv.includes('--json') ? `${JSON.stringify(result, null, 2)}\n` : formatStack(result));
}

const invoked = () => {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
};
if (process.argv[1] && invoked()) main(process.argv.slice(2));

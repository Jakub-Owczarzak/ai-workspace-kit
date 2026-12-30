// Downloads the security scanners the kit uses, at a pinned version, into one cache folder in the user's home.
// A file is used only when its SHA-256 equals the value written here. The cached copy is checked before every use too,
// so a changed file is never run. To move to a new version, change the version and all its checksums together.
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { extractFile } from './security-archive.mjs';

const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;
// Projects on different kit versions share this cache, so another version may still be in use elsewhere.
const UNUSED_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

// An asset with `program` is an archive: `sha256` is the archive's, `program.sha256` that of the file taken out of it, and
// `program.libraries` names the files it needs beside it, each with its own checksum.
export const TOOLS = {
  osvScanner: {
    name: 'osv-scanner',
    version: '2.8.1',
    url: (file) => `https://github.com/google/osv-scanner/releases/download/v2.8.1/${file}`,
    assets: {
      'win32-x64': {
        file: 'osv-scanner_windows_amd64.exe',
        sha256: 'aa70d283726977941ff7a0f227601f763b359b68d81f24e8514e7fe7b90809af',
      },
      'win32-arm64': {
        file: 'osv-scanner_windows_arm64.exe',
        sha256: 'b69ad6146847a06e01047dd1f67512745fd725289b67394235608943f6a087d9',
      },
      'darwin-x64': {
        file: 'osv-scanner_darwin_amd64',
        sha256: 'a4c9f489224ef5e0696fb7bb4d85bacdf24b668107af0c072f91298d68662c45',
      },
      'darwin-arm64': {
        file: 'osv-scanner_darwin_arm64',
        sha256: '93c32a5854767fe0d99a5065ee082d9d9f62a20499b3dae2d0d7d21e62d84fe5',
      },
      'linux-x64': {
        file: 'osv-scanner_linux_amd64',
        sha256: '57f5f728d1d2e5fe74c38e9e900d3ce707316b206360cfc3a798eb997d183b1f',
      },
      'linux-arm64': {
        file: 'osv-scanner_linux_arm64',
        sha256: '883a9bd165b837e92a745ec87d7a307d663420009f553d1a78415a399a7d63fc',
      },
    },
  },
  gitleaks: {
    name: 'gitleaks',
    version: '8.30.1',
    url: (file) => `https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/${file}`,
    assets: {
      'win32-x64': {
        file: 'gitleaks_8.30.1_windows_x64.zip',
        sha256: 'd29144deff3a68aa93ced33dddf84b7fdc26070add4aa0f4513094c8332afc4e',
        program: { name: 'gitleaks.exe', sha256: '17157e2ee8b76fc8b1d8bee607a250e34b8a8023c8bc81822d4b5ee4d78fcb7c' },
      },
      'win32-arm64': {
        file: 'gitleaks_8.30.1_windows_arm64.zip',
        sha256: 'b95f5e4f5c425cedca7ee203d9afd29597e692c4924a12ed42f970537c72cc0f',
        program: { name: 'gitleaks.exe', sha256: '200df852fdecbedb19a33960657333cba5e231740bc8968972b507b50f93b194' },
      },
      'darwin-x64': {
        file: 'gitleaks_8.30.1_darwin_x64.tar.gz',
        sha256: 'dfe101a4db2255fc85120ac7f3d25e4342c3c20cf749f2c20a18081af1952709',
        program: { name: 'gitleaks', sha256: 'cee01fea7173f1b779dff188e1c26ecbcb4027d394acc573b23aaf0be260e291' },
      },
      'darwin-arm64': {
        file: 'gitleaks_8.30.1_darwin_arm64.tar.gz',
        sha256: 'b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5',
        program: { name: 'gitleaks', sha256: 'ba52fb1bfabbcde42f032afad3d6e0b19dff8ed105229a16e7caa338bbc0e84f' },
      },
      'linux-x64': {
        file: 'gitleaks_8.30.1_linux_x64.tar.gz',
        sha256: '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb',
        program: { name: 'gitleaks', sha256: '88f91962aa2f93ac6ab281d553b9e125f5197bbbce38f9f2437f7299c32e5509' },
      },
      'linux-arm64': {
        file: 'gitleaks_8.30.1_linux_arm64.tar.gz',
        sha256: 'e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080',
        program: { name: 'gitleaks', sha256: '00e91bbe655bd7c47753e8cfe61cb76ea1a5d7e7702fe161ee40102b46b3823b' },
      },
    },
  },
  opengrep: {
    name: 'opengrep',
    version: '2.2.0',
    url: (file) => `https://github.com/opengrep/opengrep/releases/download/v2.2.0/${file}`,
    // There is no build for Windows on ARM.
    assets: {
      'win32-x64': {
        file: 'opengrep_windows_x86.zip',
        sha256: '2e48572b683226f2ee4aa76dfc00e58118499e133a595c8bd2dd86c7aeac940c',
        program: {
          name: 'opengrep.exe',
          sha256: 'd146a128869e042653ec1ab04b99a6985cc54579a78eaa90f6a5f27627646ca3',
          libraries: {
            'libgcc_s_seh-1.dll': '645763b1b6f52c6a755444dfb781e6a606e1fda3061b2a3d9806780bb3dc54b4',
            'libgmp-10.dll': 'c188e570157c109181e6788c2837fcead79747a7b10209cd82ebf5365787f508',
            'libpcre2-8-0.dll': '563cb7436d6eba69b18080557bacaa5f620789a3b7a528a6eb2f8fad485e3dea',
            'libstdc++-6.dll': '6244b77e3635c735ec7d463dcd748beef08a7e6facfa6e47e5463f388fa3b178',
            'libwinpthread-1.dll': 'fe0259c7c8bf875cce79dc63f7af2c350138e77e60c51cb44d35aaee4d45e3ee',
            'libzstd-1.dll': '1838f5de8eeac170af6901addf319c69fa70fad341b4a7b2fc73189bbbfa317b',
          },
        },
      },
      'darwin-x64': {
        file: 'opengrep_osx_x86',
        sha256: '764387bef0eab6ce0ce211c4e7c515530a772c1bd08c28e6863963bbe77035fc',
      },
      'darwin-arm64': {
        file: 'opengrep_osx_arm64',
        sha256: 'd7883ca87e3f6370cf3c86719ac478c688bbc91a6a959b52ed513b4e55f26618',
      },
      'linux-x64': {
        file: 'opengrep_linux_x86',
        sha256: 'c5c4eaa125fb86348107e90faedee4fb8dfcd69b02eede3d035a7dd798e73a74',
      },
      'linux-arm64': {
        file: 'opengrep_linux_aarch64',
        sha256: '135a399a546e555f386dec49fd66ccd4a569245d0e304b0109974c98d97470ca',
      },
    },
  },
};

export function cacheRoot({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  const base = {
    win32: env.LOCALAPPDATA || join(home, 'AppData', 'Local'),
    darwin: join(home, 'Library', 'Caches'),
  }[platform];
  return join(base ?? (env.XDG_CACHE_HOME || join(home, '.cache')), 'ai-workspace-kit', 'tools');
}

function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

function isIntact(path, expected) {
  try {
    return sha256(readFileSync(path)) === expected;
  } catch {
    return false;
  }
}

/** Returns the contents of the files the tool consists of, by name. */
async function download(tool, asset, { fetchFn, timeoutMs }) {
  const label = `${tool.name} ${tool.version}`;
  let content;
  try {
    const response = await fetchFn(tool.url(asset.file), { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    content = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    throw new Error(`${label} could not be downloaded: ${error.message}`);
  }
  const refuseOther = (bytes, expected) => {
    if (sha256(bytes) !== expected) throw new Error(`${label} was refused: its checksum is not the one pinned in the kit`);
    return bytes;
  };
  refuseOther(content, asset.sha256);
  if (!asset.program) return { [asset.file]: content };
  const wanted = Object.entries({ [asset.program.name]: asset.program.sha256, ...asset.program.libraries });
  return Object.fromEntries(wanted.map(([name, expected]) => [name, refuseOther(extractFile(content, asset.file, name), expected)]));
}

function store(content, path) {
  // Two runs may download at the same time, so each writes its own file and then moves it into place.
  const partial = `${path}.${process.pid}.part`;
  try {
    writeFileSync(partial, content);
    chmodSync(partial, 0o755);
    renameSync(partial, path);
  } finally {
    rmSync(partial, { force: true });
  }
}

function removeUnusedVersions(toolFolder, currentVersion) {
  for (const version of readdirSync(toolFolder)) {
    if (version === currentVersion) continue;
    const folder = join(toolFolder, version);
    try {
      if (Date.now() - statSync(folder).mtimeMs > UNUSED_AFTER_MS) rmSync(folder, { recursive: true, force: true });
    } catch {
      // Another run may be using or removing it. The next run tries again.
    }
  }
}

/** Returns the path of a verified copy of the tool. Throws an Error that says why when there is none. */
export async function ensureTool(
  tool,
  { cacheDir = cacheRoot(), platform = process.platform, arch = process.arch, fetchFn = fetch, timeoutMs = DOWNLOAD_TIMEOUT_MS } = {},
) {
  const asset = tool.assets[`${platform}-${arch}`];
  if (!asset) throw new Error(`${tool.name} ${tool.version} has no build for ${platform}-${arch}`);

  const { name: program, sha256: expected, libraries = {} } = asset.program ?? { ...asset, name: asset.file };
  const folder = join(cacheDir, tool.name, tool.version);
  // A library keeps its name, or the program does not find it.
  const placeOf = (name) => join(folder, asset.program && name === program ? `${platform}-${arch}-${name}` : name);
  const path = placeOf(program);
  if (!Object.entries({ [program]: expected, ...libraries }).every(([name, digest]) => isIntact(placeOf(name), digest))) {
    mkdirSync(folder, { recursive: true });
    const files = await download(tool, asset, { fetchFn, timeoutMs });
    for (const [name, content] of Object.entries(files)) store(content, placeOf(name));
  }

  const now = new Date();
  utimesSync(dirname(path), now, now);
  removeUnusedVersions(join(cacheDir, tool.name), tool.version);
  return path;
}

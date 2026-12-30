// Downloads the security scanners the kit uses, at a pinned version, into one cache folder in the user's home.
// A file is used only when its SHA-256 equals the value written here. The cached copy is checked before every use too,
// so a changed file is never run. To move to a new version, change the version and all its checksums together.
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;
// Projects on different kit versions share this cache, so another version may still be in use elsewhere.
const UNUSED_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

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

async function download(tool, asset, fetchFn) {
  const label = `${tool.name} ${tool.version}`;
  let content;
  try {
    const response = await fetchFn(tool.url(asset.file), { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    content = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    throw new Error(`${label} could not be downloaded: ${error.message}`);
  }
  if (sha256(content) !== asset.sha256) {
    throw new Error(`${label} was refused: its checksum is not the one pinned in the kit`);
  }
  return content;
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
  { cacheDir = cacheRoot(), platform = process.platform, arch = process.arch, fetchFn = fetch } = {},
) {
  const asset = tool.assets[`${platform}-${arch}`];
  if (!asset) throw new Error(`${tool.name} ${tool.version} has no build for ${platform}-${arch}`);

  const path = join(cacheDir, tool.name, tool.version, asset.file);
  if (!isIntact(path, asset.sha256)) {
    mkdirSync(dirname(path), { recursive: true });
    store(await download(tool, asset, fetchFn), path);
  }

  const now = new Date();
  utimesSync(dirname(path), now, now);
  removeUnusedVersions(join(cacheDir, tool.name), tool.version);
  return path;
}

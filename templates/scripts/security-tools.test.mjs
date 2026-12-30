// Run: node --test templates/scripts/security-tools.test.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { deflateRawSync, gzipSync } from 'node:zlib';

import { cacheRoot, ensureTool, TOOLS } from './security-tools.mjs';

const BINARY = Buffer.from('the scanner');
const DAY = 24 * 60 * 60 * 1000;

const TOOL = {
  name: 'demo',
  version: '2.0.0',
  url: (asset) => `https://example.test/${asset}`,
  assets: { 'linux-x64': { file: 'demo_linux', sha256: createHash('sha256').update(BINARY).digest('hex') } },
};

function answering(body, status = 200) {
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(url);
    return new Response(body, { status });
  };
  return { calls, fetchFn };
}

async function withCache(run) {
  const cacheDir = mkdtempSync(join(tmpdir(), 'wk-tools-'));
  try {
    return await run({ cacheDir, platform: 'linux', arch: 'x64' });
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
}

test('downloads once, then uses the cached copy', async () => {
  await withCache(async (options) => {
    const { calls, fetchFn } = answering(BINARY);
    const first = await ensureTool(TOOL, { ...options, fetchFn });
    const second = await ensureTool(TOOL, { ...options, fetchFn });
    assert.deepEqual(readFileSync(first), BINARY);
    assert.equal(second, first);
    assert.deepEqual(calls, ['https://example.test/demo_linux']);
    assert.deepEqual(readdirSync(dirname(first)), ['demo_linux']);
  });
});

test('a download with the wrong checksum is refused and leaves nothing behind', async () => {
  await withCache(async (options) => {
    const { fetchFn } = answering('something else');
    await assert.rejects(ensureTool(TOOL, { ...options, fetchFn }), /checksum/);
    assert.deepEqual(readdirSync(join(options.cacheDir, 'demo', '2.0.0')), []);
  });
});

test('a cached copy that was changed is downloaded again, never run', async () => {
  await withCache(async (options) => {
    const { calls, fetchFn } = answering(BINARY);
    const path = await ensureTool(TOOL, { ...options, fetchFn });
    writeFileSync(path, 'tampered');
    await ensureTool(TOOL, { ...options, fetchFn });
    assert.deepEqual(readFileSync(path), BINARY);
    assert.equal(calls.length, 2);
  });
});

test('no network and an HTTP error both say what failed', async () => {
  await withCache(async (options) => {
    const offline = async () => {
      throw new TypeError('fetch failed');
    };
    await assert.rejects(ensureTool(TOOL, { ...options, fetchFn: offline }), /demo 2\.0\.0 could not be downloaded.*fetch failed/);
    const { fetchFn } = answering('', 404);
    await assert.rejects(ensureTool(TOOL, { ...options, fetchFn }), /HTTP 404/);
  });
});

test('a system without a build is refused before any download', async () => {
  await withCache(async (options) => {
    const { calls, fetchFn } = answering(BINARY);
    await assert.rejects(ensureTool(TOOL, { ...options, platform: 'aix', fetchFn }), /no build for aix-x64/);
    assert.equal(calls.length, 0);
  });
});

test('other versions go once nobody has used them for 30 days', async () => {
  await withCache(async (options) => {
    for (const [version, age] of [['1.0.0', 31], ['1.9.0', 2]]) {
      const folder = join(options.cacheDir, 'demo', version);
      mkdirSync(folder, { recursive: true });
      const used = new Date(Date.now() - age * DAY);
      utimesSync(folder, used, used);
    }
    await ensureTool(TOOL, { ...options, fetchFn: answering(BINARY).fetchFn });
    assert.deepEqual(readdirSync(join(options.cacheDir, 'demo')).sort(), ['1.9.0', '2.0.0']);
  });
});

test('the cache is in the user folder of each system', () => {
  const home = join('home', 'me');
  assert.equal(cacheRoot({ platform: 'win32', env: { LOCALAPPDATA: 'L' }, home }), join('L', 'ai-workspace-kit', 'tools'));
  assert.equal(cacheRoot({ platform: 'linux', env: {}, home }), join(home, '.cache', 'ai-workspace-kit', 'tools'));
  assert.equal(cacheRoot({ platform: 'linux', env: { XDG_CACHE_HOME: 'X' }, home }), join('X', 'ai-workspace-kit', 'tools'));
  assert.equal(cacheRoot({ platform: 'darwin', env: {}, home }), join(home, 'Library', 'Caches', 'ai-workspace-kit', 'tools'));
});

test('OSV-Scanner has a pinned build for Windows, macOS and Linux', () => {
  const { assets, version, url } = TOOLS.osvScanner;
  for (const system of ['win32', 'darwin', 'linux']) {
    for (const arch of ['x64', 'arm64']) {
      const asset = assets[`${system}-${arch}`];
      assert.match(asset.sha256, /^[0-9a-f]{64}$/);
      assert.ok(url(asset.file).includes(`/v${version}/`));
    }
  }
  assert.equal(existsSync(join(tmpdir(), 'demo')), false);
});

/** A .tar.gz with two files, made without a tar program. */
function tarGz(files) {
  const blocks = Object.entries(files).flatMap(([name, text]) => {
    const header = Buffer.alloc(512);
    header.write(name, 0);
    header.write(text.length.toString(8).padStart(11, '0'), 124);
    return [header, Buffer.concat([Buffer.from(text), Buffer.alloc((512 - (text.length % 512)) % 512)])];
  });
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

function zip(files) {
  const locals = [];
  const entries = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const packed = deflateRawSync(text);
    const local = Buffer.alloc(30);
    local.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, Buffer.from(name), packed);
    entries.push(entry, Buffer.from(name));
    offset += 30 + name.length + packed.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...entries, end]);
}

test('a tool that comes in an archive is unpacked, and both checksums are checked', async () => {
  const digest = (content) => createHash('sha256').update(content).digest('hex');
  const files = { LICENSE: 'words', scan: 'the program' };
  for (const [file, archive] of [['demo.tar.gz', tarGz(files)], ['demo.zip', zip(files)]]) {
    const asset = (program) => ({ ...TOOL, assets: { 'linux-x64': { file, sha256: digest(archive), program } } });
    await withCache(async (options) => {
      const { calls, fetchFn } = answering(archive);
      const good = asset({ name: 'scan', sha256: digest('the program') });
      const path = await ensureTool(good, { ...options, fetchFn });
      assert.equal(readFileSync(path, 'utf8'), 'the program');
      assert.deepEqual(readdirSync(dirname(path)), ['linux-x64-scan']);
      await ensureTool(good, { ...options, fetchFn });
      assert.equal(calls.length, 1, 'the unpacked program is cached');
    });
    await withCache(async (options) => {
      const { fetchFn } = answering(archive);
      await assert.rejects(ensureTool(asset({ name: 'scan', sha256: digest('another') }), { ...options, fetchFn }), /checksum/);
      await assert.rejects(ensureTool(asset({ name: 'missing', sha256: '' }), { ...options, fetchFn }), /does not contain missing/);
    });
  }
});

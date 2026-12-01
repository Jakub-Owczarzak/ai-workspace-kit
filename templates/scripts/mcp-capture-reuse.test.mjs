import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publishCaptures, reuseSources, writeCapture } from './mcp-capture.mjs';

const bases = [];
afterEach(() => {
  while (bases.length) rmSync(bases.pop(), { recursive: true, force: true });
});
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });

const KEY = 'n5iABADfx4c0Ju4OW6KcmE';
const TREE = '<frame id="1:1" name="Mobile" x="0" y="0" width="360" height="800" />';
const OUTLINE = '<frame id="2:2" name="Hero" x="0" y="0" width="360" height="400" />';
const call = (file, nodeId, fileKey = KEY, tool = 'get_metadata') => ({ tool, args: { fileKey, nodeId }, file });
const declare = (...calls) => [{ name: 'figma', url: 'https://mcp.figma.com/mcp', calls }];

// Two worktrees of one repository: `main` (holds saved sources) and `second` (a fresh worktree that wants them).
function makeWorktrees() {
  const base = mkdtempSync(join(tmpdir(), 'mcp-reuse-'));
  bases.push(base);
  const main = join(base, 'main');
  mkdirSync(main);
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'config', 'user.email', 'test@example.invalid');
  git(main, 'config', 'user.name', 'test');
  writeFileSync(join(main, 'README.md'), 'x\n');
  git(main, 'add', '-A');
  git(main, 'commit', '-q', '-m', 'start');
  const second = join(base, 'second');
  git(main, 'worktree', 'add', '-q', '-b', 'second', second);
  return { base, main, second };
}

// Saves sources in `root` the way the driver does: the capture, then the index.
function saveIn(root, sources, texts, figma) {
  const records = {};
  for (const source of sources) {
    for (const item of source.calls) {
      mkdirSync(join(root, '.claude', 'factory', 'sources', source.name), { recursive: true });
      records[`${source.name}:${item.file}`] = writeCapture(root, source.name, item, texts[item.file]);
    }
  }
  publishCaptures(root, sources, records, { workerTool: 'test', at: '2026-11-29T00:00:00.000Z', figma });
}

describe('the index records the Figma version the captures were made against', () => {
  it('stamps it when the REST answer gave a version and every call asks for that file', () => {
    const { main } = makeWorktrees();
    const sources = declare(call('a.txt', '1:1'));
    saveIn(main, sources, { 'a.txt': TREE }, { fileKey: KEY, version: '4242', lastModified: '2026-11-28T10:00:00Z' });
    const index = JSON.parse(readFileSync(join(main, 'design', 'sources', 'figma', 'index.json'), 'utf8'));
    assert.deepEqual(index.figma, { fileKey: KEY, version: '4242', lastModified: '2026-11-28T10:00:00Z' });
  });
  it('stamps nothing without a version, or when a call asks for another file', () => {
    const { main, second } = makeWorktrees();
    saveIn(main, declare(call('a.txt', '1:1')), { 'a.txt': TREE }, null);
    assert.equal(JSON.parse(readFileSync(join(main, 'design', 'sources', 'figma', 'index.json'), 'utf8')).figma, undefined);
    saveIn(second, declare(call('a.txt', '1:1'), call('b.txt', '3:3', 'OTHERFILE')), { 'a.txt': TREE, 'b.txt': OUTLINE }, { fileKey: KEY, version: '4242' });
    assert.equal(JSON.parse(readFileSync(join(second, 'design', 'sources', 'figma', 'index.json'), 'utf8')).figma, undefined);
  });
});

describe('reuseSources', () => {
  const setup = (savedFigma = { fileKey: KEY, version: '4242' }) => {
    const trees = makeWorktrees();
    const sources = declare(call('a.txt', '1:1'), call('b.txt', '2:2'));
    saveIn(trees.main, sources, { 'a.txt': TREE, 'b.txt': OUTLINE }, savedFigma);
    return { ...trees, sources };
  };

  it('copies the saved sources of another worktree when the Figma version is the same', () => {
    const { main, second, sources } = setup();
    const result = reuseSources(second, sources, { fileKey: KEY, version: '4242' });
    assert.equal(result.reused, true);
    // The same folder, however the system spells it: /var is /private/var on macOS, and a Windows temp folder has a short and a long name.
    assert.equal(realpathSync.native(result.from), realpathSync.native(main));
    assert.deepEqual(result.dirs, [join('design', 'sources', 'figma')]);
    assert.equal(readFileSync(join(second, 'design', 'sources', 'figma', 'a.txt'), 'utf8'), TREE);
    assert.equal(readFileSync(join(second, 'design', 'sources', 'figma', 'b.txt'), 'utf8'), OUTLINE);
    assert.equal(readFileSync(join(second, 'design', 'sources', 'figma', 'index.json'), 'utf8'), readFileSync(join(main, 'design', 'sources', 'figma', 'index.json'), 'utf8'), 'the index is copied as it is');
  });
  it('names the outlines whose own values are not saved', () => {
    const { main, second, sources } = setup();
    const indexFile = join(main, 'design', 'sources', 'figma', 'index.json');
    const index = JSON.parse(readFileSync(indexFile, 'utf8'));
    index.calls[1] = { ...index.calls[1], sparse: true, children: [], ownValuesSaved: false };
    writeFileSync(indexFile, JSON.stringify(index));
    assert.deepEqual(reuseSources(second, sources, { fileKey: KEY, version: '4242' }).outlines, ['b.txt']);
  });
  it('reuses nothing when the file has changed, and says which versions', () => {
    const { second, sources } = setup();
    const result = reuseSources(second, sources, { fileKey: KEY, version: '4300' });
    assert.equal(result.reused, false);
    assert.match(result.reason, /of Figma version 4242, the file is at 4300/);
    assert.throws(() => readFileSync(join(second, 'design', 'sources', 'figma', 'a.txt')), /ENOENT/);
  });
  it('reuses nothing without a version (no token): nothing proves the file is unchanged', () => {
    const { second, sources } = setup();
    for (const version of [undefined, null, '']) {
      const result = reuseSources(second, sources, { fileKey: KEY, version });
      assert.equal(result.reused, false);
      assert.match(result.reason, /no version.*FIGMA_TOKEN/);
    }
  });
  it('reuses nothing when the saved sources carry no version, or are of another file', () => {
    const noStamp = setup(null);
    assert.match(reuseSources(noStamp.second, noStamp.sources, { fileKey: KEY, version: '4242' }).reason, /carry no Figma version/);
    const other = setup({ fileKey: 'OTHERFILE', version: '4242' });
    assert.equal(reuseSources(other.second, other.sources, { fileKey: KEY, version: '4242' }).reused, false);
  });
  it('reuses nothing when the project declares a call the saved sources do not hold', () => {
    const { second } = setup();
    const result = reuseSources(second, declare(call('a.txt', '1:1'), call('c.txt', '9:9')), { fileKey: KEY, version: '4242' });
    assert.equal(result.reused, false);
    assert.match(result.reason, /do not hold the call get_metadata \(c\.txt\)/);
  });
  it('reuses nothing when a saved file was changed or removed', () => {
    const changed = setup();
    writeFileSync(join(changed.main, 'design', 'sources', 'figma', 'a.txt'), `${TREE} `);
    assert.match(reuseSources(changed.second, changed.sources, { fileKey: KEY, version: '4242' }).reason, /a\.txt .* does not match its recorded sha256/);
    const removed = setup();
    rmSync(join(removed.main, 'design', 'sources', 'figma', 'b.txt'));
    assert.match(reuseSources(removed.second, removed.sources, { fileKey: KEY, version: '4242' }).reason, /b\.txt is missing/);
  });
  it('never takes the saved sources of the worktree it is in, and says when there is no other', () => {
    const { main, sources } = setup();
    const result = reuseSources(main, sources, { fileKey: KEY, version: '4242' });
    assert.equal(result.reused, false);
    assert.match(result.reason, /no other worktree|nothing holds|no readable|worktree/);
    const lone = mkdtempSync(join(tmpdir(), 'mcp-reuse-lone-'));
    bases.push(lone);
    assert.match(reuseSources(lone, sources, { fileKey: KEY, version: '4242' }).reason, /no other worktree of this repository/);
  });
});

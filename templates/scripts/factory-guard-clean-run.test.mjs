// What a finished run deletes from disk, and what it must never touch.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { EXPORTED_IMAGES, cleanRunFiles } from './factory-guard.mjs';

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const plan = (second) => `## Bucket map\n\n| # | Bucket | State |\n|---|---|---|\n| 1 | List | done |\n| 2 | Sweep | ${second} |\n`;

function project({ second = 'done' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'clean-run-'));
  roots.push(root);
  const write = (path, text = 'x') => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  execFileSync('git', ['init', '-q'], { cwd: root });
  write('PLAN.md', plan(second));
  write('design/system/logo.png');
  write('design/sources/figma/committed.txt');
  execFileSync('git', ['add', '-A'], { cwd: root });
  write('design/list/web-1440-dark.png');
  write('design/empty/web-1440-dark.png');
  write('design/list/owner-sketch.png');
  write('design/sources/figma/home.txt');
  write('design/figma-spec.json', '{}');
  write('.claude/factory/shots/1/list.png');
  write('e2e-out/list.png');
  write(EXPORTED_IMAGES, 'design/list/web-1440-dark.png\ndesign/empty/web-1440-dark.png\ndesign/system/logo.png\n');
  return { root, has: (path) => existsSync(join(root, path)) };
}

describe('cleanRunFiles', () => {
  it('deletes the exported images, the saved design and the screenshots, and the folders that are left empty', () => {
    const { root, has } = project();
    assert.deepEqual(cleanRunFiles(root), { removed: 6 });
    for (const path of ['design/list/web-1440-dark.png', 'design/empty', 'design/sources/figma/home.txt', 'design/figma-spec.json', '.claude/factory/shots', 'e2e-out', EXPORTED_IMAGES]) assert.ok(!has(path), path);
  });

  it('never deletes a file git tracks, or an image the owner put in the folder', () => {
    const { root, has } = project();
    cleanRunFiles(root);
    for (const path of ['design/system/logo.png', 'design/sources/figma/committed.txt', 'design/list/owner-sketch.png', 'PLAN.md']) assert.ok(has(path), path);
  });

  it('also deletes untracked exporter-named images that are not in the list (an interactive run), and nothing else in design/', () => {
    const { root, has } = project();
    writeFileSync(join(root, EXPORTED_IMAGES), '');
    mkdirSync(join(root, 'design/sell'), { recursive: true });
    writeFileSync(join(root, 'design/sell/mobile-360-light.png'), 'x');
    writeFileSync(join(root, 'design/sell/sell-tablet-834-dark.png'), 'x');
    writeFileSync(join(root, 'design/sell/notes.png'), 'x');
    cleanRunFiles(root);
    assert.ok(!has('design/sell/mobile-360-light.png') && !has('design/sell/sell-tablet-834-dark.png'));
    assert.ok(!has('design/list/web-1440-dark.png'));
    assert.ok(has('design/sell/notes.png') && has('design/list/owner-sketch.png') && has('design/system/logo.png'));
  });

  it('leaves exporter-named images alone when the owner commits design files', () => {
    const { root, has } = project();
    mkdirSync(join(root, '.claude'), { recursive: true });
    writeFileSync(join(root, '.claude/orchestrator.json'), JSON.stringify({ commitDesignSources: true }));
    writeFileSync(join(root, EXPORTED_IMAGES), '');
    cleanRunFiles(root);
    assert.ok(has('design/list/web-1440-dark.png'));
  });

  it('keeps screenshots that were never published, where the project can publish them', () => {
    const { root, has } = project();
    mkdirSync(join(root, 'scripts'), { recursive: true });
    writeFileSync(join(root, 'scripts/e2e-shots.mjs'), '');
    mkdirSync(join(root, '.claude/factory/shots/2'), { recursive: true });
    writeFileSync(join(root, '.claude/factory/shots/2/list.png'), 'x');
    writeFileSync(join(root, '.claude/factory/shots/2/.published'), 'abc');
    assert.equal(cleanRunFiles(root).unpublished, 1);
    assert.ok(has('.claude/factory/shots/1/list.png'));
    assert.ok(!has('.claude/factory/shots/2'));
  });

  it('keeps the images a tracked test reads by their folder, and names the test', () => {
    const { root, has } = project();
    mkdirSync(join(root, 'e2e'));
    writeFileSync(join(root, 'e2e', 'match.spec.ts'), "const REFS = 'design/list';\n");
    writeFileSync(join(root, 'notes.md'), 'design/empty\n');
    execFileSync('git', ['add', 'e2e', 'notes.md'], { cwd: root });
    assert.deepEqual(cleanRunFiles(root).needed, [{ folder: 'design/list', reader: 'e2e/match.spec.ts', files: 1 }]);
    assert.ok(has('design/list/web-1440-dark.png'));
    assert.ok(!has('design/empty'), 'a document that names a folder does not keep it');
  });

  it('keeps everything while a bucket of the plan is pending', () => {
    const { root, has } = project({ second: 'pending' });
    assert.match(cleanRunFiles(root).kept, /still pending/);
    assert.ok(has('design/list/web-1440-dark.png') && has('e2e-out/list.png'));
  });

  it('deletes nothing outside a git repository', () => {
    const root = mkdtempSync(join(tmpdir(), 'clean-run-bare-'));
    roots.push(root);
    mkdirSync(join(root, 'e2e-out'));
    writeFileSync(join(root, 'e2e-out', 'a.png'), 'x');
    const noGit = () => ({ status: 128, stdout: '' });
    assert.match(cleanRunFiles(root, { run: noGit }).kept, /could not list/);
    assert.ok(existsSync(join(root, 'e2e-out', 'a.png')));
  });
});

import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalRoot } from './factory-guard.mjs';
import { parseArgs as driverArgs } from './factory-run.mjs';
import { parseArgs as managerArgs } from './factory-manager.mjs';

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});
const tempRoot = () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'canonical-root-')));
  roots.push(root);
  return root;
};
// The same folder with the other spelling of its drive letter: on Windows `c:/Users/x` and `C:/Users/x` are one folder, and vitest
// loads its modules twice under the two spellings, so every test file of the project fails to collect.
const lowerDrive = (path) => path.replace(/^[A-Z]:/, (drive) => drive.toLowerCase());
const onWindows = process.platform === 'win32';

describe('canonicalRoot', () => {
  it('gives a folder the spelling the file system uses, whichever way it was typed', () => {
    const root = tempRoot();
    assert.equal(canonicalRoot(root), root);
    assert.equal(canonicalRoot(lowerDrive(root)), root);
    assert.equal(canonicalRoot(lowerDrive(root).replaceAll('\\', '/')), root);
  });
  it('really changes the spelling on Windows (so the other tests bite)', { skip: !onWindows }, () => {
    const root = tempRoot();
    assert.notEqual(lowerDrive(root), root);
    assert.equal(canonicalRoot(lowerDrive(root)), root);
  });
  it('resolves a relative path and keeps a folder that does not exist as it was given, resolved', () => {
    const root = tempRoot();
    mkdirSync(join(root, 'inner'));
    assert.equal(canonicalRoot(join(root, 'inner', '..', 'inner')), join(root, 'inner'));
    const missing = join(root, 'not-there');
    assert.equal(canonicalRoot(missing), missing);
    assert.equal(canonicalRoot(undefined), canonicalRoot('.'));
  });
});

describe('the scripts that take a project folder', () => {
  it('the driver uses the canonical spelling of --root', () => {
    const root = tempRoot();
    assert.equal(driverArgs(['--root', lowerDrive(root)], {}).root, root);
  });
  it('the manager uses it for --root and for the folder it was started in', () => {
    const root = tempRoot();
    assert.equal(managerArgs(['--root', lowerDrive(root)]).options.root, root);
    assert.equal(managerArgs([]).options.root, canonicalRoot(process.cwd()));
  });
});

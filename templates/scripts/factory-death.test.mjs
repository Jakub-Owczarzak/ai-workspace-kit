// Run: node --test factory-death.test.mjs
// A factory run that dies leaves the reason behind.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { watchForDeath } from './factory-run.mjs';
import { makeProject } from '../../test-support/factory-run-fixtures.mjs';

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

function lockedFolder(pid) {
  const root = mkdtempSync(join(tmpdir(), 'factory-death-'));
  roots.push(root);
  mkdirSync(join(root, '.claude', 'factory'), { recursive: true });
  writeFileSync(join(root, '.claude', 'factory', 'run.lock'), JSON.stringify({ pid, startedAt: '2026-12-11T13:45:19Z' }));
  writeFileSync(join(root, '.claude', 'factory', 'run-log.txt'), '');
  return root;
}
const log = (root) => readFileSync(join(root, '.claude', 'factory', 'run-log.txt'), 'utf8');
const fakeProcess = () => Object.assign(new EventEmitter(), { pid: 4242, codes: [], exit(code) { this.codes.push(code); this.emit('exit', code); } });

describe('a run that dies', () => {
  it('says that its window was closed, once', () => {
    const root = lockedFolder(4242);
    const proc = fakeProcess();
    watchForDeath(root, proc);
    proc.emit('SIGHUP');
    assert.match(log(root), /The factory stopped before it finished: its window or session was closed\./);
    assert.equal(log(root).trim().split('\n').length, 1);
    assert.deepEqual(proc.codes, [1]);
  });

  it('says what crashed it', () => {
    const root = lockedFolder(4242);
    const proc = fakeProcess();
    watchForDeath(root, proc);
    proc.emit('uncaughtException', new Error('out of memory'));
    assert.match(log(root), /an unexpected error: Error: out of memory/);
  });

  it('stays quiet when the run had finished and let the folder go', () => {
    const root = lockedFolder(4242);
    const proc = fakeProcess();
    watchForDeath(root, proc);
    rmSync(join(root, '.claude', 'factory', 'run.lock'));
    proc.emit('exit', 0);
    assert.equal(log(root), '');
  });

  it('is reported by the next start when it was killed outright', async () => {
    const project = makeProject({ names: ['Alpha'] });
    mkdirSync(join(project.root, '.claude', 'factory'), { recursive: true });
    // A process id no system hands out.
    writeFileSync(join(project.root, '.claude', 'factory', 'run.lock'), JSON.stringify({ pid: 999999999, startedAt: '2026-12-11T13:45:19Z' }));
    writeFileSync(join(project.root, '.claude', 'factory', 'run-log.txt'), '[17:04:21] Bucket 2: review found 3 blocking findings\n');
    await project.run();
    assert.match(project.output.join('\n'), /note: the earlier run \(process 999999999, .*\) ended without finishing; the last thing it logged was: \[17:04:21\] Bucket 2/);
  });
});

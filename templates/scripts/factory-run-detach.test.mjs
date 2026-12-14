// --detach and --wait: a run that ending the starter does not end.
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DRIVER, ENV, makeProject, roots } from '../../test-support/factory-run-fixtures.mjs';

const drive = (root, ...args) => spawnSync(process.execPath, [DRIVER, '--root', root, ...args], { encoding: 'utf8', env: { ...process.env, ...ENV }, timeout: 120_000 });

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe('a detached run', () => {
  it('returns at once, and --wait prints the whole run and takes its exit code, also a second time', () => {
    const { root } = makeProject();
    const started = drive(root, '--detach');
    assert.equal(started.status, 0, started.stdout + started.stderr);
    assert.match(started.stdout, /Started the run on its own/);
    assert.doesNotMatch(started.stdout, /Done:/);
    for (const waited of [drive(root, '--wait'), drive(root, '--wait')]) {
      assert.equal(waited.status, 0, waited.stdout + waited.stderr);
      assert.match(waited.stdout, /Done:/);
    }
  });

  it('keeps its own files where --wait reads them when a new plan sets the old state aside', () => {
    const { root } = makeProject();
    mkdirSync(join(root, '.claude', 'factory'), { recursive: true });
    writeFileSync(join(root, '.claude', 'factory', 'driver-state.json'), JSON.stringify({ buckets: { 9: { name: 'Old plan' } } }));
    assert.equal(drive(root, '--detach').status, 0);
    const waited = drive(root, '--wait');
    assert.equal(waited.status, 0, waited.stdout + waited.stderr);
    assert.match(waited.stdout, /Done:/);
    const archive = join(root, '.claude', 'factory', 'archive');
    const moved = readdirSync(join(archive, readdirSync(archive)[0]));
    assert.ok(moved.includes('driver-state.json'));
    assert.ok(!moved.some((name) => /^driver(-exit|-output)?\.(json|txt)$/.test(name)));
  });

  it('is not started while another run works', () => {
    const { root } = makeProject();
    mkdirSync(join(root, '.claude', 'factory'), { recursive: true });
    writeFileSync(join(root, '.claude', 'factory', 'run.lock'), JSON.stringify({ pid: process.pid }));
    const refused = drive(root, '--detach');
    assert.equal(refused.status, 1);
    assert.match(refused.stdout, /already working/);
  });

  it('that was ended from outside is reported, not waited for', () => {
    const { root } = makeProject();
    mkdirSync(join(root, '.claude', 'factory'), { recursive: true });
    const gone = spawnSync(process.execPath, ['-e', '']).pid;
    writeFileSync(join(root, '.claude', 'factory', 'driver.json'), JSON.stringify({ pid: gone }));
    const waited = drive(root, '--wait');
    assert.equal(waited.status, 1);
    assert.match(waited.stdout, /ended without a result/);
  });

  it('has nothing to wait for when none was started', () => {
    const { root } = makeProject();
    const waited = drive(root, '--wait');
    assert.equal(waited.status, 1);
    assert.match(waited.stdout, /no run was started/);
  });
});

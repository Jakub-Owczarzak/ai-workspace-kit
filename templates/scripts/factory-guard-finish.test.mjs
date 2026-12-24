import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { cleanRunFiles, finishRun, runStatus } from './factory-guard.mjs';

function repo(planRow = 'done') {
  const root = mkdtempSync(join(tmpdir(), 'finish-'));
  execFileSync('git', ['init', '-q'], { cwd: root });
  writeFileSync(join(root, '.gitignore'), '.claude/\n');
  writeFileSync(join(root, 'PLAN.md'), `| 1 | Thing | x | ${planRow} |\n`);
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['-c', 'user.email=a@b.c', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: root });
  const factory = join(root, '.claude', 'factory');
  mkdirSync(join(factory, 'handoff'), { recursive: true });
  mkdirSync(join(factory, 'evidence'), { recursive: true });
  mkdirSync(join(factory, 'other-plan-backup-1'), { recursive: true });
  writeFileSync(join(factory, 'figma-raw.json'), '{}');
  writeFileSync(join(factory, 'pr-3.md'), 'x');
  writeFileSync(join(factory, 'evidence', '3.md'), 'x');
  writeFileSync(join(factory, 'other-plan-backup-1', 'PLAN.md'), 'x');
  writeFileSync(join(factory, 'handoff', '3.md'), 'x');
  writeFileSync(join(factory, 'driver-state.json'), '{}');
  return root;
}

test('cleanRunFiles also removes the raw Figma export, evidence and plan backups, and keeps what a resume or a re-run needs', () => {
  const root = repo();
  try {
    assert.equal(cleanRunFiles(root).removed, 3);
    const factory = join(root, '.claude', 'factory');
    assert.ok(!existsSync(join(factory, 'figma-raw.json')));
    assert.ok(existsSync(join(factory, 'pr-3.md')));
    assert.ok(!existsSync(join(factory, 'evidence')));
    assert.ok(!existsSync(join(factory, 'other-plan-backup-1')));
    assert.ok(existsSync(join(factory, 'handoff', '3.md')));
    assert.ok(existsSync(join(factory, 'driver-state.json')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('cleanRunFiles removes what workers were given and made, draft PR bodies, old stop reports and empty folders', () => {
  const root = repo();
  try {
    const factory = join(root, '.claude', 'factory');
    const gone = ['prompts/1.md', 'clean/mcp.json', 'crawl/1/styles.json', 'refs/7/a.png', 'shots-dark/a.png', 'shots-design/a.png', 'shots-md-1.md', 'pr-body-factory-1.md', 'report.stale.md', 'report.recovered.md'];
    const kept = ['next-session.md', 'plan-last.md', 'shots-seen.json', 'baseline.json', 'finished.json', 'run-log.txt'];
    for (const file of [...gone, ...kept]) {
      mkdirSync(join(factory, file, '..'), { recursive: true });
      writeFileSync(join(factory, file), 'x');
    }
    mkdirSync(join(factory, 'shots', 'none'), { recursive: true });
    cleanRunFiles(root);
    for (const file of [...gone, 'prompts', 'refs', 'crawl', 'shots']) assert.ok(!existsSync(join(factory, file)), file);
    for (const file of kept) assert.ok(existsSync(join(factory, file)), file);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('finish cleans a finished plan, drops a dead run lock and reports a clean tree', () => {
  const root = repo();
  try {
    writeFileSync(join(root, '.claude', 'factory', 'run.lock'), JSON.stringify({ pid: 2147483646 }));
    const result = finishRun(root, { env: { FACTORY_MODE: 'pr' } });
    assert.equal(result.ok, true, result.text);
    assert.match(result.text, /deleted 3 file/);
    assert.match(result.text, /run lock/);
    assert.match(result.text, /working tree is clean/);
    assert.ok(!existsSync(join(root, '.claude', 'factory', 'run.lock')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('finish prints the open gaps of the PR texts and the commands that already failed, each once', () => {
  const root = repo();
  try {
    const factory = join(root, '.claude', 'factory');
    const body = '### Verification\n- npm test: passes\n\n### Known gaps\n- No device test.\n- [nit] a long name wraps.\n\n### Token usage\n- not a gap\n';
    writeFileSync(join(factory, 'pr-3.md'), body);
    writeFileSync(join(factory, 'pr-body-factory-3.md'), '## Known gaps\n\n- No device test.\n- The reset email is untranslated.\n');
    writeFileSync(join(factory, 'pr-4.md'), '### Known gaps\n- None known.\n');
    writeFileSync(join(factory, 'baseline.json'), JSON.stringify({ commands: { build: { command: 'npm run build', exit: 1 }, test: { command: 'npm test', exit: 0 } } }));
    const { text } = finishRun(root, { env: { FACTORY_MODE: 'pr' } });
    assert.equal(text.match(/No device test/g)?.length, 1, text);
    assert.match(text, /a long name wraps/);
    assert.match(text, /reset email is untranslated/);
    assert.match(text, /build was already failing before the run \(npm run build\)/);
    assert.doesNotMatch(text, /not a gap|None known|npm test/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('finish keeps everything in local mode and while a bucket is pending', () => {
  const local = repo();
  const pending = repo('pending');
  try {
    assert.match(finishRun(local, { env: { FACTORY_MODE: 'local' } }).text, /local mode/);
    assert.ok(existsSync(join(local, '.claude', 'factory', 'figma-raw.json')));
    assert.match(finishRun(pending, { env: { FACTORY_MODE: 'pr' } }).text, /still pending/);
    assert.ok(existsSync(join(pending, '.claude', 'factory', 'figma-raw.json')));
  } finally {
    rmSync(local, { recursive: true, force: true });
    rmSync(pending, { recursive: true, force: true });
  }
});

test('finish fails and lists an untracked file the run left in the working tree', () => {
  const root = repo();
  try {
    writeFileSync(join(root, 'stray.txt'), 'x');
    const result = finishRun(root, { env: { FACTORY_MODE: 'pr' } });
    assert.equal(result.ok, false);
    assert.match(result.text, /stray\.txt/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('after finish, status still shows the verified bucket and the old stop report is set aside', () => {
  const root = repo();
  try {
    writeFileSync(join(root, 'PLAN.md'), '## Bucket map\n\n| # | Bucket | Goal | Status |\n|---|---|---|---|\n| 3 | Thing | x | done |\n');
    execFileSync('git', ['-c', 'user.email=a@b.c', '-c', 'user.name=t', 'commit', '-qam', 'plan'], { cwd: root });
    const factory = join(root, '.claude', 'factory');
    writeFileSync(join(factory, 'evidence', '3.md'), 'Result: all passed');
    writeFileSync(join(factory, 'report.md'), 'Reason: needs the owner');
    finishRun(root, { env: { FACTORY_MODE: 'pr' } });
    finishRun(root, { env: { FACTORY_MODE: 'pr' } });
    const status = runStatus(root);
    assert.equal(status.buckets[0].verified, true);
    assert.equal(status.stop, null);
    writeFileSync(join(root, 'PLAN.md'), '## Bucket map\n\n| # | Bucket | Goal | Status |\n|---|---|---|---|\n| 3 | Another | x | done |\n');
    assert.equal(runStatus(root).buckets[0].verified, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

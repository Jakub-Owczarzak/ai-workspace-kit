// What the auth-package run (2026-12-18) taught: the stack the tests need, files a tool installs, questions only the owner can answer.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { unmarkedServiceLine } from './factory-guard.mjs';
import { bucketFiles, needsOwnerAction, startServices, supervisorPrompt } from './factory-run.mjs';

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function repo() {
  const root = mkdtempSync(join(tmpdir(), 'lessons-'));
  roots.push(root);
  const git = (...args) => execFileSync('git', ['-c', 'user.email=a@b.c', '-c', 'user.name=n', ...args], { cwd: root, stdio: 'pipe' });
  const write = (path, text = 'x') => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  git('init', '-q');
  return { root, git, write };
}

const AGENTS = (dbLine) => ['# Project', '', '```', 'pnpm install                 # install dependencies', dbLine, 'pnpm test                    # tests', '```', ''].join('\n');

describe('needsOwnerAction', () => {
  it('is true for what only the owner can do or give', () => {
    for (const question of [
      'needs the owner to set Site URL/redirect URLs on the hosted project, supply .env.local keys, and confirm a hosted sign-in check',
      'please log in to the Supabase CLI, give the project ref and approve the push and deploy',
      'I need the API key of the mail provider',
      'the dashboard password is missing',
    ]) assert.equal(needsOwnerAction(question), true, question);
  });
  it('is false for an ordinary question the Decision policy can settle', () => {
    for (const question of ['Which name should the export button have?', 'The plan has no icon for the empty state: which asset?', 'may I run npm ci?', '']) assert.equal(needsOwnerAction(question), false, question);
  });
});

describe('bucketFiles', () => {
  it('leaves out what a tool installed while the worker ran, and keeps the bucket\'s own changes', () => {
    const { root, git, write } = repo();
    write('.claude/skills/wk/SKILL.md', 'one');
    write('PLAN.md');
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
    write('.claude/skills/wk/SKILL.md', 'two');
    write('src/a.js');
    write('.agents/skills/supabase/SKILL.md');
    write('.claude/skills/supabase/SKILL.md');
    write('skills-lock.json');
    write('.mcp.json');
    assert.deepEqual(bucketFiles(root).sort(), ['.claude/skills/wk/SKILL.md', 'src/a.js']);
  });
});

describe('startServices', () => {
  it('starts every "# services" line each time it is called, and is silent when there is none', () => {
    const ran = [];
    const run = (command) => (ran.push(command), { status: 0, stdout: '', stderr: '' });
    const text = AGENTS('pnpm db:start                # start the database # services');
    assert.equal(startServices({ root: tmpdir(), agentsText: text, run }), null);
    assert.equal(startServices({ root: tmpdir(), agentsText: text, run }), null);
    assert.deepEqual(ran, ['pnpm db:start                # start the database', 'pnpm db:start                # start the database']);
    assert.equal(startServices({ root: tmpdir(), agentsText: AGENTS('pnpm db:start   # start'), run }), null);
    assert.equal(ran.length, 2);
  });
  it('returns the problem, with the end of the output, when a service does not start', () => {
    const run = () => ({ status: 1, stdout: 'line one\n', stderr: 'Docker is not running\n' });
    const problem = startServices({ root: tmpdir(), agentsText: AGENTS('pnpm db:start   # services'), run });
    assert.match(problem, /pnpm db:start/);
    assert.match(problem, /Docker is not running/);
  });
});

describe('unmarkedServiceLine', () => {
  it('names a start command that has no "# services" marker', () => {
    assert.equal(unmarkedServiceLine(AGENTS('pnpm db:start                # copy the migrations and start local Supabase (Docker is needed)')), 'pnpm db:start');
    assert.equal(unmarkedServiceLine(AGENTS('docker compose up -d   # the database')), 'docker compose up -d');
  });
  it('is null when a line is marked, or when nothing starts a service', () => {
    assert.equal(unmarkedServiceLine(AGENTS('pnpm db:start   # services')), null);
    assert.equal(unmarkedServiceLine(AGENTS('pnpm lint   # lint')), null);
    assert.equal(unmarkedServiceLine(''), null);
  });
});

describe('supervisorPrompt', () => {
  it('says that a handoff is only the worker\'s claim, and the evidence is what ran', () => {
    const root = mkdtempSync(join(tmpdir(), 'lessons-sup-'));
    roots.push(root);
    const prompt = supervisorPrompt({ reason: 'Bucket 1: still failing', report: 'r', root });
    assert.match(prompt, /only the worker's claim/);
  });
});

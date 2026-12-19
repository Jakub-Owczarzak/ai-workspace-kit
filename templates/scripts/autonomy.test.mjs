import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ALWAYS_DENY, MANAGER_DENY, WORKER_DENY, claudeAutonomyArgs, deniedBy, makeAutonomous,resetInstant, usageLimitIn, usageLimitStop } from './autonomy.mjs';

// What the worker output really looked like at the limit (arm 1d, 2026-11-28): a result line of the Claude Code stream.
const FIVE_HOUR = '{"type":"result","subtype":"success","is_error":true,"api_error_status":429,"terminal_reason":"api_error","result":"You\'ve hit your 5-hour limit · resets 8:10pm (Europe/Warsaw)"}';
const WEEKLY = '{"type":"result","is_error":true,"api_error_status":429,"result":"You\'ve hit your weekly limit · resets Nov 30, 6pm (Europe/Warsaw)"}';

const BUILDER = ['claude', '-p', 'Read the file {prompt_file}', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits', '--max-budget-usd', '1.2', '--allowedTools', 'Bash(git *) Bash(node *) Read Write Edit'];

describe('the deny lists', () => {
  it('keep what must never happen unattended in every list', () => {
    for (const list of [ALWAYS_DENY, WORKER_DENY, MANAGER_DENY]) {
      for (const rule of ['Bash(git push --force *)', 'Bash(git push * main)', 'Bash(gh pr merge *)', 'Bash(git switch main*)', 'Bash(git reset --hard*)', 'Bash(rm -rf *)', 'Read(**/.env*)']) {
        assert.ok(list.includes(rule), `${rule} is missing`);
      }
    }
  });
  it('stop a worker from committing, pushing and changing branch, which the script does, but not the manager', () => {
    for (const rule of ['Bash(git commit *)', 'Bash(git push *)', 'Bash(git checkout *)', 'Bash(git branch -m *)', 'Bash(git branch --delete *)', 'Bash(gh *)']) {
      assert.ok(WORKER_DENY.includes(rule), `${rule} is missing from the worker list`);
      assert.equal(MANAGER_DENY.includes(rule), false, `${rule} must not be denied to the manager`);
    }
  });
  it('let a worker run the read-only commands its instructions name, also inside a compound command', () => {
    for (const command of [
      'git branch --show-current',
      'git branch',
      'git branch --list',
      'git branch -a',
      'git status --short',
      'git diff --stat',
      'git log --oneline -5',
      'git branch --show-current; git status --short',
      'cd "C:/some dir" && git branch --show-current && git status --short && git diff --stat && cat AGENTS.md',
    ]) {
      assert.equal(deniedBy(WORKER_DENY, command), null, `${command} is denied by ${deniedBy(WORKER_DENY, command)}`);
    }
  });
  it('still refuse a worker every form that changes or removes a branch', () => {
    for (const command of ['git branch -m old new', 'git branch -M old new', 'git branch -f feature HEAD', 'git branch --move old new', 'git branch --delete x', 'git branch -D x', 'git branch -d x', 'git branch --set-upstream-to=origin/main', 'git status && git branch -m a b']) {
      assert.notEqual(deniedBy(WORKER_DENY, command), null, `${command} must be denied`);
    }
  });
  it('stop a worker from stopping what the tests need running, but not from starting or reading it', () => {
    for (const command of ['pnpm db:stop', 'npm run db:stop', 'supabase stop', 'npx supabase stop --no-backup', 'docker stop supabase_db_app', 'docker kill abc', 'docker compose down -v', 'docker-compose down', 'pnpm test && pnpm db:stop']) {
      assert.notEqual(deniedBy(WORKER_DENY, command), null, `${command} must be denied`);
      assert.equal(deniedBy(MANAGER_DENY, command), null, `${command} must stay allowed for the manager`);
    }
    for (const command of ['pnpm db:start', 'supabase start', 'supabase status -o env', 'docker ps', 'docker compose up -d', 'docker logs supabase_db_app']) {
      assert.equal(deniedBy(WORKER_DENY, command), null, `${command} is denied by ${deniedBy(WORKER_DENY, command)}`);
    }
  });
  it('do not deny an install: a bucket plan can name a dependency to add', () => {
    assert.equal(WORKER_DENY.some((rule) => /npm install|npm i /.test(rule)), false);
  });
});

describe('claudeAutonomyArgs', () => {
  it('asks for no prompts and the deny list of its kind', () => {
    assert.deepEqual(claudeAutonomyArgs('worker'), ['--permission-mode', 'bypassPermissions', '--disallowedTools', WORKER_DENY.join(' ')]);
    assert.deepEqual(claudeAutonomyArgs('manager'), ['--permission-mode', 'bypassPermissions', '--disallowedTools', MANAGER_DENY.join(' ')]);
  });
});

describe('usageLimitIn', () => {
  it('recognises the 5-hour limit of the real arm 1d stream and takes its reset words', () => {
    assert.deepEqual(usageLimitIn(FIVE_HOUR), { kind: '5-hour', resets: 'resets 8:10pm (Europe/Warsaw)' });
    assert.deepEqual(usageLimitIn(`line one\n${FIVE_HOUR}\nline three`), { kind: '5-hour', resets: 'resets 8:10pm (Europe/Warsaw)' });
  });
  it('recognises a weekly limit with a date', () => {
    assert.deepEqual(usageLimitIn(WEEKLY), { kind: 'weekly', resets: 'resets Nov 30, 6pm (Europe/Warsaw)' });
  });
  it('recognises a limit written with a curly apostrophe or an escaped dot, and one without a reset time', () => {
    assert.equal(usageLimitIn('You’ve hit your 5-hour limit \\u00b7 resets 3:10pm (Europe/Warsaw)').resets, 'resets 3:10pm (Europe/Warsaw)');
    assert.deepEqual(usageLimitIn("You've hit your session limit"), { kind: 'session', resets: null });
  });
  it('recognises the API signs when the words are missing, and nothing in ordinary output', () => {
    assert.deepEqual(usageLimitIn('{"error":"usage_limit_reached"}'), { kind: 'unknown', resets: null });
    assert.deepEqual(usageLimitIn('{"api_error_status":429,"api_error_type":"rate_limit_error"}'), { kind: 'unknown', resets: null });
    assert.equal(usageLimitIn('{"api_error_status":429}'), null, 'a 429 that is not a rate limit is not taken for one');
    assert.equal(usageLimitIn('All nine buckets are built.'), null);
    assert.equal(usageLimitIn(''), null);
    assert.equal(usageLimitIn(undefined), null);
  });
  it('words a stop that says it is no failure of the work', () => {
    assert.match(usageLimitStop({ kind: '5-hour', resets: 'resets 8:10pm (Europe/Warsaw)' }), /^Usage limit: the 5-hour limit of the account was reached \(resets 8:10pm \(Europe\/Warsaw\)\)\. It is not a failure of the work and nothing is lost\.$/);
    assert.match(usageLimitStop({ kind: 'unknown', resets: null }), /the unknown limit of the account was reached\. It is not/);
  });
});

describe('resetInstant', () => {
  it('finds the next 8:10pm of Warsaw after the moment the limit was hit (CET, UTC+1)', () => {
    // 19:39 in Warsaw: 8:10pm is later the same evening, 19:10 UTC.
    assert.equal(resetInstant('resets 8:10pm (Europe/Warsaw)', new Date('2026-11-28T18:39:48Z')).toISOString(), '2026-11-28T19:10:00.000Z');
    // 20:39 in Warsaw: 8:10pm has passed, so it is the next evening.
    assert.equal(resetInstant('resets 8:10pm (Europe/Warsaw)', new Date('2026-11-28T19:39:48Z')).toISOString(), '2026-11-29T19:10:00.000Z');
  });
  it('reads a date, an hour without minutes, 12 am and 12 pm', () => {
    assert.equal(resetInstant('resets Nov 30, 6pm (Europe/Warsaw)', new Date('2026-11-28T18:39:48Z')).toISOString(), '2026-11-30T17:00:00.000Z');
    assert.equal(resetInstant('resets 12am (UTC)', new Date('2026-11-28T10:00:00Z')).toISOString(), '2026-11-29T00:00:00.000Z');
    assert.equal(resetInstant('resets 12pm (UTC)', new Date('2026-11-28T10:00:00Z')).toISOString(), '2026-11-28T12:00:00.000Z');
  });
  it('uses the offset the zone has in summer (CEST, UTC+2)', () => {
    assert.equal(resetInstant('resets 8:10pm (Europe/Warsaw)', new Date('2026-07-10T12:00:00Z')).toISOString(), '2026-07-10T18:10:00.000Z');
  });
  it('is null for words it cannot read, or a zone this system does not know', () => {
    assert.equal(resetInstant('resets soon', new Date()), null);
    assert.equal(resetInstant('resets 8:10pm (Not/AZone)', new Date()), null);
    assert.equal(resetInstant(null, new Date()), null);
    assert.equal(resetInstant('resets Foo 30, 6pm (UTC)', new Date()), null);
  });
});

describe('makeAutonomous', () => {
  it('replaces the permission mode and the allowed-tools list, keeps every other flag', () => {
    const { command, applied } = makeAutonomous(BUILDER, 'builder');
    assert.equal(applied, true);
    assert.equal(command.includes('acceptEdits'), false);
    assert.equal(command.includes('--allowedTools'), false);
    assert.equal(command[command.indexOf('--permission-mode') + 1], 'bypassPermissions');
    assert.equal(command[command.indexOf('--disallowedTools') + 1], WORKER_DENY.join(' '));
    assert.equal(command[command.indexOf('--max-budget-usd') + 1], '1.2');
    assert.deepEqual(command.slice(0, 6), BUILDER.slice(0, 6));
  });
  it('widens the builder, the fixer and the escalation, never the reviewer or the writer', () => {
    for (const role of ['builder', 'fixer', 'escalation']) assert.equal(makeAutonomous(BUILDER, role).applied, true, role);
    for (const role of ['reviewer', 'writer', 'sources']) {
      const result = makeAutonomous(BUILDER, role);
      assert.equal(result.applied, false, role);
      assert.deepEqual(result.command, BUILDER);
    }
  });
  it('leaves a command with its own deny list or a plan or manual mode as the owner wrote it', () => {
    const own = [...BUILDER, '--disallowedTools', 'Bash(git push *)'];
    assert.deepEqual(makeAutonomous(own, 'builder'), { command: own, applied: false });
    const plan = ['claude', '-p', 'x', '--permission-mode', 'plan'];
    assert.deepEqual(makeAutonomous(plan, 'builder'), { command: plan, applied: false });
  });
  it('removes the dangerous skip flag the owner may have written, and does not duplicate flags', () => {
    const { command } = makeAutonomous([...BUILDER, '--dangerously-skip-permissions'], 'builder');
    assert.equal(command.includes('--dangerously-skip-permissions'), false);
    assert.equal(command.filter((part) => part === '--permission-mode').length, 1);
    assert.equal(command.filter((part) => part === '--disallowedTools').length, 1);
  });
});

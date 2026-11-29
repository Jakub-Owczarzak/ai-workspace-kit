// Run: node --test token-watcher.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  buildRows,
  claudeCodeAdapter,
  findSession,
  parseMarkers,
  projectFolderName,
  projectsDir,
  readTurns,
  renderTable,
  replaceSection,
  summarize,
  updatePullRequest,
} from './token-watcher.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, 'token-watcher.mjs');
const SECRET = 'SECRET-CONVERSATION-TEXT-DO-NOT-PRINT';

/** One assistant line of a Claude Code transcript, with usage numbers and some conversation text. */
const turn = (id, fresh, cacheWrite, cacheRead, output, text = SECRET) =>
  JSON.stringify({ message: { id, content: [{ type: 'text', text }], usage: { input_tokens: fresh, cache_creation_input_tokens: cacheWrite, cache_read_input_tokens: cacheRead, output_tokens: output } } });

let root;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'token-watcher-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A fake `~/.claude/projects` folder with one session: an orchestrator transcript and two subagents. */
function fakeSession({ project, id = 'sess-1', mtimeSeconds = null }) {
  const projects = join(root, 'projects');
  const folder = join(projects, projectFolderName(project));
  mkdirSync(join(folder, id, 'subagents'), { recursive: true });
  const transcript = join(folder, `${id}.jsonl`);
  writeFileSync(transcript, ['not json', turn('a', 10, 100, 1000, 50), turn('a', 10, 100, 1000, 50), turn('b', 20, 0, 2000, 70)].join('\n') + '\n');
  writeFileSync(join(folder, id, 'subagents', 'agent-1.jsonl'), [turn('c', 5, 50, 500, 20), turn('d', 5, 0, 600, 30)].join('\n') + '\n');
  writeFileSync(join(folder, id, 'subagents', 'agent-1.meta.json'), JSON.stringify({ agentType: 'factory-builder', description: SECRET }));
  writeFileSync(join(folder, id, 'subagents', 'agent-2.jsonl'), turn('e', 1, 10, 100, 5) + '\n');
  writeFileSync(join(folder, id, 'subagents', 'agent-2.meta.json'), JSON.stringify({ agentType: 'reviewer' }));
  if (mtimeSeconds !== null) utimesSync(transcript, mtimeSeconds, mtimeSeconds);
  return { projects, folder, transcript };
}

describe('counting turns', () => {
  it('counts each assistant message once, skips unreadable lines, and can start after a marker', () => {
    const user = JSON.stringify({ message: { role: 'user', content: 'start here' } });
    const text = ['not json', turn('a', 1, 2, 3, 4), turn('a', 1, 2, 3, 4), user, turn('b', 10, 0, 0, 5)].join('\n');
    assert.equal(readTurns(text).length, 2);
    assert.equal(readTurns(text, 'start here').length, 1, 'only what comes after the marker line');
    assert.equal(readTurns(text, 'no such text').length, 0);
  });

  it('adds up the four kinds of tokens and the price-ratio equivalent', () => {
    const sum = summarize(readTurns([turn('a', 10, 100, 1000, 50), turn('b', 20, 0, 2000, 70)].join('\n')));
    assert.equal(sum.turns, 2);
    assert.deepEqual([sum.fresh, sum.cacheWrite, sum.cacheRead, sum.output], [30, 100, 3000, 120]);
    assert.equal(sum.first, 1110);
    assert.equal(sum.last, 2020);
    assert.equal(sum.processed, 3250);
    assert.equal(sum.cost, Math.round(30 + 100 * 1.25 + 3000 * 0.1 + 120 * 5));
  });
});

describe('finding the session', () => {
  it('turns a project path into the folder name Claude Code uses', () => {
    assert.equal(projectFolderName('C:\\Users\\sunsh\\proj'), 'C--Users-sunsh-proj');
    assert.equal(projectFolderName('/home/ann/my proj'), '-home-ann-my-proj');
    assert.equal(projectFolderName('/Users/ann/work/app.v2'), '-Users-ann-work-app-v2');
  });

  it('honors a custom Claude config folder', () => {
    assert.equal(projectsDir({ CLAUDE_CONFIG_DIR: join(root, 'cfg') }, join(root, 'home')), join(root, 'cfg', 'projects'));
    assert.equal(projectsDir({}, join(root, 'home')), join(root, 'home', '.claude', 'projects'));
  });

  it('takes the newest transcript and says nothing when it is the only recent one', () => {
    const project = join(root, 'proj');
    const { projects, folder } = fakeSession({ project, id: 'old', mtimeSeconds: 1_000_000 });
    const newer = join(folder, 'new.jsonl');
    writeFileSync(newer, turn('z', 1, 1, 1, 1) + '\n');
    utimesSync(newer, 1_000_000 + 3600, 1_000_000 + 3600);
    const found = findSession({ project, projects });
    assert.equal(found.transcript, newer);
    assert.equal(found.warning, null);
  });

  it('warns when another session was active at about the same time', () => {
    const project = join(root, 'proj');
    const { projects, folder } = fakeSession({ project, id: 'one', mtimeSeconds: 2_000_000 });
    const two = join(folder, 'two.jsonl');
    writeFileSync(two, turn('z', 1, 1, 1, 1) + '\n');
    utimesSync(two, 2_000_060, 2_000_060);
    const found = findSession({ project, projects });
    assert.equal(found.transcript, two);
    assert.match(found.warning, /another session/i);
    assert.match(found.warning, /--session/);
  });

  it('takes the current session from the environment, even when another session is newer, and then has nothing to warn about', () => {
    const project = join(root, 'proj');
    const { projects, folder } = fakeSession({ project, id: 'mine', mtimeSeconds: 4_000_000 });
    const other = join(folder, 'other.jsonl');
    writeFileSync(other, turn('z', 1, 1, 1, 1) + '\n');
    utimesSync(other, 4_000_030, 4_000_030);
    const found = findSession({ project, projects, env: { CLAUDE_CODE_SESSION_ID: 'mine' } });
    assert.equal(found.transcript, join(folder, 'mine.jsonl'));
    assert.equal(found.warning, null);
  });

  it('falls back to the newest transcript when the environment names a session this project does not have', () => {
    const project = join(root, 'proj');
    const { projects, transcript } = fakeSession({ project, id: 'only' });
    const found = findSession({ project, projects, env: { CLAUDE_CODE_SESSION_ID: 'from-another-project' } });
    assert.equal(found.transcript, transcript);
  });

  it('prefers --session over the environment', () => {
    const project = join(root, 'proj');
    const { projects, folder } = fakeSession({ project, id: 'asked' });
    writeFileSync(join(folder, 'env.jsonl'), turn('z', 1, 1, 1, 1) + '\n');
    const found = findSession({ project, projects, session: 'asked', env: { CLAUDE_CODE_SESSION_ID: 'env' } });
    assert.equal(found.transcript, join(folder, 'asked.jsonl'));
  });

  it('with `current`, takes only the session the environment names and never falls back to another one', () => {
    const project = join(root, 'proj');
    const { projects, folder } = fakeSession({ project, id: 'mine' });
    assert.equal(findSession({ project, projects, current: true, env: { CLAUDE_CODE_SESSION_ID: 'mine' } }).transcript, join(folder, 'mine.jsonl'));
    const stranger = findSession({ project, projects, current: true, env: { CLAUDE_CODE_SESSION_ID: 'someone-else' } });
    assert.equal(stranger.transcript, null);
    assert.match(stranger.reason, /current session/i);
    const none = findSession({ project, projects, current: true, env: {} });
    assert.equal(none.transcript, null);
    assert.match(none.reason, /current session/i);
  });

  it('takes the session asked for, by id or by path', () => {
    const project = join(root, 'proj');
    const { projects, transcript } = fakeSession({ project, id: 'wanted' });
    assert.equal(findSession({ project, projects, session: 'wanted' }).transcript, transcript);
    assert.equal(findSession({ project, projects, session: transcript }).transcript, transcript);
    assert.match(findSession({ project, projects, session: 'missing' }).reason, /missing/);
  });

  it('finds the folder when only the letter case of the path differs, and says so when nothing matches', () => {
    const { projects } = fakeSession({ project: 'C:\\Users\\Ann\\Proj' });
    assert.ok(findSession({ project: 'c:\\users\\ann\\proj', projects }).transcript);
    const none = findSession({ project: join(root, 'nothing-here'), projects });
    assert.equal(none.transcript, null);
    assert.match(none.reason, /--session/);
  });
});

describe('rows and the table', () => {
  it('gives one row for the orchestrator and one per subagent, by role, with no conversation text', () => {
    const project = join(root, 'proj');
    const { transcript } = fakeSession({ project });
    const rows = claudeCodeAdapter.collect({ transcript });
    assert.deepEqual(rows.map((row) => row.role), ['orchestrator', 'factory-builder', 'reviewer']);
    assert.ok(rows.every((row) => row.tool === 'claude-code' && row.side === 'paid'));
    assert.equal(rows[0].turns, 2);
    assert.equal(rows[1].turns, 2);
    assert.doesNotMatch(JSON.stringify(rows), new RegExp(SECRET));
  });

  it('starts the orchestrator after a marker and leaves subagents whole', () => {
    const project = join(root, 'proj');
    const { transcript } = fakeSession({ project });
    const marker = JSON.stringify({ message: { role: 'user', content: 'RUN STARTS' } });
    writeFileSync(transcript, [turn('a', 1, 1, 1, 1, 'before'), marker, turn('b', 2, 2, 2, 2), turn('c', 3, 3, 3, 3)].join('\n') + '\n');
    const rows = claudeCodeAdapter.collect({ transcript, after: 'RUN STARTS' });
    assert.equal(rows[0].turns, 2);
    assert.equal(rows[1].turns, 2);
  });

  it('prints a small table per step with an honest header, no dollars and no conversation text', () => {
    const project = join(root, 'proj');
    const { transcript } = fakeSession({ project });
    const table = renderTable(claudeCodeAdapter.collect({ transcript }), { now: new Date('2026-11-17T10:00:00Z') });
    assert.match(table, /^## Token usage/);
    assert.match(table, /\| orchestrator \| 1 \| 2 \|/);
    assert.match(table, /\| factory-builder \| 1 \| 2 \|/);
    assert.match(table, /\| reviewer \| 1 \| 1 \|/);
    assert.match(table, /Paid models/);
    assert.match(table, /Claude Code/);
    assert.match(table, /2026-11-17T10:00:00/);
    assert.match(table, /not measured/i);
    assert.doesNotMatch(table, /\$/);
    assert.doesNotMatch(table, new RegExp(SECRET));
  });

  it('says what the main session line covers: the whole session, or only what came after a marker', () => {
    const rows = [{ role: 'orchestrator', tool: 'claude-code', side: 'paid', turns: 2, fresh: 1, cacheWrite: 0, cacheRead: 10, output: 1, processed: 12, cost: 7 }];
    const whole = renderTable(rows, { now: new Date('2026-11-17T10:00:00Z') });
    assert.match(whole, /whole session, including any planning/i);
    const partial = renderTable(rows, { now: new Date('2026-11-17T10:00:00Z'), after: 'wk-run-factory' });
    assert.match(partial, /after the message containing "wk-run-factory"/);
    assert.doesNotMatch(partial, /whole session/i);
  });

  it('adds several runs of the same role into one line', () => {
    const rows = [
      { role: 'factory-builder', tool: 'claude-code', side: 'paid', turns: 3, fresh: 1, cacheWrite: 0, cacheRead: 100, output: 10, processed: 111, cost: 52 },
      { role: 'factory-builder', tool: 'claude-code', side: 'paid', turns: 4, fresh: 1, cacheWrite: 0, cacheRead: 200, output: 20, processed: 221, cost: 121 },
    ];
    const table = renderTable(rows, { now: new Date('2026-11-17T10:00:00Z') });
    assert.match(table, /\| factory-builder \| 2 \| 7 \|/);
  });
});

describe('the adapter interface', () => {
  it('takes rows from any adapter and shows a local side in its own table, without price equivalents', () => {
    const fake = {
      id: 'fake-local', label: 'Fake local tool', side: 'local',
      collect: () => [{ role: 'builder', tool: 'fake-local', side: 'local', turns: 5, fresh: 1000, cacheWrite: 0, cacheRead: 5000, output: 400, processed: 6400, cost: 0 }],
    };
    const rows = buildRows([claudeCodeAdapter, fake], { transcript: join(root, 'none.jsonl') });
    assert.equal(rows.length, 1, 'the Claude Code adapter finds nothing in a missing transcript');
    const table = renderTable(rows, { now: new Date('2026-11-17T10:00:00Z') });
    assert.match(table, /Local models/);
    assert.doesNotMatch(table, /Paid models/);
    assert.doesNotMatch(table, /Equivalent/);
    assert.match(table, /\| builder \| 1 \| 5 \|/);
  });
});

describe('the command line', () => {
  const run = (args, options = {}) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', ...options });

  it('prints the table and saves it in .claude/factory, which the pull request step will read', () => {
    const project = join(root, 'proj');
    mkdirSync(project, { recursive: true });
    const { projects } = fakeSession({ project });
    const result = run(['--project', project, '--projects', projects]);
    assert.equal(result.status, 0, result.stderr);
    const saved = join(project, '.claude', 'factory', 'token-usage.md');
    assert.ok(existsSync(saved));
    assert.equal(readFileSync(saved, 'utf8').trim(), result.stdout.trim());
    assert.doesNotMatch(result.stdout + result.stderr, new RegExp(SECRET));
  });

  it('prints but does not save with --no-write, and warns on stderr about a second active session', () => {
    const project = join(root, 'proj');
    mkdirSync(project, { recursive: true });
    const { projects, folder } = fakeSession({ project, id: 'one', mtimeSeconds: 3_000_000 });
    const two = join(folder, 'two.jsonl');
    writeFileSync(two, turn('z', 1, 1, 1, 1) + '\n');
    utimesSync(two, 3_000_030, 3_000_030);
    const result = run(['--project', project, '--projects', projects, '--no-write']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /another session/i);
    assert.equal(existsSync(join(project, '.claude', 'factory', 'token-usage.md')), false);
  });

  it('stops with a clear message and writes nothing when no session is found', () => {
    const project = join(root, 'proj');
    mkdirSync(project, { recursive: true });
    const result = run(['--project', project, '--projects', join(root, 'empty')]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--session/);
    assert.equal(existsSync(join(project, '.claude', 'factory', 'token-usage.md')), false);
  });

  it('with --current prints the table of the current session and writes nothing when asked not to', () => {
    const project = join(root, 'proj');
    mkdirSync(project, { recursive: true });
    const { projects } = fakeSession({ project, id: 'mine' });
    const result = run(['--project', project, '--projects', projects, '--current', '--no-write'], { env: { ...process.env, CLAUDE_CODE_SESSION_ID: 'mine' } });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^## Token usage/);
    assert.equal(existsSync(join(project, '.claude', 'factory', 'token-usage.md')), false);
  });

  it('with --current and no current session exits with an error and prints nothing on standard output', () => {
    const project = join(root, 'proj');
    mkdirSync(project, { recursive: true });
    const { projects } = fakeSession({ project, id: 'other-session', mtimeSeconds: 5_000_000 });
    const env = { ...process.env };
    delete env.CLAUDE_CODE_SESSION_ID;
    const without = run(['--project', project, '--projects', projects, '--current', '--no-write'], { env });
    assert.equal(without.status, 1);
    assert.equal(without.stdout, '', 'a newer transcript exists, but it is not this session\'s: no table');
    const stranger = run(['--project', project, '--projects', projects, '--current', '--no-write'], { env: { ...env, CLAUDE_CODE_SESSION_ID: 'not-in-this-project' } });
    assert.equal(stranger.status, 1);
    assert.equal(stranger.stdout, '');
  });

  it('is started correctly through a directory link', () => {
    const text = readFileSync(SCRIPT, 'utf8');
    assert.doesNotMatch(text, /import\.meta\.url\s*===\s*pathToFileURL/);
  });
});

describe('refreshing the table in a pull request', () => {
  const NOW = new Date('2026-11-17T12:00:00Z');
  const row = (turns) => ({ role: 'orchestrator', tool: 'claude-code', side: 'paid', turns, fresh: turns, cacheWrite: 0, cacheRead: turns * 10, output: turns, processed: turns * 12, cost: turns * 7 });

  /** A fake `gh`: `pr view` answers with a body, `pr edit` keeps the body file it was given. */
  function fakeGh(body, { viewFails = false, editFails = false } = {}) {
    const state = { calls: [], edited: null, bodyFile: null };
    state.run = (command, args) => {
      state.calls.push([command, ...args]);
      if (args[1] === 'view') return viewFails ? { status: 1, stdout: '', stderr: 'no pull request found' } : { status: 0, stdout: `${body}\n`, stderr: '' };
      if (args[1] === 'edit') {
        state.bodyFile = args[args.indexOf('--body-file') + 1];
        state.edited = readFileSync(state.bodyFile, 'utf8');
        return editFails ? { status: 1, stdout: '', stderr: 'permission denied' } : { status: 0, stdout: '', stderr: '' };
      }
      return { status: 1, stdout: '', stderr: 'unexpected' };
    };
    return state;
  }

  it('wraps the table in invisible markers that carry the session and the run marker, with the heading first', () => {
    const table = renderTable([row(2)], { now: NOW, session: 'sess-1', after: 'wk-run-factory' });
    assert.match(table, /^## Token usage\n<!-- token-usage:start session=sess-1 after=wk-run-factory -->\n/);
    assert.match(table, /\n<!-- token-usage:end -->$/);
    const found = parseMarkers(table);
    assert.equal(found.session, 'sess-1');
    assert.equal(found.after, 'wk-run-factory');
    assert.equal(parseMarkers('no markers here'), null);
  });

  it('carries a run marker with unusual characters safely', () => {
    const odd = 'a --> b "c" & <d>';
    const table = renderTable([row(1)], { now: NOW, session: 'sess-1', after: odd });
    assert.equal(parseMarkers(table).after, odd);
    assert.equal(table.split('-->').length - 1, 2, 'only the two marker comments close with -->, the text cannot end a comment early');
  });

  it('replaces only what lies between the markers and leaves every other byte of the body alone', () => {
    const before = 'Title\r\n\r\nSome text with `code` and <!-- my own comment --> and unicode ✓.\r\n\r\n';
    const after = '\r\n\r\n### Test plan\r\n- [ ] one\r\n';
    const oldBlock = renderTable([row(1)], { now: NOW, session: 'sess-1' });
    const newBlock = renderTable([row(5)], { now: NOW, session: 'sess-1' });
    const body = before + oldBlock + after;
    const next = replaceSection(body, newBlock);
    assert.equal(next, before + newBlock + after);
    assert.ok(next.startsWith(before) && next.endsWith(after));
  });

  it('appends a marked section when the body has none, and a second refresh replaces it instead of adding another', () => {
    const body = 'Description\n\n### Test plan\n- [ ] one';
    const once = replaceSection(body, renderTable([row(1)], { now: NOW, session: 'sess-1' }));
    assert.ok(once.startsWith(body));
    assert.equal(once.split('token-usage:start').length - 1, 1);
    const twice = replaceSection(once, renderTable([row(9)], { now: NOW, session: 'sess-1' }));
    assert.equal(twice.split('token-usage:start').length - 1, 1);
    assert.match(twice, /\| orchestrator \| 1 \| 9 \|/);
  });

  it('recounts the session named in the markers and sends the new body with gh pr edit', () => {
    const project = join(root, 'proj');
    const { projects, transcript } = fakeSession({ project, id: 'sess-1' });
    const first = renderTable([row(1)], { now: NOW, session: 'sess-1' });
    const gh = fakeGh(`Intro\n\n${first}\n\nOutro`);
    const result = updatePullRequest({ number: 12, project, projects, run: gh.run, now: NOW, env: {} });
    assert.equal(result.ok, true, result.message);
    assert.deepEqual(gh.calls[0].slice(0, 5), ['gh', 'pr', 'view', '12', '--json']);
    assert.deepEqual(gh.calls[1].slice(0, 4), ['gh', 'pr', 'edit', '12']);
    assert.ok(gh.edited.startsWith('Intro\n\n## Token usage'));
    assert.ok(gh.edited.trimEnd().endsWith('\n\nOutro'));
    assert.match(gh.edited, /\| orchestrator \| 1 \| 2 \|/, 'the real count of the session, not the old one');
    assert.equal(existsSync(gh.bodyFile), false, 'the temporary body file is removed');
    assert.ok(existsSync(transcript));
  });

  it('with --dry-run reads the body, returns the new one and edits nothing', () => {
    const project = join(root, 'proj');
    const { projects } = fakeSession({ project, id: 'sess-1' });
    const gh = fakeGh(`Intro\n\n${renderTable([row(1)], { now: NOW, session: 'sess-1' })}`);
    const result = updatePullRequest({ number: 12, project, projects, run: gh.run, dryRun: true, now: NOW, env: {} });
    assert.equal(result.ok, true);
    assert.match(result.body, /\| orchestrator \| 1 \| 2 \|/);
    assert.equal(gh.calls.length, 1);
    assert.equal(gh.edited, null);
  });

  it('uses the run marker stored in the pull request so a run-only count stays run-only', () => {
    const project = join(root, 'proj');
    const { projects, transcript } = fakeSession({ project, id: 'sess-1' });
    const marker = JSON.stringify({ message: { role: 'user', content: 'RUN STARTS' } });
    writeFileSync(transcript, [turn('a', 1, 1, 1, 1), marker, turn('b', 2, 2, 2, 2)].join('\n') + '\n');
    const gh = fakeGh(renderTable([row(1)], { now: NOW, session: 'sess-1', after: 'RUN STARTS' }));
    const result = updatePullRequest({ number: 3, project, projects, run: gh.run, dryRun: true, now: NOW, env: {} });
    assert.match(result.body, /\| orchestrator \| 1 \| 1 \|/);
    assert.match(result.body, /after the message containing "RUN STARTS"/);
  });

  it('without markers it needs a session: the current one from the environment, or it stops', () => {
    const project = join(root, 'proj');
    const { projects } = fakeSession({ project, id: 'sess-1' });
    const plain = fakeGh('Just a description');
    const stopped = updatePullRequest({ number: 4, project, projects, run: plain.run, now: NOW, env: {} });
    assert.equal(stopped.ok, false);
    assert.equal(plain.edited, null);
    const appended = fakeGh('Just a description');
    const done = updatePullRequest({ number: 4, project, projects, run: appended.run, now: NOW, env: { CLAUDE_CODE_SESSION_ID: 'sess-1' } });
    assert.equal(done.ok, true, done.message);
    assert.ok(appended.edited.startsWith('Just a description'));
    assert.match(appended.edited, /token-usage:start session=sess-1/);
  });

  it('reports a clear error, and edits nothing, when gh fails, the session is not on this machine, or the number is wrong', () => {
    const project = join(root, 'proj');
    const { projects } = fakeSession({ project, id: 'sess-1' });
    const noPr = updatePullRequest({ number: 9, project, projects, run: fakeGh('x', { viewFails: true }).run, now: NOW, env: {} });
    assert.equal(noPr.ok, false);
    assert.match(noPr.message, /#9/);
    const elsewhere = fakeGh(renderTable([row(1)], { now: NOW, session: 'not-here' }));
    const missing = updatePullRequest({ number: 9, project, projects, run: elsewhere.run, now: NOW, env: {} });
    assert.equal(missing.ok, false);
    assert.equal(elsewhere.edited, null);
    const bad = updatePullRequest({ number: 'abc', project, projects, run: fakeGh('x').run, now: NOW, env: {} });
    assert.equal(bad.ok, false);
    const refused = updatePullRequest({ number: 9, project, projects, run: fakeGh(renderTable([row(1)], { now: NOW, session: 'sess-1' }), { editFails: true }).run, now: NOW, env: {} });
    assert.equal(refused.ok, false);
    assert.match(refused.message, /permission denied/);
  });

  it('the command line refuses a pull request number that is not a number, before any call to gh', () => {
    const result = spawnSync(process.execPath, [SCRIPT, '--update-pr', 'abc'], { encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /number/i);
  });
});

describe('agreement with the maintainers\' own report script', () => {
  it('counts the same numbers as scripts/token-report.mjs on the same session', async () => {
    const reference = join(HERE, '..', '..', 'scripts', 'token-report.mjs');
    if (!existsSync(reference)) return; // an installed project does not have it
    const { collectRows } = await import(pathToFileURL(reference).href);
    const project = join(root, 'proj');
    const { transcript } = fakeSession({ project });
    const mine = claudeCodeAdapter.collect({ transcript }).map((row) => [row.role, row.turns, row.processed, row.cost]);
    const theirs = collectRows(transcript.replace(/\.jsonl$/, '')).map((row) => [row.role, row.turns, row.processed, row.cost]);
    assert.deepEqual(mine, theirs);
  });
});

// Run: node --test factory-run-sources.test.mjs
// The factory driver: design and MCP sources and autonomous mode.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { unsavedSources } from './factory-guard.mjs';
import { autoAnswerText, prFacts, loadOrchestratorConfig, parseArgs, savedSourcesText } from './factory-run.mjs';
import { ENV, git, makeProject } from '../../test-support/factory-run-fixtures.mjs';

describe('design sources: the exact values from Figma before the first bucket', () => {
  const FILE_KEY = 'n5iABADfx4c0Ju4OW6KcmE';
  const box = (x, y, width, height) => ({ x, y, width, height });
  const ANSWER = {
    name: 'Valuation APP',
    nodes: {
      '72:19984': {
        document: {
          id: '72:19984', name: 'Mobile 360', type: 'FRAME', absoluteBoundingBox: box(540, 5608, 360, 5253.28),
          children: [{ id: '72:20003', name: 'Device', type: 'FRAME', absoluteBoundingBox: box(582.4, 6131, 275.2, 623.68) }],
        },
      },
    },
  };
  const servers = [];
  afterEach(() => {
    while (servers.length) servers.pop().close();
  });
  // A stand-in for api.figma.com on a free local port. `requests` collects the token header of each call.
  const figma = async (status = 200) => {
    const requests = [];
    const server = createServer((request, response) => {
      requests.push({ url: request.url, token: request.headers['x-figma-token'] });
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(status === 200 ? JSON.stringify(ANSWER) : 'no');
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    servers.push(server);
    return { requests, base: `http://127.0.0.1:${server.address().port}/v1` };
  };
  const withSources = (project) => {
    const plan = join(project.root, 'PLAN.md');
    const [first, ...rest] = readFileSync(plan, 'utf8').split('\n');
    writeFileSync(plan, [first, `- Sources: figma ${FILE_KEY} nodes 72:19984`, ...rest].join('\n'));
  };
  const withoutToken = (fn) => async () => {
    const saved = process.env.FIGMA_TOKEN;
    delete process.env.FIGMA_TOKEN;
    try {
      await fn();
    } finally {
      if (saved !== undefined) process.env.FIGMA_TOKEN = saved;
    }
  };

  it('stops once, before any worker, with the fix, when the token is missing', withoutToken(async () => {
    const project = makeProject({ names: ['Alpha'] });
    withSources(project);
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.match(result.reason, /FIGMA_TOKEN environment variable is not set/);
    assert.equal(project.calls().length, 0);
    const report = readFileSync(join(project.root, '.claude', 'factory', 'report.md'), 'utf8');
    assert.match(report, /file_content:read/);
    assert.match(report, /start the script again/);
    assert.equal(existsSync(join(project.root, 'design', 'figma-spec.json')), false);
  }));

  it('reads the values, saves them, and keeps the spec out of the first bucket commit', withoutToken(async () => {
    const stand = await figma();
    const project = makeProject({ names: ['Alpha'] });
    withSources(project);
    const result = await project.run({ env: { ...ENV, FIGMA_TOKEN: 'test-token', FIGMA_API_BASE: stand.base } });
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.equal(stand.requests.length, 1);
    assert.equal(stand.requests[0].token, 'test-token');
    const spec = JSON.parse(readFileSync(join(project.root, 'design', 'figma-spec.json'), 'utf8'));
    assert.equal(spec.source.fileKey, FILE_KEY);
    assert.equal(spec.frames[0].children[0].width, 275.2);
    assert.equal(spec.frames[0].children[0].x, 42.4);
    const state = JSON.parse(readFileSync(join(project.root, '.claude', 'factory', 'driver-state.json'), 'utf8'));
    assert.equal(state.sources.spec, join('design', 'figma-spec.json'));
    const committed = execFileSync('git', ['show', '--name-only', '--format=', 'factory/1-alpha'], { cwd: project.root, encoding: 'utf8' });
    assert.doesNotMatch(committed, /design\/figma-spec\.json/);
    assert.match(readFileSync(join(project.root, '.git', 'info', 'exclude'), 'utf8'), /^design\/figma-spec\.json$/m);
    assert.ok(!project.output.join('\n').includes('test-token'), 'the token is never printed');
  }));

  it('audits the plan against the values it read, warns once, and goes on', withoutToken(async () => {
    const stand = await figma();
    const env = { ...ENV, FIGMA_TOKEN: 'test-token', FIGMA_API_BASE: stand.base };
    const project = makeProject({ names: ['Alpha', 'Beta'] });
    withSources(project);
    const read = await project.run({ env, sourcesOnly: true });
    assert.equal(read.status, 'done', project.output.join('\n'));
    const warnings = () => project.output.filter((line) => /^plan audit: .*Frame 72:19984 .*in no bucket/.test(line));
    assert.equal(warnings().length, 1, project.output.join('\n'));
    assert.match(readFileSync(join(project.root, '.claude', 'factory', 'plan-audit.md'), 'utf8'), /\| 72:19984 \| Mobile 360 \| 360 \| \*\*none\*\* \|/);

    project.output.length = 0;
    const built = await project.run({ env });
    assert.equal(built.status, 'done', project.output.join('\n'));
    assert.equal(warnings().length, 1, 'once per run, not once per bucket');
  }));

  it('turns a rejected token into a stop before any worker', withoutToken(async () => {
    const stand = await figma(403);
    const project = makeProject({ names: ['Alpha'] });
    withSources(project);
    const result = await project.run({ env: { ...ENV, FIGMA_TOKEN: 'wrong', FIGMA_API_BASE: stand.base } });
    assert.equal(result.status, 'stopped');
    assert.match(result.reason, /rejected the token/);
    assert.equal(project.calls().length, 0);
  }));

  it('does not read Figma again on a resume once the values are saved', withoutToken(async () => {
    const stand = await figma();
    const project = makeProject({ names: ['Alpha', 'Beta'], scenario: { '1:builder': { handoff: 'blocked' } } });
    withSources(project);
    const env = { ...ENV, FIGMA_TOKEN: 'test-token', FIGMA_API_BASE: stand.base };
    const first = await project.run({ env });
    assert.equal(first.status, 'stopped', project.output.join('\n'));
    assert.equal(stand.requests.length, 1);
    project.setScenario({});
    const second = await project.run({ env });
    assert.equal(second.status, 'done', project.output.join('\n'));
    assert.equal(stand.requests.length, 1, 'the second run reuses the saved values');
  }));

  it('leaves a plan without a Sources line alone', withoutToken(async () => {
    const project = makeProject({ names: ['Alpha'] });
    const result = await project.run();
    assert.equal(result.status, 'done');
    assert.equal(existsSync(join(project.root, 'design', 'figma-spec.json')), false);
  }));
});

// The MCP sources of .claude/sources.json: a short worker makes each call, the script saves the raw result (scripts/mcp-capture.mjs).
describe('MCP sources: raw results captured by the script before the first bucket', () => {
  const TREE = '<frame id="72:19984" name="Mobile" x="540" y="5608" width="360" height="5253.28">\n  <frame id="72:20003" name="Device" x="26.4" y="0" width="275.20001220703125" height="623.68" />\n</frame>';
  const CUT = '<frame id="72:19984" name="Mobile" x="540" y="5608" width="360" height="5253.28">\n  <frame id="72:20004" name="Inner" x="8" y="8" width="259.2" height="607.68">';
  // What an OpenCode worker prints: the execute call's output starts with the return value as JSON.
  const event = (result) => JSON.stringify({ type: 'tool_use', part: { type: 'tool', tool: 'execute', state: { status: 'completed', output: `${JSON.stringify({ result })}\n\nLogs:\n` } } });
  const SOURCE = { name: 'figma', url: 'https://mcp.figma.com/mcp', instructions: 'Call create_session first.', calls: [{ tool: 'get_metadata', args: { fileKey: 'n5iABADfx4c0Ju4OW6KcmE', nodeId: '72:19984' }, file: 'mobile-light.txt' }] };
  const withSources = (project, sources = [SOURCE]) => {
    writeFileSync(join(project.root, '.claude', 'sources.json'), JSON.stringify({ sources }));
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '-m', 'sources');
  };
  const sourceCalls = (project) => project.allCalls().filter((call) => call.role === 'sources');

  // A design node the server calls too large comes back as an outline (no fills, no text styles) with a closing sentence. The
  // script must not save it as if it were the values: it asks for each part of it on its own.
  const OUTLINE = [
    '<frame id="72:18550" name="Visual" x="760" y="96" width="560" height="760">',
    '  <frame id="72:18551" name="Phone A" x="210" y="0" width="380" height="864" />',
    '  <frame id="72:18606" name="Phone B" x="0" y="60" width="380" height="864" />',
    '</frame>',
  ].join('\n') + 'IMPORTANT: The design was too large to fit into context with get_design_context. Instead you have received a sparse metadata response, you MUST call get_design_context on the IDs of the sublayers to get the full code. Split up the calls to ensure the sublayers do not also exceed the context limit.';
  const CONTEXT = { ...SOURCE, calls: [{ tool: 'get_design_context', args: { fileKey: 'n5iABADfx4c0Ju4OW6KcmE', nodeId: '72:18550' }, file: 'hero-visual.txt' }] };
  const PHONE_A = 'export default function PhoneA() { return <div className="bg-[var(--color\\/surface-2,white)] p-[8px]" /> }';
  const PHONE_B = 'export default function PhoneB() { return <div className="p-[8px]" /> }';

  it('asks for the parts of an outline one by one, keeps the outline as returned and marks it in the index', async () => {
    const scenario = { 'sources:sources:1': { stdout: [event(OUTLINE)] }, 'sources:sources:2': { stdout: [event(PHONE_A)] }, 'sources:sources:3': { stdout: [event(PHONE_B)] } };
    const project = makeProject({ names: ['Alpha'], scenario });
    withSources(project, [CONTEXT]);
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    const dir = join(project.root, 'design', 'sources', 'figma');
    assert.equal(readFileSync(join(dir, 'hero-visual.txt'), 'utf8'), OUTLINE, 'the outline is kept exactly as returned');
    assert.equal(readFileSync(join(dir, 'hero-visual--72-18551.txt'), 'utf8'), PHONE_A);
    assert.equal(readFileSync(join(dir, 'hero-visual--72-18606.txt'), 'utf8'), PHONE_B);
    const index = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'));
    assert.deepEqual(index.calls.map((call) => call.file), ['hero-visual.txt', 'hero-visual--72-18551.txt', 'hero-visual--72-18606.txt']);
    assert.equal(index.calls[0].sparse, true);
    assert.deepEqual(index.calls[0].children, ['hero-visual--72-18551.txt', 'hero-visual--72-18606.txt']);
    assert.equal(index.calls[0].ownValuesSaved, false);
    assert.equal(index.calls[1].parent, 'hero-visual.txt');
    assert.equal(sourceCalls(project).length, 3);
    assert.match(sourceCalls(project)[1].prompt, /72:18551/);
    assert.match(sourceCalls(project)[2].prompt, /72:18606/);
    const text = project.output.join('\n');
    assert.match(text, /hero-visual\.txt is only an outline \(the design is too large\); asking for its 2 parts/);
    assert.match(text, /1 node\(s\) were too large and came back as outlines \(hero-visual\.txt\)/);
    assert.match(text, /own fill, padding and radius of the node itself are not/);
    const given = savedSourcesText(project.root);
    assert.match(given, /hero-visual\.txt \(\d+ characters\): get_design_context .*ONLY AN OUTLINE/);
    assert.match(given, /values of its parts are in hero-visual--72-18551\.txt, hero-visual--72-18606\.txt/);
    assert.doesNotMatch(given, /hero-visual--72-18551\.txt \(\d+ characters\)[^\n]*ONLY AN OUTLINE/, 'a part that came back whole is not marked');
  });

  it('publishes the sources again, with no new call, when the state says they are saved and the folder is gone', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources:1': { stdout: [event(TREE)] } } });
    withSources(project);
    assert.equal((await project.run({ sourcesOnly: true })).status, 'done', project.output.join('\n'));
    const index = join(project.root, 'design', 'sources', 'figma', 'index.json');
    rmSync(join(project.root, 'design', 'sources', 'figma'), { recursive: true });
    assert.equal((await project.run({ sourcesOnly: true })).status, 'done', project.output.join('\n'));
    assert.ok(existsSync(index));
    assert.equal(sourceCalls(project).length, 1);
  });

  describe('a sources.json that outlived its plan', () => {
    const saved = (project) => join(project.root, 'design', 'sources', 'figma');
    const projectFor = (nodes, state = {}) => {
      const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources:1': { stdout: [event(TREE)] } } });
      const plan = join(project.root, 'PLAN.md');
      const [first, ...rest] = readFileSync(plan, 'utf8').split('\n');
      writeFileSync(plan, [first, `- Sources: figma n5iABADfx4c0Ju4OW6KcmE nodes ${nodes}`, ...rest].join('\n'));
      withSources(project);
      mkdirSync(join(project.root, 'design'), { recursive: true });
      writeFileSync(join(project.root, 'design', 'figma-spec.json'), JSON.stringify({ source: { fileKey: 'n5iABADfx4c0Ju4OW6KcmE', fetchedAt: 'T' }, textStyles: [], frames: [{ id: nodes, name: 'Root', type: 'FRAME', children: [] }] }));
      mkdirSync(join(project.root, '.claude', 'factory'), { recursive: true });
      writeFileSync(join(project.root, '.claude', 'factory', 'driver-state.json'), JSON.stringify({ buckets: {}, sources: { fileKey: 'n5iABADfx4c0Ju4OW6KcmE' }, ...state }));
      return project;
    };

    it('is not used by a plan for other nodes, its saved results are moved out of design/, and it is not called missing', async () => {
      const project = projectFor('170:103', { mcpSources: { dirs: [], outlines: [] } });
      mkdirSync(saved(project), { recursive: true });
      writeFileSync(join(saved(project), 'mobile-light.txt'), TREE);
      const result = await project.run({ sourcesOnly: true });
      assert.equal(result.status, 'done', project.output.join('\n'));
      assert.match(project.output.join('\n'), /"figma" in \.claude\/sources\.json names no design node of this plan/);
      assert.equal(sourceCalls(project).length, 0);
      assert.equal(existsSync(saved(project)), false);
      const aside = join(project.root, '.claude', 'factory', 'other-plan-sources');
      assert.equal(readFileSync(join(aside, readdirSync(aside)[0], 'mobile-light.txt'), 'utf8'), TREE);
      assert.deepEqual(unsavedSources(project.root), []);
    });

    it('is used by the plan whose node it names, without what an earlier list of calls left behind', async () => {
      const project = projectFor('72:19984', { captures: { 'figma:old.txt': { sparse: true } } });
      mkdirSync(saved(project), { recursive: true });
      writeFileSync(join(saved(project), 'old.txt'), 'of another list of calls');
      const result = await project.run({ sourcesOnly: true });
      assert.equal(result.status, 'done', project.output.join('\n'));
      assert.equal(sourceCalls(project).length, 1);
      assert.equal(readFileSync(join(saved(project), 'mobile-light.txt'), 'utf8'), TREE);
      assert.equal(existsSync(join(saved(project), 'old.txt')), false);
      assert.doesNotMatch(project.output.join('\n'), /came back as outlines/);
    });
  });

  // sourcesVia "rest": the Figma REST spec (design/figma-spec.json) holds the own values of every node, so an outline of a node it
  // holds needs no part-by-part calls. The spec is put in place here; the REST fetch itself is tested above.
  describe('sourcesVia "rest"', () => {
    const REST_SPEC = (id, fileKey) => ({ source: { fileKey, fetchedAt: 'T' }, textStyles: [], frames: [{ id, name: 'Visual', type: 'FRAME', children: [{ id: '72:18551', name: 'Phone A', type: 'FRAME', stroke: { color: '#000000', weight: 1 } }] }] });
    const restProject = ({ via, specId = '72:18550', specFile = 'n5iABADfx4c0Ju4OW6KcmE' }) => {
      const scenario = { 'sources:sources:1': { stdout: [event(OUTLINE)] }, 'sources:sources:2': { stdout: [event(PHONE_A)] }, 'sources:sources:3': { stdout: [event(PHONE_B)] } };
      const project = makeProject({ names: ['Alpha'], scenario });
      const config = join(project.root, '.claude', 'orchestrator.json');
      writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, 'utf8')), ...(via ? { sourcesVia: via } : {}) }));
      if (specId) {
        mkdirSync(join(project.root, 'design'), { recursive: true });
        writeFileSync(join(project.root, 'design', 'figma-spec.json'), JSON.stringify(REST_SPEC(specId, specFile)));
      }
      withSources(project, [CONTEXT]);
      return project;
    };
    const indexOf = (project) => JSON.parse(readFileSync(join(project.root, 'design', 'sources', 'figma', 'index.json'), 'utf8'));

    it('makes no worker call for the parts of an outline the REST spec holds, and marks the index', async () => {
      const project = restProject({ via: 'rest' });
      const result = await project.run();
      assert.equal(result.status, 'done', project.output.join('\n'));
      assert.equal(sourceCalls(project).length, 1, 'only the outline call is made');
      const index = indexOf(project);
      assert.deepEqual(index.calls.map((call) => call.file), ['hero-visual.txt']);
      assert.equal(index.calls[0].sparse, true);
      assert.deepEqual(index.calls[0].children, []);
      assert.equal(index.calls[0].ownValuesSaved, true);
      assert.equal(index.calls[0].ownValuesFrom, 'design/figma-spec.json');
      assert.equal(readFileSync(join(project.root, 'design', 'sources', 'figma', 'hero-visual.txt'), 'utf8'), OUTLINE, 'the outline is kept as returned');
      assert.match(project.output.join('\n'), /holds the node with its own values: its parts are not asked for/);
      assert.doesNotMatch(project.output.join('\n'), /were too large and came back as outlines/, 'the own values are saved, so no warning that they are not');
      const given = savedSourcesText(project.root);
      assert.match(given, /ONLY AN OUTLINE .*are in design\/figma-spec\.json, read that node there/);
      assert.doesNotMatch(given, /NOT saved, so never guess/);
    });
    it('still asks for the parts when the REST spec does not hold the node', async () => {
      const project = restProject({ via: 'rest', specId: '99:1' });
      assert.equal((await project.run()).status, 'done');
      assert.equal(sourceCalls(project).length, 3);
      assert.equal(indexOf(project).calls[0].ownValuesSaved, false);
      assert.match(project.output.join('\n'), /"sourcesVia" is "rest", but node 72:18550 is not in the saved spec .*the parts of hero-visual\.txt are asked for one by one through MCP/);
    });
    it('still asks for the parts, and says why, when there is no REST spec at all (no token)', async () => {
      const project = restProject({ via: 'rest', specId: null });
      assert.equal((await project.run()).status, 'done');
      assert.equal(sourceCalls(project).length, 3);
      assert.match(project.output.join('\n'), /"sourcesVia" is "rest", but there is no readable design\/figma-spec\.json/);
    });
    it('does not take the same node id from the spec of another Figma file, and says so', async () => {
      const project = restProject({ via: 'rest', specFile: 'OTHERFILEKEY' });
      assert.equal((await project.run()).status, 'done');
      assert.equal(sourceCalls(project).length, 3);
      assert.equal(indexOf(project).calls[0].ownValuesSaved, false);
      assert.match(project.output.join('\n'), /the saved spec is of another Figma file \(OTHERFILEKEY, the call asks for n5iABADfx4c0Ju4OW6KcmE\)/);
    });
    it('changes nothing by default, even when the REST spec holds the node', async () => {
      const project = restProject({ via: null });
      assert.equal((await project.run()).status, 'done');
      assert.equal(sourceCalls(project).length, 3);
      assert.equal(indexOf(project).calls[0].ownValuesSaved, false);
    });
    it('refuses a value other than "rest" or "mcp"', () => {
      const project = restProject({ via: 'both', specId: null });
      assert.match(loadOrchestratorConfig(project.root).problems.join('\n'), /"sourcesVia" must be "rest" or "mcp"/);
    });
  });

  // "reuseSources": a fresh worktree copies the saved sources of another worktree when the Figma file is at the version they were
  // captured at. The REST step has already run in these tests: its version is in the driver state.
  describe('reuseSources', () => {
    const KEY = 'n5iABADfx4c0Ju4OW6KcmE';
    const setup = async ({ reuse, version = 'v7', savedVersion = 'v7' }) => {
      const { createHash } = await import('node:crypto');
      const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources:1': { stdout: [event(TREE)] } } });
      const config = join(project.root, '.claude', 'orchestrator.json');
      writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, 'utf8')), ...(reuse === undefined ? {} : { reuseSources: reuse }) }));
      withSources(project);
      const other = join(project.root, '..', 'other');
      git(project.root, 'worktree', 'add', '-q', '-b', 'other', other);
      const dir = join(other, 'design', 'sources', 'figma');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'mobile-light.txt'), TREE);
      writeFileSync(join(dir, 'index.json'), JSON.stringify({ source: 'figma', figma: { fileKey: KEY, version: savedVersion }, calls: [{ tool: 'get_metadata', args: SOURCE.calls[0].args, file: 'mobile-light.txt', chars: TREE.length, sha256: createHash('sha256').update(TREE).digest('hex') }] }));
      mkdirSync(join(project.root, '.claude', 'factory'), { recursive: true });
      writeFileSync(join(project.root, '.claude', 'factory', 'driver-state.json'), JSON.stringify({ buckets: {}, sources: { spec: 'design/figma-spec.json', fileKey: KEY, readAt: 'T', version } }));
      return project;
    };
    const savedIndex = (project) => JSON.parse(readFileSync(join(project.root, 'design', 'sources', 'figma', 'index.json'), 'utf8'));

    it('makes no design server call when another worktree holds the saved sources of the same Figma version', async () => {
      const project = await setup({ reuse: true });
      const result = await project.run();
      assert.equal(result.status, 'done', project.output.join('\n'));
      assert.equal(sourceCalls(project).length, 0);
      assert.equal(readFileSync(join(project.root, 'design', 'sources', 'figma', 'mobile-light.txt'), 'utf8'), TREE);
      assert.match(project.output.join('\n'), /reused the saved sources of .*other.* \(Figma version v7\): no design server call was made/);
    });
    it('captures as usual, and says why, when the Figma file has changed', async () => {
      const project = await setup({ reuse: true, version: 'v8' });
      assert.equal((await project.run()).status, 'done');
      assert.equal(sourceCalls(project).length, 1);
      assert.match(project.output.join('\n'), /another worktree could have been reused, but nothing was: .*of Figma version v7, the file is at v8/);
      assert.equal(savedIndex(project).figma.version, 'v8', 'the new captures are stamped with the version they were made at');
    });
    it('is on when the setting is not there at all', async () => {
      const project = await setup({});
      assert.equal((await project.run()).status, 'done');
      assert.equal(sourceCalls(project).length, 0);
      assert.match(project.output.join('\n'), /reused the saved sources of/);
    });
    it('does nothing when it is switched off with "reuseSources": false', async () => {
      const project = await setup({ reuse: false });
      assert.equal((await project.run()).status, 'done');
      assert.equal(sourceCalls(project).length, 1);
      assert.doesNotMatch(project.output.join('\n'), /reused|could have been reused/);
    });
    it('says nothing on a first run where reuse was never possible (no version, no other worktree)', async () => {
      const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources:1': { stdout: [event(TREE)] } } });
      withSources(project);
      assert.equal((await project.run()).status, 'done');
      assert.equal(sourceCalls(project).length, 1);
      assert.doesNotMatch(project.output.join('\n'), /reused|could have been reused/);
    });
  });

  // A worker that cannot use the MCP server (no login) is told apart from one that "did not make the call".
  it('says that the MCP server needs a login, not only that the worker made no call', async () => {
    const init = JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [{ name: 'figma-main-view', status: 'needs-auth' }] });
    const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources:1': { stdout: [init] }, 'sources:sources:2': { stdout: [init] } } });
    withSources(project);
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    const text = project.output.join('\n');
    assert.match(text, /the MCP server "figma-main-view" is not logged in \(needs-auth\) for this worker, and a headless worker cannot log in/);
    assert.match(text, /"server" in \.claude\/sources\.json/);
    assert.doesNotMatch(text, /the worker did not make the call/);
  });

  // `- Design nodes:` of a bucket block: its prompts carry only the saved design under those nodes; nothing is deleted.
  describe('"Design nodes" in a bucket block', () => {
    const entry = (id, size) => ({ id, name: `t${id}`, type: 'TEXT', text: { characters: 'x', fontFamily: `Font${id.replace(':', '_')}`, fontWeight: 700, fontSize: size, lineHeightPx: size, letterSpacingPx: 0 } });
    const SPEC = { source: { fileKey: 'FILE', fetchedAt: 'T' }, textStyles: [{ fontFamily: 'Font1_2', fontWeight: 700, fontSize: 64, lineHeightPx: 64, letterSpacingPx: 0, uses: 1, nodes: ['1:2'] }, { fontFamily: 'Font2_2', fontWeight: 700, fontSize: 28, lineHeightPx: 28, letterSpacingPx: 0, uses: 1, nodes: ['2:2'] }], frames: [{ id: '1:1', name: 'Hero', type: 'FRAME', children: [entry('1:2', 64)] }, { id: '2:1', name: 'Pricing', type: 'FRAME', children: [entry('2:2', 28)] }] };
    const call = (file, nodeId) => ({ tool: 'get_design_context', args: { fileKey: 'FILE', nodeId }, file, chars: 10 });
    const projectWith = (designLine) => {
      const project = makeProject({ names: ['Alpha'] });
      mkdirSync(join(project.root, 'design', 'sources', 'figma'), { recursive: true });
      writeFileSync(join(project.root, 'design', 'figma-spec.json'), JSON.stringify(SPEC));
      writeFileSync(join(project.root, 'design', 'sources', 'figma', 'index.json'), JSON.stringify({ source: 'figma', calls: [call('hero.txt', '1:1'), call('pricing.txt', '2:1')] }));
      if (designLine) {
        const plan = join(project.root, 'PLAN.md');
        writeFileSync(plan, readFileSync(plan, 'utf8').replace('- TDD: no', `- TDD: no\n${designLine}`));
      }
      git(project.root, 'add', '-A');
      git(project.root, 'commit', '-q', '-m', 'design');
      return project;
    };

    it('gives the builder only the design under its nodes, says so once, and leaves every file in place', async () => {
      const project = projectWith('- Design nodes: 2:1');
      const result = await project.run();
      assert.equal(result.status, 'done', project.output.join('\n'));
      const prompt = project.calls().find((item) => item.role === 'builder').prompt;
      assert.match(prompt, /pricing\.txt \(/);
      assert.match(prompt, /Font2_2/);
      assert.doesNotMatch(prompt, /hero\.txt \(/);
      assert.doesNotMatch(prompt, /Font1_2/);
      assert.match(prompt, /1 saved file\(s\) are not listed because they belong to other nodes of the design than this bucket's \(hero\.txt\)/);
      assert.equal(project.output.filter((line) => /Bucket 1: The prompts of this bucket carry only the saved design under 2:1/.test(line)).length, 1);
      assert.ok(existsSync(join(project.root, 'design', 'sources', 'figma', 'index.json')), 'nothing is deleted');
      assert.ok(existsSync(join(project.root, 'design', 'figma-spec.json')));
    });
    it('gives the builder the whole design when the bucket lists no nodes', async () => {
      const project = projectWith(null);
      assert.equal((await project.run()).status, 'done');
      const prompt = project.calls().find((item) => item.role === 'builder').prompt;
      assert.match(prompt, /hero\.txt \(/);
      assert.match(prompt, /pricing\.txt \(/);
      assert.doesNotMatch(prompt, /not listed because/);
    });
  });

  it('stops once, before any bucket, when a chain of outlines goes deeper than the limit', async () => {
    const chain = `<frame id="72:18550" name="Visual" x="0" y="0" width="560" height="760">\n  <frame id="72:18551" name="Phone A" x="0" y="0" width="380" height="864" />\n</frame>${OUTLINE.slice(OUTLINE.indexOf('IMPORTANT'))}`;
    const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources': { stdout: [event(chain)] } } });
    withSources(project, [CONTEXT]);
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.match(result.reason, /came back as an outline only \(the server says the design is too large\), and its parts cannot be asked for: it is already 6 levels below the node of the plan/);
    assert.equal(sourceCalls(project).length, 7, 'the node and one part on each of the six levels');
    assert.equal(project.calls().filter((call) => call.role !== 'sources').length, 0, 'no builder was started');
    assert.equal(existsSync(join(project.root, 'design', 'sources')), false, 'nothing is published from a half-done retrieval');
    const report = readFileSync(join(project.root, '.claude', 'factory', 'report.md'), 'utf8');
    assert.match(report, /list smaller nodes/);
  });

  it('stops once, before any bucket, when asking for all the parts would take more calls than the limit', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources': { stdout: [event(OUTLINE)] } } });
    withSources(project, [CONTEXT]);
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.match(result.reason, /its parts would need more than 100 extra calls/);
    assert.equal(sourceCalls(project).length, 51, 'fifty outlines asked for two parts each fill the limit; the fifty-first would pass it');
    assert.equal(project.calls().filter((call) => call.role !== 'sources').length, 0, 'no builder was started');
    assert.equal(existsSync(join(project.root, 'design', 'sources')), false);
  });

  it('stops when an outline has no part to ask for', async () => {
    const leaf = `<frame id="72:18550" name="Visual" x="0" y="0" width="1" height="1" />${OUTLINE.slice(OUTLINE.indexOf('IMPORTANT'))}`;
    const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources': { stdout: [event(leaf)] } } });
    withSources(project, [CONTEXT]);
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.match(result.reason, /its outline lists no part to ask for/);
    assert.equal(sourceCalls(project).length, 1);
  });

  it('remembers the asked-for parts: a second start makes only the missing call and never asks for the outline again', async () => {
    const scenario = { 'sources:sources:1': { stdout: [event(OUTLINE)] }, 'sources:sources:2': { stdout: [event(PHONE_A)] }, 'sources:sources:3': { stdout: [] }, 'sources:sources:4': { stdout: [] } };
    const project = makeProject({ names: ['Alpha'], scenario });
    withSources(project, [CONTEXT]);
    const first = await project.run();
    assert.equal(first.status, 'stopped');
    assert.match(first.reason, /hero-visual--72-18606\.txt\) failed 2 times: the worker did not make the call/);
    assert.equal(sourceCalls(project).length, 4);
    project.setScenario({ default: { stdout: [event(PHONE_B)] } });
    const again = await project.run();
    assert.equal(again.status, 'done', project.output.join('\n'));
    assert.equal(sourceCalls(project).length, 5, 'only the missing part was asked for again');
    const dir = join(project.root, 'design', 'sources', 'figma');
    assert.equal(readFileSync(join(dir, 'hero-visual--72-18606.txt'), 'utf8'), PHONE_B);
    assert.equal(JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')).calls.length, 3);
  });

  it('commits the saved sources only when "commitDesignSources": true is set', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources': { stdout: [event(TREE)] } } });
    withSources(project);
    const file = join(project.root, '.claude', 'orchestrator.json');
    const config = JSON.parse(readFileSync(file, 'utf8'));
    config.commitDesignSources = true;
    writeFileSync(file, JSON.stringify(config));
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '-m', 'commit the design sources');
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    const committed = git(project.root, 'show', '--name-only', '--format=', 'factory/1-alpha');
    assert.match(committed, /design\/sources\/figma\/mobile-light\.txt/);
    assert.match(committed, /design\/sources\/figma\/index\.json/);
    assert.doesNotMatch(project.output.join('\n'), /kept out of git/);
    const exclude = join(project.root, '.git', 'info', 'exclude');
    assert.doesNotMatch(existsSync(exclude) ? readFileSync(exclude, 'utf8') : '', /design\/sources/);
  });

  it('saves the raw result and publishes it with an index, kept out of git, and the first bucket commit does not carry it', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources': { stdout: [event(TREE)] } } });
    withSources(project);
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.equal(readFileSync(join(project.root, 'design', 'sources', 'figma', 'mobile-light.txt'), 'utf8'), TREE);
    const index = JSON.parse(readFileSync(join(project.root, 'design', 'sources', 'figma', 'index.json'), 'utf8'));
    assert.equal(index.calls[0].tool, 'get_metadata');
    assert.equal(index.calls[0].chars, TREE.length);
    assert.equal(index.capturedBy, 'fake');
    const committed = git(project.root, 'show', '--name-only', '--format=', 'factory/1-alpha');
    assert.doesNotMatch(committed, /design\/sources/, 'the saved sources are build inputs: kept out of git, not in the first commit');
    assert.match(readFileSync(join(project.root, '.git', 'info', 'exclude'), 'utf8'), /^design\/sources\/$/m);
    assert.match(project.output.join('\n'), /Design inputs are kept out of git \(design\/sources\/ added to \.git\/info\/exclude\)/);
    assert.equal(sourceCalls(project).length, 1);
    assert.match(sourceCalls(project)[0].prompt, /get_metadata/);
    const usage = readFileSync(join(project.root, '.claude', 'factory', 'usage.jsonl'), 'utf8').split('\n').filter(Boolean).map((text) => JSON.parse(text));
    assert.ok(usage.some((record) => record.role === 'sources' && record.bucket === 'sources'));
  });

  it('tries a call again when the worker did not make it', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources:1': { stdout: [] }, 'sources:sources:2': { stdout: [event(TREE)] } } });
    withSources(project);
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.equal(sourceCalls(project).length, 2);
    assert.match(project.output.join('\n'), /try 1 of 2 failed: the worker did not make the call/);
  });

  it('stops once, before any bucket, with the fix, when a result stays cut off', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources': { stdout: [event(CUT)] } } });
    withSources(project);
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.match(result.reason, /figma get_metadata \(mobile-light\.txt\) failed 2 times: the metadata looks cut off/);
    assert.equal(sourceCalls(project).length, 2, 'the call was tried twice');
    assert.equal(project.calls().filter((call) => call.role !== 'sources').length, 0, 'no builder was started');
    assert.equal(existsSync(join(project.root, 'design', 'sources')), false, 'nothing is published from a half-done retrieval');
    const report = readFileSync(join(project.root, '.claude', 'factory', 'report.md'), 'utf8');
    assert.match(report, /opencode mcp auth figma/);
    assert.match(report, /start the script again/);
  });

  it('keeps the calls already captured and does not repeat them on the next run', async () => {
    const second = { tool: 'get_metadata', args: { fileKey: 'n5iABADfx4c0Ju4OW6KcmE', nodeId: '72:20003' }, file: 'device.txt' };
    const scenario = { 'sources:sources:1': { stdout: [event(TREE)] }, 'sources:sources:2': { stdout: [event(CUT)] }, 'sources:sources:3': { stdout: [event(CUT)] } };
    const project = makeProject({ names: ['Alpha'], scenario });
    withSources(project, [{ ...SOURCE, calls: [SOURCE.calls[0], second] }]);
    const first = await project.run();
    assert.equal(first.status, 'stopped');
    assert.equal(sourceCalls(project).length, 3);
    assert.equal(existsSync(join(project.root, 'design', 'sources')), false);
    project.setScenario({ default: { stdout: [event(TREE)] } });
    const again = await project.run();
    assert.equal(again.status, 'done', project.output.join('\n'));
    assert.equal(sourceCalls(project).length, 4, 'only the missing call was made again');
    assert.equal(readFileSync(join(project.root, 'design', 'sources', 'figma', 'device.txt'), 'utf8'), TREE);
    assert.equal(readFileSync(join(project.root, 'design', 'sources', 'figma', 'mobile-light.txt'), 'utf8'), TREE);
  });

  it('does not call a worker again on a resume once the sources are saved', async () => {
    const project = makeProject({ names: ['Alpha', 'Beta'], scenario: { 'sources:sources': { stdout: [event(TREE)] }, '1:builder': { handoff: 'blocked' } } });
    withSources(project);
    assert.equal((await project.run()).status, 'stopped');
    assert.equal(sourceCalls(project).length, 1);
    project.setScenario({ default: {} });
    assert.equal((await project.run()).status, 'done');
    assert.equal(sourceCalls(project).length, 1);
  });

  it('stops before any worker when the sources file is wrong', async () => {
    const project = makeProject({ names: ['Alpha'] });
    withSources(project, [{ name: 'Bad Name', url: 'x', calls: [] }]);
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.match(result.reason, /Sources: .*needs a "name"/);
    assert.equal(project.allCalls().length, 0);
  });

  it('gives an OpenCode worker the server through OPENCODE_CONFIG_CONTENT and keeps its other settings', async () => {
    const worker = { tool: 'opencode', env: { OPENCODE_CONFIG_CONTENT: '{"model":"local/qwen","permission":{"question":"deny"}}' } };
    const project = makeProject({ names: ['Alpha'], worker, scenario: { 'sources:sources': { stdout: [event(TREE)] } } });
    withSources(project);
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
    const content = JSON.parse(sourceCalls(project)[0].openCodeConfig);
    assert.deepEqual(content.mcp.servers.figma, { type: 'remote', url: 'https://mcp.figma.com/mcp' });
    assert.equal(content.model, 'local/qwen');
    assert.deepEqual(content.permission, { question: 'deny' });
    assert.match(sourceCalls(project)[0].prompt, /ONE execute call/);
    assert.match(sourceCalls(project)[0].prompt, /tools\.figma\.get_metadata\(/);
  });

  it('gives a Claude worker the server through its clean-start MCP file and allows its tools', async () => {
    const project = makeProject({ names: ['Alpha'], worker: { tool: 'claude' }, scenario: { 'sources:sources': { stdout: [event(TREE)] } } });
    withSources(project);
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
    const argv = sourceCalls(project)[0].argv;
    assert.ok(argv.includes('--mcp-config'));
    assert.equal(argv[argv.indexOf('--allowedTools') + 1], 'mcp__figma');
    const file = JSON.parse(readFileSync(join(project.root, '.claude', 'factory', 'clean', 'mcp-sources.json'), 'utf8'));
    assert.deepEqual(file, { mcpServers: { figma: { type: 'http', url: 'https://mcp.figma.com/mcp' } } });
    assert.match(sourceCalls(project)[0].prompt, /tool get_metadata exactly once/);
  });

  it('says which icons of the saved design the plan does not name, and keeps the list in the run state', async () => {
    const ICONS = '<frame id="72:19984" name="Mobile" x="0" y="0" width="360" height="100">\n  <instance id="72:1" name="icon/check-thin" x="0" y="0" width="14" height="14" />\n  <instance id="72:2" name="icon/zoom-in" x="20" y="0" width="14" height="14" />\n</frame>';
    const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources': { stdout: [event(ICONS)] } } });
    writeFileSync(join(project.root, 'PLAN.md'), `${readFileSync(join(project.root, 'PLAN.md'), 'utf8')}\nIcons: the zoom-in icon.\n`);
    withSources(project);
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    const text = project.output.join('\n');
    assert.match(text, /the design uses 1 icon\(s\) the plan does not name: check-thin\./);
    assert.doesNotMatch(text, /does not name: .*zoom-in/);
    const state = JSON.parse(readFileSync(join(project.root, '.claude', 'factory', 'driver-state.json'), 'utf8'));
    assert.deepEqual(state.mcpSources.iconsNotInPlan, ['check-thin']);
  });
  it('stops at the sources step, before any call, when the budget of the run is spent', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources': { stdout: [event(TREE)] } } });
    withSources(project);
    const file = join(project.root, '.claude', 'orchestrator.json');
    const config = JSON.parse(readFileSync(file, 'utf8'));
    config.budgetUsd = 1;
    writeFileSync(file, JSON.stringify(config));
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '-m', 'budget');
    mkdirSync(join(project.root, '.claude', 'factory'), { recursive: true });
    writeFileSync(join(project.root, '.claude', 'factory', 'usage.jsonl'), `${JSON.stringify({ role: 'sources', usage: { cost: 2 } })}\n`);
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.match(result.reason, /^Sources: Budget: this run has cost \$2\.00, which reaches its budget of \$1\.00 \(budgetUsd\)/);
    assert.equal(sourceCalls(project).length, 0, 'no call was made');
    assert.match(readFileSync(join(project.root, '.claude', 'factory', 'report.md'), 'utf8'), /raise `budgetUsd` in \.claude\/orchestrator\.json/);
  });

  it('reports a usage limit as one, does not try the call a second time, and does not blame the design server or its login', async () => {
    const limitLine = JSON.stringify({ type: 'result', subtype: 'success', is_error: true, api_error_status: 429, terminal_reason: 'api_error', result: "You've hit your 5-hour limit · resets 8:10pm (Europe/Warsaw)" });
    const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources': { stdout: [limitLine] } } });
    withSources(project);
    // A fixed clock, well before the reset: close to it the driver waits for the reset and tries once more.
    const result = await project.run({ now: () => new Date('2026-12-14T08:00:00Z') });
    assert.equal(result.status, 'stopped');
    assert.match(result.reason, /^Sources: Usage limit: the 5-hour limit of the account was reached \(resets 8:10pm \(Europe\/Warsaw\)\)\. It is not a failure of the work and nothing is lost\./);
    assert.equal(sourceCalls(project).length, 1, 'the same call into the same limit is not tried again');
    const report = readFileSync(join(project.root, '.claude', 'factory', 'report.md'), 'utf8');
    assert.match(report, /nothing is wrong with the design server or its login/);
    assert.doesNotMatch(report, /opencode mcp auth|Authenticate|logged in/, 'the login advice is for a login problem, not for a limit');
    assert.equal(project.calls().filter((call) => call.role !== 'sources').length, 0, 'no builder was started');
  });

  it('asks once for the rows of a table that are one component, records the others as skipped and tells the builders', async () => {
    const rows = ['<frame id="72:18661" name="Table" x="0" y="0" width="336" height="427">', '  <instance id="72:18662" name="Table header / Final" x="1" y="1" width="600" height="44" />', ...[63, 64, 65, 66].map((n) => `  <instance id="72:186${n}" name="Table row / Final" x="1" y="45" width="600" height="48" />`), '</frame>'].join('\n') + OUTLINE.slice(OUTLINE.indexOf('IMPORTANT'));
    const scenario = { 'sources:sources:1': { stdout: [event(rows)] }, 'sources:sources:2': { stdout: [event('export default function Header() {}')] }, 'sources:sources:3': { stdout: [event('export default function Row() {}')] } };
    const project = makeProject({ names: ['Alpha'], scenario });
    withSources(project, [{ ...CONTEXT, calls: [{ ...CONTEXT.calls[0], args: { fileKey: 'n5iABADfx4c0Ju4OW6KcmE', nodeId: '72:18661' } }] }]);
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.equal(sourceCalls(project).length, 3, 'the outline, the header and one row, not the other three');
    const index = JSON.parse(readFileSync(join(project.root, 'design', 'sources', 'figma', 'index.json'), 'utf8'));
    assert.deepEqual(index.calls[0].skippedParts.map((part) => part.nodeId), ['72:18664', '72:18665', '72:18666']);
    assert.match(savedSourcesText(project.root), /Of its repeated parts only the first of each name was asked for \(Table row \/ Final\)/);
  });
  it('says nothing about icons when the plan names them all or the design has none', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources': { stdout: [event(TREE)] } } });
    withSources(project);
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
    assert.doesNotMatch(project.output.join('\n'), /icon\(s\) the plan does not name/);
  });

  it('--sources-only saves the sources and builds nothing: no bucket, no branch, exit status done', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources': { stdout: [event(TREE)] } } });
    withSources(project);
    const result = await project.run({ sourcesOnly: true });
    assert.deepEqual(result, { status: 'done', sourcesOnly: true }, project.output.join('\n'));
    assert.equal(readFileSync(join(project.root, 'design', 'sources', 'figma', 'mobile-light.txt'), 'utf8'), TREE);
    assert.equal(project.allCalls().filter((call) => call.role !== 'sources').length, 0, 'no builder, reviewer or writer was started');
    assert.equal(git(project.root, 'branch', '--list', 'factory/*'), '', 'no bucket branch was made');
    assert.equal(git(project.root, 'branch', '--show-current'), 'main');
    assert.match(project.output.join('\n'), /Design sources are saved; no bucket was built \(--sources-only\)/);
  });

  it('--sources-only still stops once, with the fix, when a source cannot be read', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources': { stdout: [event(CUT)] } } });
    withSources(project);
    const result = await project.run({ sourcesOnly: true });
    assert.equal(result.status, 'stopped');
    assert.match(result.reason, /failed 2 times/);
  });

  it('--sources-only with nothing declared says so and is done', async () => {
    const project = makeProject({ names: ['Alpha'] });
    const result = await project.run({ sourcesOnly: true });
    assert.equal(result.status, 'done');
    assert.match(project.output.join('\n'), /Nothing to read: the plan has no Sources line and the project has no \.claude\/sources\.json/);
    assert.equal(project.allCalls().length, 0);
  });

  it('parseArgs reads --sources-only and leaves it off by default', () => {
    assert.equal(parseArgs(['--root', 'x', '--sources-only'], {}).sourcesOnly, true);
    assert.equal(parseArgs(['--root', 'x'], {}).sourcesOnly, false);
  });

  it('does nothing for a project without a sources file', async () => {
    const project = makeProject({ names: ['Alpha'] });
    assert.equal((await project.run()).status, 'done');
    assert.equal(sourceCalls(project).length, 0);
    assert.equal(existsSync(join(project.root, 'design', 'sources')), false);
  });

  it('tells every worker where the saved values are, and nobody else gets the section', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { 'sources:sources': { stdout: [event(TREE)] } } });
    withSources(project);
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
    const builder = project.allCalls().find((call) => call.role === 'builder').prompt;
    assert.match(builder, /## Exact design values \(saved from the design tool before the run\)/);
    assert.match(builder, /never from the plan or a README, and never from memory/);
    assert.match(builder, /order is: saved values, then the reference images, then written text/);
    assert.match(builder, /design\/sources\/figma\/ holds the raw results of the figma server/);
    assert.match(builder, new RegExp(`mobile-light\\.txt \\(${TREE.length} characters\\): get_metadata \\{"fileKey":"n5iABADfx4c0Ju4OW6KcmE","nodeId":"72:19984"\\}`));
    const writer = project.allCalls().find((call) => call.role === 'writer').prompt;
    assert.doesNotMatch(writer, /Exact design values/);
    assert.doesNotMatch(sourceCalls(project)[0].prompt, /Exact design values/, 'the retrieval worker has its own short prompt');
  });
});

// Autonomous mode (scripts/autonomy.mjs): no permission prompts for a worker that changes files, and a deny list instead of an allowed list.
describe('autonomous mode: "autonomy": "full" in .claude/orchestrator.json', () => {
  const configure = (project, change) => {
    const file = join(project.root, '.claude', 'orchestrator.json');
    const config = JSON.parse(readFileSync(file, 'utf8'));
    change(config);
    writeFileSync(file, JSON.stringify(config));
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '-m', 'orchestrator');
  };
  it('refuses to start when a project command is one no worker may run, and names it; with autonomy off it starts', async () => {
    const make = (autonomy) => {
      const project = makeProject({ names: ['Alpha'], worker: { tool: 'claude' } });
      writeFileSync(join(project.root, 'AGENTS.md'), '# Demo\n\n## Commands\n\n```\nnode check.mjs   # test\ngit tag --list && node check.mjs   # lint\n```\n');
      configure(project, (config) => { config.autonomy = autonomy; });
      return project;
    };
    const full = make('full');
    const refused = await full.run();
    assert.equal(refused.status, 'not-ready', full.output.join('\n'));
    assert.match(refused.problems.join('\n'), /lint[\s\S]*git tag --list[\s\S]*Bash\(git tag \*\)/);
    assert.equal(full.allCalls().length, 0);
    const off = make('off');
    assert.equal((await off.run()).status, 'done', off.output.join('\n'));
  });

  it('keeps a question about structure for the owner', () => {
    assert.match(autoAnswerText('where should the settings live?'), /structure[\s\S]*never[\s\S]*Decision[\s\S]*Then the owner is asked\.$/);
  });

  it('rewrites the usage summary after every worker call, not only at the end', async () => {
    const project = makeProject({ names: ['Alpha'] });
    writeFileSync(join(project.root, 'probe.mjs'), "import { appendFileSync, existsSync, mkdirSync } from 'node:fs';\nmkdirSync('.claude/factory', { recursive: true });\nappendFileSync('.claude/factory/probe.txt', `${existsSync('.claude/factory/usage.md')}\\n`);\n");
    writeFileSync(join(project.root, 'AGENTS.md'), '# Demo\n\n## Commands\n\n```\nnode probe.mjs   # test\n```\n');
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '-m', 'probe');
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
    assert.match(readFileSync(join(project.root, '.claude', 'factory', 'probe.txt'), 'utf8'), /true/, 'the checks after the builder see its cost');
  });

  it('replaces the permission flags of a Claude builder with no prompts and the deny list, and leaves the reviewer alone', async () => {
    const project = makeProject({ names: ['Alpha'], worker: { tool: 'claude' } });
    configure(project, (config) => {
      config.autonomy = 'full';
      config.workers.builder.command.push('--permission-mode', 'acceptEdits', '--allowedTools', 'Bash(git *)');
    });
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    const builder = project.allCalls().find((call) => call.role === 'builder');
    assert.ok(builder, 'a builder was started');
    assert.equal(builder.argv.includes('acceptEdits'), false);
    assert.equal(builder.argv[builder.argv.indexOf('--permission-mode') + 1], 'bypassPermissions');
    const deny = builder.argv[builder.argv.indexOf('--disallowedTools') + 1];
    assert.match(deny, /Bash\(git push --force \*\)/);
    assert.match(deny, /Bash\(git commit \*\)/);
    for (const call of project.allCalls().filter((other) => other.role === 'reviewer')) assert.equal(call.argv.includes('bypassPermissions'), false, 'the reviewer stays read-only');
    assert.match(project.output.join('\n'), /Autonomous mode \(builder\): no permission prompts/);
  });
  it('carries a git-ignored local file over from another worktree only when "carryLocalFiles": true is set', async () => {
    const { loadOrchestratorConfig } = await import('./factory-run.mjs');
    const project = makeProject({ names: ['Alpha'] });
    assert.equal(loadOrchestratorConfig(project.root).carryLocalFiles, false, 'off by default: the driver does not touch files that are not its own');
    configure(project, (config) => { config.carryLocalFiles = true; });
    assert.equal(loadOrchestratorConfig(project.root).carryLocalFiles, true);
    configure(project, (config) => { config.carryLocalFiles = 'yes'; });
    assert.equal(loadOrchestratorConfig(project.root).carryLocalFiles, false, 'only the value true counts');
  });
  it('stops at once, with the state kept, when a builder is cut off by the usage limit: no second attempt', async () => {
    const limitLine = JSON.stringify({ type: 'result', is_error: true, api_error_status: 429, result: "You've hit your 5-hour limit · resets 8:10pm (Europe/Warsaw)" });
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder': { stdout: [limitLine] } } });
    configure(project, (config) => { config.limits = { maxAttempts: 3 }; });
    const result = await project.run({ now: () => new Date('2026-12-14T08:00:00Z') });
    assert.equal(result.status, 'stopped');
    assert.match(result.reason, /Usage limit: the 5-hour limit of the account was reached.*The builder worker was cut off\. Start the script again after the reset/s);
    assert.equal(project.calls().filter((call) => call.role === 'builder').length, 1, 'three attempts were allowed and none was spent on the limit');
    assert.equal(git(project.root, 'log', '--format=%s', 'main..HEAD'), '', 'nothing was committed');
  });
  const spendOf = (project, cost) => {
    mkdirSync(join(project.root, '.claude', 'factory'), { recursive: true });
    writeFileSync(join(project.root, '.claude', 'factory', 'usage.jsonl'), `${JSON.stringify({ role: 'sources', usage: { cost } })}\n`);
  };

  it('stops before a worker starts once the run has cost its budgetUsd (summed from usage.jsonl)', async () => {
    const project = makeProject({ names: ['Alpha'] });
    configure(project, (config) => { config.budgetUsd = 4; });
    spendOf(project, 5);
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.match(result.reason, /Budget: this run has cost \$5\.00, which reaches its budget of \$4\.00 \(budgetUsd\)\. Nothing more was started\./);
    assert.equal(project.calls().length, 0, 'no worker was started');
  });

  it('goes on while the run is under its budget, and has no limit without one', async () => {
    const under = makeProject({ names: ['Alpha'] });
    configure(under, (config) => { config.budgetUsd = 100; });
    spendOf(under, 5);
    assert.equal((await under.run()).status, 'done', under.output.join('\n'));
    const none = makeProject({ names: ['Alpha'] });
    spendOf(none, 5000);
    assert.equal((await none.run()).status, 'done', none.output.join('\n'));
  });

  it('takes --budget in place of budgetUsd, and the stop names both ways on', async () => {
    assert.equal(parseArgs(['--budget', '12.5']).budgetUsd, 12.5);
    assert.equal(parseArgs([]).budgetUsd, undefined);
    const raised = makeProject({ names: ['Alpha'] });
    configure(raised, (config) => { config.budgetUsd = 4; });
    spendOf(raised, 5);
    assert.equal((await raised.run({ budgetUsd: 100 })).status, 'done', raised.output.join('\n'));
    const lowered = makeProject({ names: ['Alpha'] });
    spendOf(lowered, 5);
    const result = await lowered.run({ budgetUsd: 3 });
    assert.equal(result.status, 'stopped');
    assert.match(result.reason, /\$3\.00 \(budgetUsd\).*budgetUsd.*\.claude\/orchestrator\.json.*--budget/s);
    const wrong = makeProject({ names: ['Alpha'] });
    assert.equal((await wrong.run({ budgetUsd: Number.NaN })).status, 'not-ready');
    assert.match(wrong.output.join('\n'), /--budget must be a number of dollars above 0/);
  });

  it('warns once when the run has cost 80 percent of its budget', async () => {
    const near = makeProject({ names: ['Alpha'] });
    configure(near, (config) => { config.budgetUsd = 10; });
    spendOf(near, 8.5);
    assert.equal((await near.run()).status, 'done', near.output.join('\n'));
    assert.equal(near.output.filter((line) => /Warning: this run has cost \$8\.50, 85% of its budget of \$10\.00/.test(line)).length, 1, near.output.join('\n'));
    const far = makeProject({ names: ['Alpha'] });
    configure(far, (config) => { config.budgetUsd = 100; });
    spendOf(far, 5);
    await far.run();
    assert.doesNotMatch(far.output.join('\n'), /% of its budget/);
  });

  it('stops with the fix for a budgetUsd that is not a number of dollars', async () => {
    const project = makeProject({ names: ['Alpha'] });
    configure(project, (config) => { config.budgetUsd = 'plenty'; });
    const result = await project.run();
    assert.equal(result.status, 'not-ready');
    assert.match(`${JSON.stringify(result)}\n${project.output.join('\n')}`, /"budgetUsd" must be a number of dollars above 0/);
  });

  it('does nothing without the setting', async () => {
    const project = makeProject({ names: ['Alpha'], worker: { tool: 'claude' } });
    configure(project, (config) => config.workers.builder.command.push('--permission-mode', 'acceptEdits'));
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
    const builder = project.allCalls().find((call) => call.role === 'builder');
    assert.equal(builder.argv[builder.argv.indexOf('--permission-mode') + 1], 'acceptEdits');
    assert.equal(builder.argv.includes('--disallowedTools'), false);
    assert.doesNotMatch(project.output.join('\n'), /Autonomous mode/);
  });
  it('does not widen a worker that is not Claude', async () => {
    const project = makeProject({ names: ['Alpha'] });
    configure(project, (config) => { config.autonomy = 'full'; });
    assert.equal((await project.run()).status, 'done', project.output.join('\n'));
    const builder = project.allCalls().find((call) => call.role === 'builder');
    assert.equal(builder.argv.includes('bypassPermissions'), false);
  });
  it('answers a blocked builder once from the plan\'s Decision policy and goes on, without asking the owner', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { handoff: 'blocked' } } });
    configure(project, (config) => { config.autonomy = 'full'; });
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    const prompts = project.calls().filter((call) => call.role === 'builder').map((call) => call.prompt);
    assert.equal(prompts.length, 2, 'the builder was asked to go on once');
    assert.doesNotMatch(prompts[0], /Your question was:/, 'the first prompt carries no answer');
    assert.match(prompts[1], /The user's answers to your earlier questions[\s\S]*Your question was: which format do you want\?[\s\S]*Decision policy[\s\S]*Decision: <question> -> <choice>/);
    assert.match(project.output.join('\n'), /the builder asked "which format do you want\?"; the plan's Decision policy answers it/);
    assert.equal(existsSync(join(project.root, '.claude', 'factory', 'report.md')), false, 'no stop was reported');
  });
  it('lists every Decision: line of a handoff under Known gaps of the pull request text, for the owner to read at the merge', async () => {
    const { prFacts } = await import('./factory-run.mjs');
    const root = mkdtempSync(join(tmpdir(), 'factory-decisions-'));
    try {
      mkdirSync(join(root, '.claude', 'factory', 'handoff'), { recursive: true });
      writeFileSync(join(root, '.claude', 'factory', 'handoff', '1.md'), ['Changed: a.js', 'Ran: node check.mjs: exit 0', 'Done when:', '- done: done (checked)', 'Notes: Decision: PhoneFrame fill of the second phone -> the first phone\'s (rule: source order, no saved value)', '- Decision: thin check icon -> created from design/system/icons (rule: asset the plan forgot)', '- something else the caller should know', '', 'Status: done', ''].join('\n'));
      const { gaps } = prFacts({ root, state: { buckets: { 1: {} } }, ids: ['1'] });
      assert.ok(gaps.includes('Decided by the run, not by the owner: PhoneFrame fill of the second phone -> the first phone\'s (rule: source order, no saved value)'), JSON.stringify(gaps));
      assert.ok(gaps.includes('Decided by the run, not by the owner: thin check icon -> created from design/system/icons (rule: asset the plan forgot)'), JSON.stringify(gaps));
      assert.equal(gaps.some((line) => /something else/.test(line)), false, 'only Decision: lines are listed');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('asks the owner when the builder is blocked again after that one answer', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { handoff: 'blocked' }, '1:builder:2': { handoff: 'blocked' } } });
    configure(project, (config) => { config.autonomy = 'full'; });
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.equal(project.calls().filter((call) => call.role === 'builder').length, 2, 'one automatic answer, not more');
    const report = readFileSync(join(project.root, '.claude', 'factory', 'report.md'), 'utf8');
    assert.match(report, /which format do you want\?/);
    assert.match(report, /--answer "<your answer>"/);
  });
  it('does not answer for the owner without the setting', async () => {
    const project = makeProject({ names: ['Alpha'], scenario: { '1:builder:1': { handoff: 'blocked' } } });
    const result = await project.run();
    assert.equal(result.status, 'stopped');
    assert.equal(project.calls().filter((call) => call.role === 'builder').length, 1);
    assert.equal(existsSync(join(project.root, '.claude', 'factory', 'answers', '1.md')), false);
  });
  it('stops with the fix when the setting has a value it does not know', async () => {
    const project = makeProject({ names: ['Alpha'] });
    configure(project, (config) => { config.autonomy = 'sometimes'; });
    const result = await project.run();
    assert.equal(result.status, 'not-ready');
    assert.match(`${JSON.stringify(result)}\n${project.output.join('\n')}`, /"autonomy" must be "full" or "off"/);
  });
});

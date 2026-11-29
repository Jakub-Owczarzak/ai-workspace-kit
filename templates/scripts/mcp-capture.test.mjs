import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CAPTURE_DIR, SAVED_DIR, SOURCES_FILE, captureClaude, captureOpenCode, captureResult, childCalls, childPlan, ensureExcluded, iconsInSources, iconsMissingFromPlan, isSparse, loadSources, publishCaptures, retrievalPrompt, validateCapture, writeCapture } from './mcp-capture.mjs';

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});
const tempRoot = () => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-capture-'));
  roots.push(root);
  return root;
};
const writeSources = (root, data) => {
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(join(root, SOURCES_FILE), typeof data === 'string' ? data : JSON.stringify(data));
};

const FILE_KEY = 'n5iABADfx4c0Ju4OW6KcmE';
const GOOD = { name: 'figma', url: 'https://mcp.figma.com/mcp', instructions: 'Call create_session first.', calls: [{ tool: 'get_metadata', args: { fileKey: FILE_KEY, nodeId: '72:19984' }, file: 'mobile-light.txt' }] };

// The tree as the Figma server returns it: a header block, the frames, and a note block (see the real captures).
const TREE = '<frame id="72:19984" name="Mobile" x="540" y="5608" width="360" height="5253.28">\n  <frame id="72:20003" name="Device" x="26.4" y="0" width="275.20001220703125" height="623.68" />\n  <frame id="72:20004" name="Inner" x="8" y="8" width="259.2" height="607.68">\n    <text id="72:20008" name="Title" x="0" y="0" width="82" height="24" />\n  </frame>\n</frame>';
const HEADER = 'Currently selected nodes:\n- 72:20003: Device\n';
const NOTE = 'IMPORTANT: After you call this tool, you MUST call get_design_context if trying to implement the design.';
const line = (value) => `${JSON.stringify(value)}\n`;
const claudeStream = ({ name = 'mcp__figma__get_metadata', content = [{ type: 'text', text: HEADER }, { type: 'text', text: TREE }, { type: 'text', text: NOTE }], isError } = {}) =>
  line({ type: 'system', subtype: 'init' })
  + line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'ToolSearch', input: {} }] } })
  + line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'tool_reference' }] }] } })
  + line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_2', name, input: { fileKey: FILE_KEY } }] } })
  + line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_2', content, ...(isError ? { is_error: true } : {}) }] } })
  + line({ type: 'result', subtype: 'success', result: 'DONE' });
const openCodeEvents = ({ output, status = 'completed', metadata, tool = 'execute' } = {}) =>
  line({ type: 'step_start', part: { type: 'step-start' } })
  + line({ type: 'tool_use', part: { type: 'tool', tool, state: { status, input: { code: 'x' }, output, ...(metadata ? { metadata } : {}) } } })
  + line({ type: 'text', part: { type: 'text', text: 'DONE' } });

describe('loadSources', () => {
  it('has no sources when the project has no sources file', () => {
    assert.deepEqual(loadSources(tempRoot()), { sources: [], problems: [] });
  });
  it('reads a source and gives a call without a file name a default one', () => {
    const root = tempRoot();
    writeSources(root, { sources: [{ ...GOOD, calls: [{ tool: 'get_metadata', args: { nodeId: '1:2' } }, GOOD.calls[0]] }] });
    const { sources, problems } = loadSources(root);
    assert.deepEqual(problems, []);
    assert.equal(sources[0].calls[0].file, 'get_metadata-1.txt');
    assert.equal(sources[0].calls[1].file, 'mobile-light.txt');
    assert.equal(sources[0].url, 'https://mcp.figma.com/mcp');
  });
  it('names each problem so the plan can be fixed before any worker starts', () => {
    const root = tempRoot();
    writeSources(root, { sources: [{ name: 'Bad Name', url: 'ftp://x', calls: [] }, { ...GOOD, calls: [{ tool: 'a-b', args: [], file: '../x' }] }, GOOD, GOOD] });
    const text = loadSources(root).problems.join('\n');
    assert.match(text, /needs a "name"/);
    assert.match(text, /needs an "url"/);
    assert.match(text, /at least one call/);
    assert.match(text, /"tool" must be the name of an MCP tool/);
    assert.match(text, /"args" must be an object/);
    assert.match(text, /"file" must be a plain file name/);
    assert.match(text, /the name "figma" is used twice/);
  });
  it('reports a file that is not JSON or has no list', () => {
    const broken = tempRoot();
    writeSources(broken, '{ not json');
    assert.match(loadSources(broken).problems[0], /not valid JSON/);
    const empty = tempRoot();
    writeSources(empty, { other: 1 });
    assert.match(loadSources(empty).problems[0], /needs a "sources" list/);
  });
});

describe('retrievalPrompt', () => {
  const source = loadSourcesFrom(GOOD);
  function loadSourcesFrom(data) {
    const root = tempRoot();
    writeSources(root, { sources: [data] });
    return loadSources(root).sources[0];
  }
  it('tells an OpenCode worker to make the call in one execute and return the raw result', () => {
    const prompt = retrievalPrompt({ source, call: source.calls[0], flavor: 'opencode' });
    assert.match(prompt, /ONE execute call/);
    assert.match(prompt, /tools\.figma\.get_metadata\(\{"fileKey":"n5iABADfx4c0Ju4OW6KcmE","nodeId":"72:19984"\}\)/);
    assert.match(prompt, /return \{ result \};/);
    assert.match(prompt, /Server note: Call create_session first\./);
    assert.match(prompt, /only the word DONE/);
  });
  it('tells a Claude worker to call the tool once with exactly the arguments', () => {
    const prompt = retrievalPrompt({ source, call: source.calls[0], flavor: 'claude' });
    assert.match(prompt, /tool get_metadata exactly once with these arguments: \{"fileKey"/);
    assert.match(prompt, /Do not summarise, trim, rewrite or explain/);
    assert.doesNotMatch(prompt, /execute/);
  });
});

describe('captureClaude', () => {
  it('returns the tool result of the named MCP tool, its text blocks joined by a newline', () => {
    const found = captureClaude(claudeStream(), 'get_metadata');
    assert.equal(found.isError, false);
    assert.equal(found.text, `${HEADER}\n${TREE}\n${NOTE}`);
  });
  it('ignores results of other tools and returns null when the call never happened', () => {
    assert.equal(captureClaude(claudeStream({ name: 'mcp__figma__get_variable_defs' }), 'get_metadata'), null);
    assert.equal(captureClaude('', 'get_metadata'), null);
    assert.equal(captureClaude('not json at all', 'get_metadata'), null);
  });
  it('flags an error result and accepts a plain string result', () => {
    assert.equal(captureClaude(claudeStream({ content: 'boom', isError: true }), 'get_metadata').isError, true);
    assert.equal(captureClaude(claudeStream({ content: 'plain' }), 'get_metadata').text, 'plain');
  });
});

describe('captureOpenCode', () => {
  const returned = (result) => `${JSON.stringify({ result })}\n\nLogs:\n{"x":1}`;
  it('reads the return value from the first output line of the execute call', () => {
    const found = captureOpenCode(openCodeEvents({ output: returned(`${HEADER}\n${TREE}\n${NOTE}`) }));
    assert.deepEqual(found, { text: `${HEADER}\n${TREE}\n${NOTE}`, isError: false });
  });
  it('is not misled by a log line the tool output cut off', () => {
    const output = `${JSON.stringify({ result: TREE })}\n\nLogs:\n"<frame id=\\"72:19984\\" name=\\"Mobi\n[showing lines 1-5 of 5 (last line cut); full output saved to C:\\x]`;
    assert.equal(captureOpenCode(openCodeEvents({ output })).text, TREE);
  });
  it('keeps a result that is an object as JSON text', () => {
    assert.equal(captureOpenCode(openCodeEvents({ output: returned({ a: 1 }) })).text, '{\n  "a": 1\n}');
  });
  it('treats a null return value as empty', () => {
    assert.equal(captureOpenCode(openCodeEvents({ output: returned(null) })).text, '');
  });
  it('reports a failed execute call', () => {
    const found = captureOpenCode(line({ type: 'tool_use', part: { type: 'tool', tool: 'execute', state: { status: 'error', error: 'Unauthorized' } } }));
    assert.equal(found.isError, true);
    assert.match(found.error, /Unauthorized/);
  });
  it('reads the saved full output when the shown one does not start with JSON', () => {
    const root = tempRoot();
    const saved = join(root, 'tool-output.txt');
    writeFileSync(saved, `${JSON.stringify({ result: TREE })}\n\nLogs:\n`);
    const events = openCodeEvents({ output: 'Error: output too large', metadata: { metadata: { outputPath: saved } } });
    assert.equal(captureOpenCode(events).text, TREE);
  });
  it('ignores other tools and returns null when no execute call completed', () => {
    assert.equal(captureOpenCode(openCodeEvents({ output: returned(TREE), tool: 'read' })), null);
    assert.equal(captureOpenCode(openCodeEvents({ output: 'x', status: 'running' })), null);
  });
});

describe('captureResult', () => {
  it('works on either worker tool output', () => {
    assert.equal(captureResult(claudeStream(), 'get_metadata').text.includes(TREE), true);
    assert.equal(captureResult(openCodeEvents({ output: `${JSON.stringify({ result: TREE })}\n` }), 'get_metadata').text, TREE);
    assert.equal(captureResult('nothing here', 'get_metadata'), null);
  });
});

describe('validateCapture', () => {
  it('accepts a whole metadata tree, with self-closing frames', () => {
    assert.deepEqual(validateCapture(`${HEADER}\n${TREE}`, 'get_metadata'), []);
  });
  it('rejects an empty, null or error result', () => {
    assert.match(validateCapture('', 'get_metadata')[0], /returned nothing/);
    assert.match(validateCapture('null', 'x')[0], /returned nothing/);
    assert.match(validateCapture(undefined, 'x')[0], /returned nothing/);
    assert.match(validateCapture('Error: file not found', 'get_design_context')[0], /answered with an error/);
  });
  it('rejects a metadata tree that was cut off', () => {
    assert.match(validateCapture(TREE.slice(0, TREE.length - '</frame>'.length), 'get_metadata').join('\n'), /cut off: 2 frames opened, 1 closed/);
    assert.match(validateCapture('just text', 'get_metadata').join('\n'), /no frame node/);
  });
  it('only applies the metadata check to that tool', () => {
    assert.deepEqual(validateCapture('export default function A() {}', 'get_design_context'), []);
  });
});

describe('writeCapture and publishCaptures', () => {
  it('keeps captures in the ignored run folder, then publishes them with an index', () => {
    const root = tempRoot();
    const call = GOOD.calls[0];
    const source = { name: 'figma', url: GOOD.url, calls: [{ tool: call.tool, args: call.args, file: call.file }] };
    const record = writeCapture(root, 'figma', call, TREE);
    assert.deepEqual(record, { file: 'mobile-light.txt', chars: TREE.length, sha256: createHash('sha256').update(TREE).digest('hex') });
    assert.equal(readFileSync(join(root, CAPTURE_DIR, 'figma', 'mobile-light.txt'), 'utf8'), TREE);
    assert.equal(existsSync(join(root, SAVED_DIR)), false, 'nothing reaches the project until every call is done');
    const written = publishCaptures(root, [source], { 'figma:mobile-light.txt': record }, { workerTool: 'opencode', at: '2026-11-27T12:00:00.000Z' });
    assert.deepEqual(written, [join(SAVED_DIR, 'figma')]);
    assert.equal(readFileSync(join(root, SAVED_DIR, 'figma', 'mobile-light.txt'), 'utf8'), TREE);
    const index = JSON.parse(readFileSync(join(root, SAVED_DIR, 'figma', 'index.json'), 'utf8'));
    assert.equal(index.capturedBy, 'opencode');
    assert.equal(index.capturedAt, '2026-11-27T12:00:00.000Z');
    assert.deepEqual(index.calls[0], { tool: 'get_metadata', args: { fileKey: FILE_KEY, nodeId: '72:19984' }, file: 'mobile-light.txt', chars: TREE.length, sha256: record.sha256 });
  });
  it('marks an outline in the index and lists the files of its parts', () => {
    const root = tempRoot();
    const parent = { tool: 'get_design_context', args: { fileKey: FILE_KEY, nodeId: '72:18550' }, file: 'hero-visual.txt' };
    const [child] = childCalls(OUTLINE, parent);
    const source = { name: 'figma', url: GOOD.url, calls: [parent, child] };
    const records = {
      'figma:hero-visual.txt': { ...writeCapture(root, 'figma', parent, OUTLINE), sparse: true, children: [child.file] },
      [`figma:${child.file}`]: writeCapture(root, 'figma', child, 'export default function Phone() {}'),
    };
    publishCaptures(root, [source], records, { at: '2026-11-28T12:00:00.000Z' });
    const index = JSON.parse(readFileSync(join(root, SAVED_DIR, 'figma', 'index.json'), 'utf8'));
    assert.equal(index.calls[0].sparse, true);
    assert.deepEqual(index.calls[0].children, [child.file]);
    assert.equal(index.calls[0].ownValuesSaved, false);
    assert.equal(index.calls[1].parent, 'hero-visual.txt');
    assert.equal(index.calls[1].sparse, undefined);
  });
});

// What the Figma server returns for a node it calls too large: the outline (two spaces per level) and a closing sentence.
const SPARSE_SENTENCE = 'IMPORTANT: The design was too large to fit into context with get_design_context. Instead you have received a sparse metadata response, you MUST call get_design_context on the IDs of the sublayers to get the full code. Split up the calls to ensure the sublayers do not also exceed the context limit.';
const OUTLINE = [
  '<frame id="72:18550" name="Visual" x="760" y="96" width="560" height="760">',
  '  <frame id="72:18551" name="Phone · Company detail" x="210" y="0" width="380" height="864">',
  '    <frame id="72:18552" name="Screen" x="10" y="10" width="360" height="844" />',
  '  </frame>',
  '  <frame id="72:18606" name="Phone · Final verdict" x="0" y="60" width="380" height="864">',
  '    <frame id="72:18607" name="Screen" x="10" y="10" width="360" height="844" />',
  '  </frame>',
  '</frame>',
].join('\n') + SPARSE_SENTENCE;

describe('iconsInSources and iconsMissingFromPlan', () => {
  const save = (root, files) => {
    mkdirSync(join(root, SAVED_DIR, 'figma'), { recursive: true });
    for (const [name, text] of Object.entries(files)) writeFileSync(join(root, SAVED_DIR, 'figma', name), text);
  };
  it('reads the icon names of an outline and of code, sorted and once each, from the saved .txt files only', () => {
    const root = tempRoot();
    save(root, {
      'outline.txt': '<frame id="1:1" name="Row" x="0" y="0" width="1" height="1">\n  <instance id="1:2" name="icon/check-thin" x="0" y="0" width="1" height="1" />\n  <instance id="1:3" name="icon/Back" x="0" y="0" width="1" height="1" />\n</frame>',
      'code.txt': '<div data-node-id="2:1" data-name="icon/check-thin" />\n<div data-name="icon/sparkle" />\n<div data-name="Not an icon" />',
      'index.json': '{"note": "name=\\"icon/ignored\\""}',
    });
    assert.deepEqual(iconsInSources(root), ['back', 'check-thin', 'sparkle']);
  });
  it('finds nothing without saved sources, and does not throw on a stray file in the folder', () => {
    const root = tempRoot();
    assert.deepEqual(iconsInSources(root), []);
    mkdirSync(join(root, SAVED_DIR), { recursive: true });
    writeFileSync(join(root, SAVED_DIR, 'readme.md'), 'not a source folder');
    assert.deepEqual(iconsInSources(root), []);
  });
  it('lists the names the plan does not mention as a word: check does not cover check-thin', () => {
    const plan = 'Icons: search, sun, moon, plus, sparkle, check, x, dash, back, chevron.';
    assert.deepEqual(iconsMissingFromPlan(['back', 'check', 'check-thin', 'pulse', 'sparkle'], plan), ['check-thin', 'pulse']);
    assert.deepEqual(iconsMissingFromPlan(['check-thin'], 'also the check-thin icon'), []);
    assert.deepEqual(iconsMissingFromPlan(['x'], ''), ['x']);
    assert.deepEqual(iconsMissingFromPlan([], 'anything'), []);
  });
});

describe('ensureExcluded: the saved design values stay out of git', () => {
  const repo = async () => {
    const { spawnSync } = await import('node:child_process');
    const root = tempRoot();
    const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    writeFileSync(join(root, 'README.md'), 'x');
    git('add', 'README.md');
    git('commit', '-q', '-m', 'first');
    return { root, git };
  };
  const saveSomething = (root) => {
    mkdirSync(join(root, 'design', 'sources', 'figma'), { recursive: true });
    writeFileSync(join(root, 'design', 'sources', 'figma', 'a.txt'), 'raw');
    writeFileSync(join(root, 'design', 'figma-spec.json'), '{}');
  };

  it('adds the patterns to .git/info/exclude: git no longer shows the files, nothing tracked changes, and a second call adds nothing', async () => {
    const { root, git } = await repo();
    saveSomething(root);
    assert.match(git('status', '--porcelain').stdout, /\?\? design\//);
    assert.deepEqual(ensureExcluded(root, ['design/sources/', 'design/figma-spec.json']), ['design/sources/', 'design/figma-spec.json']);
    assert.equal(git('status', '--porcelain').stdout.trim(), '', 'git shows nothing');
    assert.equal(git('diff', '--stat').stdout.trim(), '', 'no tracked file changed');
    assert.deepEqual(ensureExcluded(root, ['design/sources/', 'design/figma-spec.json']), []);
    assert.deepEqual(ensureExcluded(root, ['/design/sources']), [], 'the same pattern written another way is the same pattern');
    assert.equal(readFileSync(join(root, '.git', 'info', 'exclude'), 'utf8').match(/design\/sources\//g).length, 1);
    assert.notEqual(git('add', '-A').status, 99);
    assert.equal(git('diff', '--cached', '--name-only').stdout.trim(), '', 'git add -A takes none of the saved files');
  });

  it('keeps what the exclude file already holds and its line endings, and writes its comment once', async () => {
    const { root } = await repo();
    const file = join(root, '.git', 'info', 'exclude');
    writeFileSync(file, '*.log\r\nnotes.txt');
    assert.deepEqual(ensureExcluded(root, ['design/sources/']), ['design/sources/']);
    assert.deepEqual(ensureExcluded(root, ['design/figma-spec.json']), ['design/figma-spec.json']);
    const text = readFileSync(file, 'utf8');
    assert.ok(text.startsWith('*.log\r\nnotes.txt\r\n# Design inputs of a factory run'), 'the old lines stay and a line is not glued to the next');
    assert.match(text, /design\/sources\/\r\ndesign\/figma-spec\.json\r\n$/);
    assert.equal(text.split('# Design inputs of a factory run').length - 1, 1);
    assert.equal(/[^\r]\n/.test(text), false, 'every line ends the way the file did');
  });

  it('does the same for a linked worktree, which shares the exclude file of its repository', async () => {
    const { spawnSync } = await import('node:child_process');
    const { root, git } = await repo();
    const other = join(tempRoot(), 'wt');
    assert.equal(git('worktree', 'add', '-q', '-b', 'second', other).status, 0);
    saveSomething(other);
    assert.match(spawnSync('git', ['status', '--porcelain'], { cwd: other, encoding: 'utf8' }).stdout, /\?\? design\//);
    assert.deepEqual(ensureExcluded(other, ['design/sources/', 'design/figma-spec.json']).length, 2);
    assert.equal(spawnSync('git', ['status', '--porcelain'], { cwd: other, encoding: 'utf8' }).stdout.trim(), '');
    saveSomething(root);
    assert.equal(git('status', '--porcelain').stdout.trim(), '', 'the main checkout is covered by the same file');
  });

  it('does nothing outside a git repository', () => {
    assert.deepEqual(ensureExcluded(tempRoot(), ['design/sources/']), []);
  });
});

describe('isSparse and childCalls', () => {
  const call = { tool: 'get_design_context', args: { fileKey: FILE_KEY, nodeId: '72:18550' }, file: 'context-web-1440-light-hero-visual.txt' };
  it('recognises the answer of a node the server calls too large', () => {
    assert.equal(isSparse(OUTLINE, 'get_design_context'), true);
  });
  it('does not take whole code, metadata or other tools for an outline', () => {
    assert.equal(isSparse('export default function Phone() { return <div /> }', 'get_design_context'), false);
    assert.equal(isSparse(TREE, 'get_metadata'), false);
    assert.equal(isSparse(OUTLINE, 'get_metadata'), false, 'a metadata tool answers with an outline by design');
    assert.equal(isSparse('', 'get_design_context'), false);
  });
  it('asks for each direct child of the outline, and only those', () => {
    const calls = childCalls(OUTLINE, call);
    assert.deepEqual(calls.map((child) => child.args.nodeId), ['72:18551', '72:18606']);
    assert.deepEqual(calls.map((child) => child.file), ['context-web-1440-light-hero-visual--72-18551.txt', 'context-web-1440-light-hero-visual--72-18606.txt']);
    assert.deepEqual(calls[0].args, { fileKey: FILE_KEY, nodeId: '72:18551' });
    assert.equal(calls[0].tool, 'get_design_context');
    assert.equal(calls[0].parent, call.file);
    assert.equal(calls[0].depth, 1);
  });
  it('counts one level deeper for the parts of a part', () => {
    const [phone] = childCalls(OUTLINE, call);
    assert.equal(childCalls(OUTLINE, phone)[0].depth, 2);
  });
  it('asks for the first of several self-closing instances with one name, and lists the others as skipped', () => {
    const table = [
      '<frame id="72:18661" name="Table" x="0" y="0" width="336" height="427">',
      '  <instance id="72:18662" name="Table header / Final" x="1" y="1" width="600" height="44" />',
      '  <instance id="72:18663" name="Table row / Final" x="1" y="45" width="600" height="48" />',
      '  <instance id="72:18664" name="Table row / Final" x="1" y="93" width="600" height="48" />',
      '  <instance id="72:18665" name="Table row / Final" x="1" y="141" width="600" height="48" />',
      '  <frame id="72:18700" name="Footer" x="0" y="0" width="1" height="1" />',
      '  <frame id="72:18701" name="Footer" x="0" y="0" width="1" height="1" />',
      '  <instance id="72:18702" name="Card" x="0" y="0" width="1" height="1">',
      '    <text id="72:18703" name="Title" x="0" y="0" width="1" height="1" />',
      '  </instance>',
      '  <instance id="72:18704" name="Card" x="0" y="0" width="1" height="1">',
      '    <text id="72:18705" name="Title" x="0" y="0" width="1" height="1" />',
      '  </instance>',
      '</frame>',
    ].join('\n') + SPARSE_SENTENCE;
    const { calls, skipped } = childPlan(table, call);
    assert.deepEqual(calls.map((child) => child.args.nodeId), ['72:18662', '72:18663', '72:18700', '72:18701', '72:18702', '72:18704'], 'frames and instances with parts of their own are never merged');
    assert.deepEqual(skipped, [{ nodeId: '72:18664', name: 'Table row / Final' }, { nodeId: '72:18665', name: 'Table row / Final' }]);
    assert.deepEqual(childCalls(table, call).map((child) => child.args.nodeId), calls.map((child) => child.args.nodeId), 'childCalls is the calls of the plan');
  });
  it('skips a file name that is already used and an outline without parts', () => {
    assert.deepEqual(childCalls(OUTLINE, call, new Set(['context-web-1440-light-hero-visual--72-18551.txt'])).map((child) => child.args.nodeId), ['72:18606']);
    assert.deepEqual(childCalls('nothing like an outline', call), []);
    assert.deepEqual(childCalls('<frame id="1:1" name="Leaf" x="0" y="0" width="1" height="1" />' + SPARSE_SENTENCE, call), []);
  });
});

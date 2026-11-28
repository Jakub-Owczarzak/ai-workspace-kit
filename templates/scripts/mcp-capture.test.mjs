import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CAPTURE_DIR, SAVED_DIR, SOURCES_FILE, captureClaude, captureOpenCode, captureResult, loadSources, publishCaptures, retrievalPrompt, validateCapture, writeCapture } from './mcp-capture.mjs';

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
});

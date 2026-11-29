import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSources, retrievalPrompt } from './mcp-capture.mjs';

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});
const projectWith = (sources) => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-server-'));
  roots.push(root);
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(join(root, '.claude', 'sources.json'), JSON.stringify({ sources }));
  return root;
};
const call = { tool: 'get_design_context', args: { fileKey: 'K', nodeId: '1:1' }, file: 'a.txt' };
const source = (more = {}) => ({ name: 'figma-main-view', url: 'https://mcp.figma.com/mcp', instructions: 'Call create_session first.', calls: [call], ...more });

// The login of an MCP server is kept under the name the server is known by. `server` lets a source save its captures in a folder of
// its own (design/sources/<name>/) while it uses a server that is already logged in under another name.
describe('"server" of a source', () => {
  it('is optional: without it the source has no server field and uses its own name', () => {
    const loaded = loadSources(projectWith([source()]));
    assert.deepEqual(loaded.problems, []);
    assert.equal('server' in loaded.sources[0], false);
  });
  it('is kept when it is given', () => {
    const loaded = loadSources(projectWith([source({ server: 'figma' })]));
    assert.deepEqual(loaded.problems, []);
    assert.equal(loaded.sources[0].name, 'figma-main-view');
    assert.equal(loaded.sources[0].server, 'figma');
  });
  it('must be a plain name', () => {
    for (const bad of ['Figma', 'my server', '', '../x']) {
      const { problems } = loadSources(projectWith([source({ server: bad })]));
      assert.match(problems.join('\n'), /"server" must be lower-case letters, digits and dashes/, JSON.stringify(bad));
    }
  });
  it('is the name the worker is told to use, for Claude and for OpenCode, and the source name when there is none', () => {
    const withServer = { ...source(), server: 'figma' };
    assert.match(retrievalPrompt({ source: withServer, call, flavor: 'claude' }), /MCP server "figma"\. Call its tool get_design_context/);
    assert.doesNotMatch(retrievalPrompt({ source: withServer, call, flavor: 'claude' }), /figma-main-view/);
    assert.match(retrievalPrompt({ source: withServer, call, flavor: 'opencode' }), /MCP server "figma"\. Use ONE execute call[\s\S]*tools\.figma\.get_design_context\(/);
    assert.match(retrievalPrompt({ source: source(), call, flavor: 'claude' }), /MCP server "figma-main-view"/);
    assert.match(retrievalPrompt({ source: source(), call, flavor: 'opencode' }), /tools\.figma-main-view\.get_design_context\(/);
  });
});

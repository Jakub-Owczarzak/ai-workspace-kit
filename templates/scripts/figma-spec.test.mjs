import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RAW_FILE, SPEC_FILE, buildSpec, connectSources, fetchNodes, parseSourcesLine, saveSpec, specSummary } from './figma-spec.mjs';

const FILE_KEY = 'n5iABADfx4c0Ju4OW6KcmE';
const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});
const tempRoot = () => {
  const root = mkdtempSync(join(tmpdir(), 'figma-spec-'));
  roots.push(root);
  return root;
};

// The shape of GET /v1/files/:key/nodes, with the values read from the Valuation app's mobile 360 frame.
const accent = { r: 36 / 255, g: 80 / 255, b: 208 / 255, a: 1 };
const box = (x, y, width, height) => ({ x, y, width, height });
const text = (id, name, abs, style, characters, extra = {}) => ({
  id, name, type: 'TEXT', absoluteBoundingBox: abs, characters, style, fills: [{ type: 'SOLID', color: accent }], ...extra,
});
const ANSWER = {
  name: 'Valuation APP',
  nodes: {
    '72:19984': {
      document: {
        id: '72:19984', name: 'Mobile 360 · Home page · Light', type: 'FRAME', absoluteBoundingBox: box(540, 5608, 360, 5253.28),
        children: [
          {
            id: '72:19993', name: 'Hero', type: 'FRAME', absoluteBoundingBox: box(540, 5712, 360, 1090.68),
            children: [
              text('72:19997', 'Headline', box(556, 5784, 328, 114),
                { fontFamily: 'Manrope', fontWeight: 800, fontSize: 34, lineHeightPx: 38.08, letterSpacing: -0.68 }, 'Eleven valuation strategies. One clear verdict.'),
              {
                id: '72:20002', name: 'Phone', type: 'FRAME', absoluteBoundingBox: box(556, 6131, 328, 623.68),
                children: [
                  { id: '72:20003', name: 'Device', type: 'FRAME', absoluteBoundingBox: box(582.4, 6131, 275.2, 623.68), cornerRadius: 40, fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1, a: 1 } }] },
                ],
              },
            ],
          },
          {
            id: '72:20249', name: 'FAQ', type: 'FRAME', absoluteBoundingBox: box(540, 9883.28, 360, 521), layoutMode: 'VERTICAL', itemSpacing: 8, paddingTop: 48, paddingLeft: 16,
            children: [
              text('72:20251', 'Eyebrow', box(556, 9931.28, 27, 17),
                { fontFamily: 'Manrope', fontWeight: 700, fontSize: 13, lineHeightPx: 16.9, letterSpacing: 1.04, textCase: 'UPPER' }, 'FAQ'),
              text('72:20252', 'Title', box(556, 9956.28, 328, 31),
                { fontFamily: 'Manrope', fontWeight: 800, fontSize: 26, lineHeightPx: 30.68, letterSpacing: -0.52 }, 'Questions, answered'),
              text('72:20300', 'Eyebrow', box(556, 10100, 72, 17),
                { fontFamily: 'Manrope', fontWeight: 700, fontSize: 13, lineHeightPx: 16.9, letterSpacing: 1.04, textCase: 'UPPER' }, 'FEATURES', { visible: false }),
            ],
          },
        ],
      },
    },
  },
};
const find = (node, id) => (node.id === id ? node : (node.children ?? []).map((child) => find(child, id)).find(Boolean));
const specOf = () => buildSpec({ fileKey: FILE_KEY, nodes: ['72:19984'], answer: ANSWER, fetchedAt: '2026-11-27T12:00:00.000Z' });

describe('parseSourcesLine', () => {
  it('reads the file key and the node ids', () => {
    const plan = `# Plan\n- Sources: figma ${FILE_KEY} nodes 89:23016, 0:1\n- Design: design/home`;
    assert.deepEqual(parseSourcesLine(plan), { fileKey: FILE_KEY, nodes: ['89:23016', '0:1'], line: `- Sources: figma ${FILE_KEY} nodes 89:23016, 0:1` });
  });
  it('accepts the dash form of a node id from a Figma link and drops duplicates', () => {
    assert.deepEqual(parseSourcesLine(`- Sources: figma ${FILE_KEY} node 89-23016 89:23016`).nodes, ['89:23016']);
  });
  it('returns null when the plan names no source, so a plan without the line is untouched', () => {
    assert.equal(parseSourcesLine('# Plan\n- Design: design/home'), null);
    assert.equal(parseSourcesLine(''), null);
    assert.equal(parseSourcesLine(undefined), null);
  });
  it('flags a line without a usable file key', () => {
    assert.deepEqual(parseSourcesLine('- Sources: figma abc nodes 1:2'), { fileKey: '', nodes: [], line: '- Sources: figma abc nodes 1:2' });
  });
});

describe('buildSpec: exact values, positions relative to the parent', () => {
  it('keeps the phone and the column as separate nodes with their own widths', () => {
    const spec = specOf();
    const phone = find(spec.frames[0], '72:20002');
    const device = find(spec.frames[0], '72:20003');
    assert.equal(phone.width, 328);
    assert.equal(device.width, 275.2);
    assert.equal(device.height, 623.68);
    assert.equal(device.x, 26.4);
    assert.equal(phone.x, 16);
    assert.equal(phone.y, 419);
  });
  it('holds letter spacing as the px Figma renders, never the percent', () => {
    const spec = specOf();
    assert.equal(find(spec.frames[0], '72:20251').text.letterSpacingPx, 1.04);
    assert.equal(find(spec.frames[0], '72:19997').text.letterSpacingPx, -0.68);
    assert.equal(find(spec.frames[0], '72:19997').text.fontSize, 34);
    assert.match(spec.units.letterSpacing, /computed pixels/);
  });
  it('keeps the top node at its canvas position', () => {
    const top = specOf().frames[0];
    assert.equal(top.x, 540);
    assert.equal(top.y, 5608);
    assert.equal(top.width, 360);
  });
  it('lists each distinct text style once with its uses and example nodes, most used first', () => {
    const { textStyles } = specOf();
    assert.equal(textStyles.length, 3);
    assert.deepEqual(textStyles[0], {
      fontFamily: 'Manrope', fontWeight: 700, fontSize: 13, lineHeightPx: 16.9, lineHeightRatio: 1.3, letterSpacingPx: 1.04, textCase: 'UPPER', uses: 2, nodes: ['72:20251', '72:20300'],
    });
    assert.deepEqual(textStyles.map((style) => style.fontSize), [13, 34, 26]);
  });
  it('records colour, radius, auto layout and hidden nodes', () => {
    const spec = specOf();
    assert.equal(find(spec.frames[0], '72:20003').fill, '#ffffff');
    assert.equal(find(spec.frames[0], '72:20003').cornerRadius, 40);
    assert.equal(find(spec.frames[0], '72:20251').text.color, '#2450d0');
    assert.deepEqual(find(spec.frames[0], '72:20249').layout, { mode: 'VERTICAL', gap: 8, paddingTop: 48, paddingLeft: 16 });
    assert.equal(find(spec.frames[0], '72:20300').visible, false);
  });
  it('names its source so a later reader knows where the numbers came from', () => {
    assert.deepEqual(specOf().source, { tool: 'figma-rest-api', fileKey: FILE_KEY, fileName: 'Valuation APP', nodes: ['72:19984'], fetchedAt: '2026-11-27T12:00:00.000Z' });
  });
});

const respond = (status, body) => async () => ({
  ok: status >= 200 && status < 300, status, json: async () => body, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});

describe('fetchNodes', () => {
  it('asks for the nodes with the token in a header and not in the address', async () => {
    let seen;
    const fetchImpl = async (url, init) => {
      seen = { url, init };
      return respond(200, ANSWER)();
    };
    const answer = await fetchNodes({ fileKey: FILE_KEY, nodes: ['72:19984'], token: 'secret-token', fetchImpl });
    assert.equal(answer.name, 'Valuation APP');
    assert.ok(seen.url.startsWith(`https://api.figma.com/v1/files/${FILE_KEY}/nodes?ids=72%3A19984`));
    assert.equal(seen.init.headers['X-Figma-Token'], 'secret-token');
    assert.ok(!seen.url.includes('secret-token'));
  });
  it('names the cause of each failure', async () => {
    const run = (status) => fetchNodes({ fileKey: FILE_KEY, nodes: ['1:2'], token: 't', fetchImpl: respond(status, 'x') });
    await assert.rejects(run(403), /token.*403/);
    await assert.rejects(run(404), /not found \(404\)/);
    await assert.rejects(run(429), /rate limit/);
    await assert.rejects(run(500), /answered 500/);
  });
  it('fails when a requested node is not in the answer', async () => {
    await assert.rejects(fetchNodes({ fileKey: FILE_KEY, nodes: ['72:19984', '9:9'], token: 't', fetchImpl: respond(200, ANSWER) }), /no node 9:9/);
  });
  it('fails clearly when Figma cannot be reached', async () => {
    await assert.rejects(fetchNodes({ fileKey: FILE_KEY, nodes: ['1:2'], token: 't', fetchImpl: async () => { throw new Error('getaddrinfo ENOTFOUND'); } }), /Could not reach Figma \(getaddrinfo ENOTFOUND\)/);
  });
});

const PLAN = `# Plan\n- Sources: figma ${FILE_KEY} nodes 72:19984\n`;
describe('connectSources', () => {
  it('does nothing for a plan with no Sources line', async () => {
    assert.deepEqual(await connectSources({ planText: '# Plan', env: {} }), { skipped: true });
  });
  it('stops once, with the fix, when the token is missing', async () => {
    const result = await connectSources({ planText: PLAN, env: {} });
    assert.equal(result.ok, false);
    assert.match(result.reason, /FIGMA_TOKEN environment variable is not set/);
    assert.match(result.next, /file_content:read/);
    assert.match(result.next, /start the script again/);
  });
  it('stops on a Sources line without a node', async () => {
    const result = await connectSources({ planText: `- Sources: figma ${FILE_KEY}`, env: { FIGMA_TOKEN: 't' } });
    assert.equal(result.ok, false);
    assert.match(result.reason, /at least one node id/);
  });
  it('returns the spec and the raw answer on success', async () => {
    const result = await connectSources({ planText: PLAN, env: { FIGMA_TOKEN: 't' }, fetchImpl: respond(200, ANSWER), now: '2026-11-27T12:00:00.000Z' });
    assert.equal(result.ok, true);
    assert.equal(find(result.spec.frames[0], '72:20003').width, 275.2);
    assert.equal(result.raw.name, 'Valuation APP');
  });
  it('turns a rejected token into a stop, never printing the token', async () => {
    const result = await connectSources({ planText: PLAN, env: { FIGMA_TOKEN: 'super-secret-value' }, fetchImpl: respond(403, 'nope') });
    assert.equal(result.ok, false);
    assert.match(result.reason, /rejected the token/);
    assert.ok(!JSON.stringify(result).includes('super-secret-value'));
  });
});

describe('saveSpec and specSummary', () => {
  it('writes the tracked spec and the raw answer', () => {
    const root = tempRoot();
    const spec = specOf();
    const saved = saveSpec(root, { spec, raw: ANSWER });
    assert.deepEqual(saved, { spec: SPEC_FILE, raw: RAW_FILE });
    assert.deepEqual(JSON.parse(readFileSync(join(root, SPEC_FILE), 'utf8')), spec);
    assert.ok(existsSync(join(root, RAW_FILE)));
  });
  it('summarises every text style with its exact numbers for a worker prompt', () => {
    const summary = specSummary(specOf());
    assert.match(summary, /Manrope 700, size 13, line height 16.9 px, letter spacing 1.04 px, UPPER \(2 uses, e.g. node 72:20251\)/);
    assert.match(summary, /Manrope 800, size 34, line height 38.08 px, letter spacing -0.68 px/);
    assert.match(summary, /never numbers from prose/);
  });
});

// Tests for R2: the design nodes of the whole plan are one list. Every node a bucket names under "Design nodes" or "Design images" is
// read with the Sources line, a node that is already inside a saved frame is not read twice, and a refresh never drops an earlier node.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { connectSources, extraNodesFor, missingDesignNodes, planDesignNodes } from './figma-spec.mjs';

const FILE_KEY = 'n5iABADfx4c0Ju4OW6KcmE';
const PLAN = [
  '# Plan',
  `- Sources: figma ${FILE_KEY} nodes 89:23000, 89:23001`,
  '**Bucket 1: One**',
  '- Design nodes: 37:3811, 37:4878',
  '- Design images: 37:3811 = web-1920-dark, 206-42918 = searchresults-web-1920-dark',
  '**Bucket 2: Two**',
  '- Design nodes: all',
  '**Bucket 3: Three**',
  '- Design nodes: 57:15730',
  '',
].join('\n');

const node = (id, children = []) => ({ id, name: `Frame ${id}`, type: 'FRAME', absoluteBoundingBox: { x: 0, y: 0, width: 100, height: 100 }, children });
// A stand-in for the Figma nodes endpoint: it answers every requested id, and remembers what was asked.
const figma = (known = null) => {
  const asked = [];
  const fetchImpl = async (url) => {
    const ids = decodeURIComponent(new URL(url).searchParams.get('ids')).split(',');
    asked.push(ids);
    const nodes = {};
    for (const id of ids) if (!known || known.includes(id)) nodes[id] = { document: node(id), styles: {} };
    return { ok: true, status: 200, json: async () => ({ name: 'File', version: '1', lastModified: 'now', nodes }), text: async () => '' };
  };
  return { fetchImpl, asked };
};
// A saved spec: the frames of what was read, and the ids it was read with.
const spec = (nodes, nested = {}) => ({ source: { fileKey: FILE_KEY, nodes }, textStyles: [], frames: nodes.map((id) => node(id, (nested[id] ?? []).map((child) => node(child)))) });

describe('planDesignNodes', () => {
  it('lists the nodes of every "Design nodes" and "Design images" line, in colon form, without repeats', () => {
    assert.deepEqual(planDesignNodes(PLAN), ['37:3811', '37:4878', '206:42918', '57:15730']);
  });

  it('ignores "Design nodes: all" and a plan without nodes', () => {
    assert.deepEqual(planDesignNodes('- Design nodes: all\n'), []);
    assert.deepEqual(planDesignNodes('# Plan only\n'), []);
    assert.deepEqual(planDesignNodes(undefined), []);
  });
});

describe('missingDesignNodes', () => {
  it('is every node of the plan when nothing is saved', () => {
    assert.deepEqual(missingDesignNodes(PLAN, null), ['37:3811', '37:4878', '206:42918', '57:15730']);
  });

  it('does not count a node that is inside a saved frame, and is empty when the plan names none', () => {
    const saved = spec(['89:23000', '89:23001'], { '89:23000': ['37:3811', '37:4878', '57:15730'] });
    assert.deepEqual(missingDesignNodes(PLAN, saved), ['206:42918']);
    assert.deepEqual(missingDesignNodes('# nothing', saved), []);
  });
});

describe('extraNodesFor', () => {
  it('keeps the nodes the saved spec was read with, and adds the missing ones, so a refresh drops nothing', () => {
    const saved = spec(['89:23000', '89:23001', '206:42918'], { '89:23000': ['37:3811', '37:4878', '57:15730'] });
    assert.deepEqual(extraNodesFor(PLAN.replace('57:15730', '57:15730, 190:16578'), saved), ['89:23000', '89:23001', '206:42918', '190:16578']);
  });
});

describe('connectSources with extra nodes', () => {
  it('reads the Sources nodes and the extra ones in one call, and reports which extras it read', async () => {
    const { fetchImpl, asked } = figma();
    const result = await connectSources({ planText: PLAN, env: { FIGMA_TOKEN: 't' }, fetchImpl, extraNodes: ['206:42918', '190:16578'] });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(asked, [['89:23000', '89:23001', '206:42918', '190:16578']]);
    assert.deepEqual(result.extraNodes, ['206:42918', '190:16578']);
    assert.deepEqual(result.spec.frames.map((frame) => frame.id), ['89:23000', '89:23001', '206:42918', '190:16578']);
  });

  it('leaves out an extra the Sources line already names, a repeat and a malformed id', async () => {
    const { fetchImpl, asked } = figma();
    const result = await connectSources({ planText: PLAN, env: { FIGMA_TOKEN: 't' }, fetchImpl, extraNodes: ['89:23000', '206-42918', '206:42918', 'not a node'] });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(asked, [['89:23000', '89:23001', '206:42918']]);
  });

  it('stops with the id and where to look when Figma has no such node', async () => {
    const { fetchImpl } = figma(['89:23000', '89:23001']);
    const result = await connectSources({ planText: PLAN, env: { FIGMA_TOKEN: 't' }, fetchImpl, extraNodes: ['9:9'] });
    assert.equal(result.ok, false);
    assert.match(result.reason, /Figma has no node 9:9 in this file: check the Sources line and the "Design nodes" lines/);
  });

  it('still reads only the Sources line without extras, as before', async () => {
    const { fetchImpl, asked } = figma();
    const result = await connectSources({ planText: PLAN, env: { FIGMA_TOKEN: 't' }, fetchImpl });
    assert.equal(result.ok, true);
    assert.deepEqual(asked, [['89:23000', '89:23001']]);
    assert.deepEqual(result.extraNodes, []);
  });
});

import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { designImagesCommand } from './figma-spec.mjs';

const KEY = 'n5iABADfx4c0Ju4OW6KcmE';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('x')]);
const SCRIPT = fileURLToPath(new URL('./figma-spec.mjs', import.meta.url));

const cleanup = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()();
});
const tempRoot = (planBlock, { sources = true } = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'design-images-cmd-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const header = sources ? `- Sources: figma ${KEY} nodes 1:1, 2:2\n` : '';
  writeFileSync(join(root, 'PLAN.md'), `# Plan: x\n\n## Intent Anchor\n\n**Goal:** x\n\n${header}\n## Bucket map\n\n| # | Bucket | Output | Status |\n|---|---|---|---|\n| 1 | Shell | x | todo |\n\n## Current bucket\n\n**Bucket 1: Shell**\n- Goal: x\n- Done when: x\n- E2E: yes\n${planBlock}\n`);
  return root;
};
async function figma() {
  const asked = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname.startsWith('/img/')) return response.writeHead(200).end(PNG);
    asked.push({ path: url.pathname, ids: url.searchParams.get('ids'), token: request.headers['x-figma-token'] });
    const images = Object.fromEntries(url.searchParams.get('ids').split(',').map((id) => [id, `http://127.0.0.1:${server.address().port}/img/${id.replace(':', '-')}`]));
    return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ err: null, images }));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  cleanup.push(() => server.close());
  return { asked, base: `http://127.0.0.1:${server.address().port}/v1` };
}
const quiet = async (fn) => {
  const log = console.log;
  const error = console.error;
  const said = [];
  console.log = (...parts) => said.push(parts.join(' '));
  console.error = (...parts) => said.push(parts.join(' '));
  try {
    return { code: await fn(), said: said.join('\n') };
  } finally {
    console.log = log;
    console.error = error;
  }
};

const BLOCK = '- Design: design/main-view/shell\n- Design images: 1:1 = mobile-360-dark, 2:2 = mobile-360-light';

// The manager (the /wk-run-factory skill) does not run the driver's bucket loop: it runs this command before it treats an empty
// Design folder as a stop.
describe('design-images command (for a manager that is not the driver)', () => {
  it('exports the images of the bucket into its Design folder, the file key coming from the plan', async () => {
    const stand = await figma();
    const root = tempRoot(BLOCK);
    const { code, said } = await quiet(() => designImagesCommand(['--bucket', '1', '--root', root], { FIGMA_TOKEN: 't', FIGMA_API_BASE: stand.base }));
    assert.equal(code, 0, said);
    assert.match(said, /Exported 2 reference image\(s\) from Figma into design\/main-view\/shell: mobile-360-dark\.png, mobile-360-light\.png/);
    assert.ok(existsSync(join(root, 'design', 'main-view', 'shell', 'mobile-360-light.png')));
    assert.equal(stand.asked[0].ids, '1:1,2:2');
    assert.equal(stand.asked[0].path, `/v1/images/${KEY}`);
  });
  it('takes the file key of the run state first when there is one', async () => {
    const stand = await figma();
    const root = tempRoot(BLOCK);
    mkdirSync(join(root, '.claude', 'factory'), { recursive: true });
    writeFileSync(join(root, '.claude', 'factory', 'driver-state.json'), JSON.stringify({ buckets: {}, sources: { fileKey: 'FROMSTATE' } }));
    const { code } = await quiet(() => designImagesCommand(['--bucket', '1', '--root', root], { FIGMA_TOKEN: 't', FIGMA_API_BASE: stand.base }));
    assert.equal(code, 0);
    assert.equal(stand.asked[0].path, '/v1/images/FROMSTATE');
  });
  it('exports for a plain plan, whose bucket has only a Figma link and no Design images line', async () => {
    const stand = await figma();
    const root = tempRoot(`- Figma: https://www.figma.com/design/${KEY}/App?node-id=1-1`);
    writeFileSync(join(root, 'AGENTS.md'), '**Commands**\n```\nnpm run e2e       # e2e\n```\n');
    mkdirSync(join(root, '.claude'), { recursive: true });
    writeFileSync(join(root, '.claude', 'workflow.json'), JSON.stringify({ overrides: { 'tests.e2e': 'browser' } }));
    mkdirSync(join(root, 'design'), { recursive: true });
    writeFileSync(join(root, 'design', 'figma-spec.json'), JSON.stringify({ source: { fileKey: KEY }, textStyles: [], frames: [{ id: '1:1', name: 'Mobile 360 · Shell · Dark', type: 'FRAME', width: 360, height: 800, children: [] }] }));
    const { code, said } = await quiet(() => designImagesCommand(['--bucket', '1', '--root', root], { FIGMA_TOKEN: 't', FIGMA_API_BASE: stand.base }));
    assert.equal(code, 0, said);
    assert.match(said, /Exported 1 reference image\(s\) from Figma into design\/shell/);
    assert.equal(stand.asked[0].ids, '1:1');
  });
  it('says nothing is to be done, and exits 0, for a bucket without the line or with the images in place', async () => {
    const stand = await figma();
    const none = tempRoot('- Design: design/x');
    assert.match((await quiet(() => designImagesCommand(['--bucket', '1', '--root', none], { FIGMA_API_BASE: stand.base }))).said, /Nothing to export/);
    const there = tempRoot(BLOCK);
    mkdirSync(join(there, 'design', 'main-view', 'shell'), { recursive: true });
    writeFileSync(join(there, 'design', 'main-view', 'shell', 'mobile-360-dark.png'), 'a');
    writeFileSync(join(there, 'design', 'main-view', 'shell', 'mobile-360-light.png'), 'b');
    const result = await quiet(() => designImagesCommand(['--bucket', '1', '--root', there], { FIGMA_API_BASE: stand.base }));
    assert.equal(result.code, 0);
    assert.equal(stand.asked.length, 0);
  });
  it('exits 1 with the reason and the fix when the token is missing, and 2 without a bucket', async () => {
    const root = tempRoot(BLOCK);
    const missing = await quiet(() => designImagesCommand(['--bucket', '1', '--root', root], {}));
    assert.equal(missing.code, 1);
    assert.match(missing.said, /FIGMA_TOKEN environment variable is not set/);
    assert.match(missing.said, /What to do next: Set FIGMA_TOKEN/);
    assert.equal((await quiet(() => designImagesCommand(['--root', root], {}))).code, 2);
  });
  it('works as a command line: node scripts/figma-spec.mjs design-images --bucket 1', async () => {
    const stand = await figma();
    const root = tempRoot(BLOCK);
    // Asynchronous on purpose: the stand-in server lives in this process and must be free to answer the child.
    const child = await new Promise((done) => {
      const run = spawn(process.execPath, [SCRIPT, 'design-images', '--bucket', '1', '--root', root], { env: { ...process.env, FIGMA_TOKEN: 't', FIGMA_API_BASE: stand.base } });
      let stdout = '';
      let stderr = '';
      run.stdout.on('data', (chunk) => { stdout += chunk; });
      run.stderr.on('data', (chunk) => { stderr += chunk; });
      run.on('close', (status) => done({ status, stdout, stderr }));
    });
    assert.equal(child.status, 0, child.stderr);
    assert.match(child.stdout, /Exported 2 reference image\(s\)/);
    assert.ok(existsSync(join(root, 'design', 'main-view', 'shell', 'mobile-360-dark.png')));
  });
});

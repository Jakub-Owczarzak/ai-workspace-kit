// The static server of the browser tests. Run: node --test e2e-serve.test.mjs
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createStaticServer } from './e2e-serve.mjs';

const root = mkdtempSync(join(tmpdir(), 'e2e-serve-'));
const servers = [];
let base;
let single;

const start = async (options) => {
  const server = createStaticServer(root, options);
  servers.push(server);
  await new Promise((done) => server.listen(0, done));
  return `http://localhost:${server.address().port}`;
};
const get = (url) => fetch(url, { redirect: 'manual' });

before(async () => {
  mkdirSync(join(root, 'assets', 'fonts'), { recursive: true });
  writeFileSync(join(root, 'index.html'), 'home');
  writeFileSync(join(root, 'queue.html'), 'queue');
  writeFileSync(join(root, 'assets', 'fonts', 'a.ttf'), 'font');
  base = await start();
  single = await start({ single: true });
});
after(() => {
  for (const server of servers) server.close();
  rmSync(root, { recursive: true, force: true });
});

describe('the static server', () => {
  it('serves files, nested ones too, with their type', async () => {
    const font = await get(`${base}/assets/fonts/a.ttf`);
    assert.equal(font.headers.get('content-type'), 'font/ttf');
    assert.equal(await font.text(), 'font');
    assert.equal(await (await get(`${base}/`)).text(), 'home');
  });

  it('answers clean addresses', async () => {
    assert.equal(await (await get(`${base}/queue`)).text(), 'queue');
    const moved = await get(`${base}/queue.html?a=1`);
    assert.equal(moved.status, 301);
    assert.equal(moved.headers.get('location'), '/queue?a=1');
  });

  it('says 404 for an unknown address, and answers the home page for it in a single-page export', async () => {
    assert.equal((await get(`${base}/nothing`)).status, 404);
    assert.equal(await (await get(`${single}/nothing`)).text(), 'home');
    assert.equal((await get(`${single}/missing.js`)).status, 404);
  });

  it('survives an address that cannot be read', async () => {
    assert.equal((await get(`${base}/%E0%A4%A`)).status, 400);
    assert.equal((await get(`${base}/queue`)).status, 200);
  });
});

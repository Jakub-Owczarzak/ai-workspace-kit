import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportDesignReferences, fetchReferenceImages, parseImagesLine } from './figma-spec.mjs';

const KEY = 'n5iABADfx4c0Ju4OW6KcmE';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fake image data')]);

const roots = [];
const servers = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
  while (servers.length) servers.pop().close();
});
const tempRoot = () => {
  const root = mkdtempSync(join(tmpdir(), 'design-images-'));
  roots.push(root);
  return root;
};

// A stand-in for api.figma.com and its image storage. `plan` says what each node id gets: a PNG (default), null (cannot render),
// 'text' (a download that is not a PNG) or 'gone' (the download answers 500). `status` makes the API itself fail.
async function figma({ plan = {}, status = 200 } = {}) {
  const requests = [];
  const downloads = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname.startsWith('/img/')) {
      downloads.push({ path: url.pathname, token: request.headers['x-figma-token'] });
      const kind = plan[decodeURIComponent(url.pathname.slice(5))];
      if (kind === 'gone') {
        response.writeHead(500).end('no');
      } else {
        response.writeHead(200, { 'content-type': 'image/png' }).end(kind === 'text' ? Buffer.from('not a png at all') : PNG);
      }
      return;
    }
    requests.push({ url: request.url, token: request.headers['x-figma-token'] });
    if (status !== 200) {
      response.writeHead(status).end('denied');
      return;
    }
    const ids = (url.searchParams.get('ids') ?? '').split(',');
    const images = Object.fromEntries(ids.map((id) => [id, plan[id] === null ? null : `http://127.0.0.1:${server.address().port}/img/${encodeURIComponent(id)}`]));
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ err: null, images }));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  servers.push(server);
  return { requests, downloads, base: `http://127.0.0.1:${server.address().port}/v1` };
}

describe('parseImagesLine', () => {
  it('reads node = name pairs, adds nothing for a .png, and takes the dash form of an id', () => {
    const parsed = parseImagesLine('- Goal: x\n- Design images: 28:11 = mobile-360-dark, 30-275 -> mobile-360-light.png; 5:1 => sort-web-1440-dark\n');
    assert.deepEqual(parsed.problems, []);
    assert.deepEqual(parsed.images, [{ node: '28:11', name: 'mobile-360-dark' }, { node: '30:275', name: 'mobile-360-light' }, { node: '5:1', name: 'sort-web-1440-dark' }]);
  });
  it('is null without the line, so a bucket that has none is untouched', () => {
    assert.equal(parseImagesLine('- Design: design/home\n- Goal: x'), null);
    assert.equal(parseImagesLine(undefined), null);
  });
  it('takes "none" as a bucket that exports nothing on purpose, and still stops on a sentence', () => {
    for (const text of ['none', 'None', 'none.', 'n/a']) assert.deepEqual(parseImagesLine(`- Design images: ${text}\n`), { images: [], problems: [], none: true }, text);
    const sentence = parseImagesLine('- Design images: (exported by the earlier buckets; this bucket only pairs them)');
    assert.equal(sentence.none, undefined);
    assert.match(sentence.problems[0], /is not "<node id> = <image name>"/);
    assert.equal(parseImagesLine('- Design images: none, 1:1 = mobile-360-dark').none, undefined, 'none with pairs is a problem, not none');
    assert.ok(parseImagesLine('- Design images: none, 1:1 = mobile-360-dark').problems.length > 0);
  });
  it('names each problem: a part that is not a pair, a name the design guard would ignore, a name used twice, an empty line', () => {
    assert.match(parseImagesLine('- Design images: 28:11').problems[0], /"28:11" is not "<node id> = <image name>"/);
    assert.match(parseImagesLine('- Design images: 28:11 = landscape-740-dark').problems[0], /does not end in <device>-<width>-<theme>.*would ignore it/);
    assert.match(parseImagesLine('- Design images: 28:11 = mobile-360').problems[0], /does not end in <device>/);
    assert.match(parseImagesLine('- Design images: 1:1 = mobile-360-dark, 2:2 = Mobile-360-Dark').problems[0], /used for two nodes/);
    assert.match(parseImagesLine('- Design images:   ').problems[0], /names no image/);
  });
  it('accepts every device word and both themes, with a prefix', () => {
    const line = '- Design images: 1:1 = web-1440-light, 2:2 = desktop-1280-dark, 3:3 = phone-360-dark, 4:4 = mobile-740-light, 5:5 = tablet-768-light, 6:6 = column-web-1440-dark';
    assert.deepEqual(parseImagesLine(line).problems, []);
    assert.equal(parseImagesLine(line).images.length, 6);
  });
});

describe('fetchReferenceImages', () => {
  it('asks for PNGs at scale 1 with the token in a header, and downloads without sending the token to the image storage', async () => {
    const stand = await figma();
    const { files, failed } = await fetchReferenceImages({ fileKey: KEY, images: [{ node: '28:11', name: 'a' }, { node: '30:275', name: 'b' }], token: 'secret-token', apiBase: stand.base });
    assert.deepEqual(failed, []);
    assert.deepEqual(files.map((file) => [file.node, file.name, file.bytes.length]), [['28:11', 'a', PNG.length], ['30:275', 'b', PNG.length]]);
    assert.match(stand.requests[0].url, new RegExp(`^/v1/images/${KEY}\\?ids=28%3A11,30%3A275&format=png&scale=1$`));
    assert.equal(stand.requests[0].token, 'secret-token');
    assert.ok(stand.downloads.length === 2 && stand.downloads.every((item) => item.token === undefined), 'the token goes to the API only');
  });
  it('reports a node Figma cannot render, a download that is not a PNG and a failed download, each by node id', async () => {
    const stand = await figma({ plan: { '9:9': null, '8:8': 'text', '7:7': 'gone' } });
    const { files, failed } = await fetchReferenceImages({ fileKey: KEY, images: ['1:1', '9:9', '8:8', '7:7'].map((node) => ({ node, name: `n${node}` })), token: 't', apiBase: stand.base });
    assert.deepEqual(files.map((file) => file.node), ['1:1']);
    assert.deepEqual(failed.map((item) => item.node), ['9:9', '8:8', '7:7']);
    assert.match(failed[0].reason, /could not render this node/);
    assert.match(failed[1].reason, /not a PNG/);
    assert.match(failed[2].reason, /answered 500/);
  });
  it('names the cause when the API refuses or cannot be reached', async () => {
    for (const [code, text] of [[401, /rejected the token \(401\)/], [403, /rejected the token \(403\)/], [404, /not found \(404\)/], [429, /rate limit/]]) {
      const stand = await figma({ status: code });
      await assert.rejects(fetchReferenceImages({ fileKey: KEY, images: [{ node: '1:1', name: 'a' }], token: 't', apiBase: stand.base }), text);
    }
    await assert.rejects(fetchReferenceImages({ fileKey: KEY, images: [{ node: '1:1', name: 'a' }], token: 't', apiBase: 'http://127.0.0.1:1/v1' }), /Could not reach Figma/);
  });
});

describe('exportDesignReferences', () => {
  const block = '- Design: design/main-view/shell\n- Design images: 28:11 = mobile-360-dark, 30:275 = mobile-360-light\n';

  it('creates the missing images in the Design folder, and nothing else', async () => {
    const root = tempRoot();
    const stand = await figma();
    const result = await exportDesignReferences({ root, dir: 'design/main-view/shell', blockText: block, fileKey: KEY, env: { FIGMA_TOKEN: 't' }, apiBase: stand.base });
    assert.deepEqual(result, { ok: true, created: ['mobile-360-dark.png', 'mobile-360-light.png'] });
    assert.deepEqual(readFileSync(join(root, 'design', 'main-view', 'shell', 'mobile-360-dark.png')), PNG);
    assert.ok(existsSync(join(root, 'design', 'main-view', 'shell', 'mobile-360-light.png')));
  });
  it('never overwrites an image that is there, and asks Figma only for the missing ones', async () => {
    const root = tempRoot();
    const folder = join(root, 'design', 'main-view', 'shell');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'mobile-360-dark.png'), 'my own image');
    const stand = await figma();
    const result = await exportDesignReferences({ root, dir: 'design/main-view/shell', blockText: block, fileKey: KEY, env: { FIGMA_TOKEN: 't' }, apiBase: stand.base });
    assert.deepEqual(result.created, ['mobile-360-light.png']);
    assert.equal(readFileSync(join(folder, 'mobile-360-dark.png'), 'utf8'), 'my own image');
    assert.match(stand.requests[0].url, /ids=30%3A275&/);
    assert.ok(!stand.requests[0].url.includes('28%3A11'));
  });
  it('makes no call at all when every image is there, or when the bucket has no Design images line', async () => {
    const root = tempRoot();
    const folder = join(root, 'design', 'x');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'mobile-360-dark.png'), 'a');
    const stand = await figma();
    assert.deepEqual(await exportDesignReferences({ root, dir: 'design/x', blockText: '- Design images: 1:1 = mobile-360-dark', fileKey: KEY, env: { FIGMA_TOKEN: 't' }, apiBase: stand.base }), { ok: true, created: [] });
    assert.deepEqual(await exportDesignReferences({ root, dir: 'design/x', blockText: '- Design: design/x', fileKey: KEY, env: {}, apiBase: stand.base }), { ok: true, created: [] });
    // "none" needs no folder, no file key and no token: the bucket exports nothing.
    assert.deepEqual(await exportDesignReferences({ root, dir: undefined, blockText: '- Design images: none', fileKey: undefined, env: {}, apiBase: stand.base }), { ok: true, created: [] });
    assert.equal(stand.requests.length, 0);
  });
  it('stops with the fix when the token is missing, and does not call Figma', async () => {
    const stand = await figma();
    const result = await exportDesignReferences({ root: tempRoot(), dir: 'design/x', blockText: block, fileKey: KEY, env: {}, apiBase: stand.base });
    assert.equal(result.ok, false);
    assert.match(result.reason, /needs 2 reference image\(s\) from Figma, but the FIGMA_TOKEN environment variable is not set/);
    assert.match(result.next, /file_content:read/);
    assert.equal(stand.requests.length, 0);
  });
  it('stops when the plan names no Figma file, no Design folder, or a folder outside the project', async () => {
    const root = tempRoot();
    assert.match((await exportDesignReferences({ root, dir: 'design/x', blockText: block, fileKey: undefined, env: { FIGMA_TOKEN: 't' } })).reason, /no Figma file is named/);
    assert.match((await exportDesignReferences({ root, dir: undefined, blockText: block, fileKey: KEY, env: { FIGMA_TOKEN: 't' } })).reason, /no "Design:" line/);
    assert.match((await exportDesignReferences({ root, dir: '../elsewhere', blockText: block, fileKey: KEY, env: { FIGMA_TOKEN: 't' } })).reason, /outside the project/);
    assert.equal(existsSync(join(root, '..', 'elsewhere')), false);
  });
  it('stops on a bad Design images line before any call', async () => {
    const stand = await figma();
    const result = await exportDesignReferences({ root: tempRoot(), dir: 'design/x', blockText: '- Design images: 1:1 = landscape-740-dark', fileKey: KEY, env: { FIGMA_TOKEN: 't' }, apiBase: stand.base });
    assert.equal(result.ok, false);
    assert.match(result.reason, /Design images: "landscape-740-dark" does not end in/);
    assert.equal(stand.requests.length, 0);
  });
  it('saves the images that worked, stops on the node that did not, and the next start asks only for that one', async () => {
    const root = tempRoot();
    const text = '- Design images: 1:1 = mobile-360-dark, 9:9 = mobile-360-light';
    const stand = await figma({ plan: { '9:9': null } });
    const first = await exportDesignReferences({ root, dir: 'design/x', blockText: text, fileKey: KEY, env: { FIGMA_TOKEN: 't' }, apiBase: stand.base });
    assert.equal(first.ok, false);
    assert.match(first.reason, /9:9: Figma could not render this node/);
    assert.ok(existsSync(join(root, 'design', 'x', 'mobile-360-dark.png')));
    assert.equal(existsSync(join(root, 'design', 'x', 'mobile-360-light.png')), false);
    const fixed = await exportDesignReferences({ root, dir: 'design/x', blockText: '- Design images: 1:1 = mobile-360-dark, 2:2 = mobile-360-light', fileKey: KEY, env: { FIGMA_TOKEN: 't' }, apiBase: stand.base });
    assert.deepEqual(fixed.created, ['mobile-360-light.png']);
    assert.match(stand.requests.at(-1).url, /ids=2%3A2&/);
  });
  it('never puts the token in a message', async () => {
    const stand = await figma({ status: 403 });
    const result = await exportDesignReferences({ root: tempRoot(), dir: 'design/x', blockText: block, fileKey: KEY, env: { FIGMA_TOKEN: 'figd_SECRET_VALUE' }, apiBase: stand.base });
    assert.equal(result.ok, false);
    assert.doesNotMatch(JSON.stringify(result), /figd_SECRET_VALUE/);
  });
});

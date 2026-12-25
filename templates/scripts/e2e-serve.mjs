#!/usr/bin/env node
// Static server for the browser tests. It reads the export once, so no request opens a file: `serve` crashed with EMFILE
// (too many open files) near the end of a full run on Windows.
//
//   node scripts/e2e-serve.mjs <folder> <port> [--single]     --single answers unknown pages with index.html
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpg': 'image/jpeg',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function readAll(folder, prefix = '', files = new Map()) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) readAll(path, `${prefix}/${entry.name}`, files);
    else if (entry.isFile()) files.set(`${prefix}/${entry.name}`, readFileSync(path));
  }
  return files;
}

export function createStaticServer(root, { single = false } = {}) {
  const files = readAll(root);
  const send = (response, status, type, body) => {
    response.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-cache' });
    response.end(body);
  };
  return createServer((request, response) => {
    let url;
    let path;
    try {
      // A path such as `//` is not a URL; it must not stop the server.
      url = new URL(request.url, 'http://localhost');
      path = decodeURIComponent(url.pathname);
    } catch {
      send(response, 400, TYPES['.txt'], 'Bad request');
      return;
    }
    // Clean URLs, as `serve` answered them: /queue.html moves to /queue, /queue is queue.html.
    if (path.endsWith('.html')) {
      const clean = url.pathname.slice(0, -'.html'.length).replace(/\/index$/, '/').replace(/^\/+/, '/');
      response.writeHead(301, { Location: `${clean}${url.search}` });
      response.end();
      return;
    }
    const bare = path.replace(/\/+$/, '');
    const found = [path, `${bare}.html`, `${bare}/index.html`].find((name) => files.has(name))
      ?? (single && !extname(path) && files.has('/index.html') ? '/index.html' : undefined);
    if (found === undefined) send(response, 404, TYPES['.txt'], 'Not found');
    else send(response, 200, TYPES[extname(found)] ?? 'application/octet-stream', files.get(found));
  });
}

const real = (path) => { try { return realpathSync(path); } catch { return path; } };

if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  const [root = 'dist', port = '4175'] = args.filter((arg) => arg !== '--single');
  createStaticServer(root, { single: args.includes('--single') }).listen(Number(port), () => {
    console.log(`Serving ${root} on http://localhost:${port}`);
  });
}

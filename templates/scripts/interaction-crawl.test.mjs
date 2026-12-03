// The runner, against a stand-in for Playwright's command line: what it hands over and what it leaves behind. The
// browser half is not covered here; it needs a real app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'interaction-crawl.mjs');

const FAKE_CLI = `
const fs = require('node:fs');
const config = process.argv[process.argv.indexOf('-c') + 1];
const folder = require('node:path').dirname(config);
fs.writeFileSync('seen.json', JSON.stringify({
  argv: process.argv.slice(2),
  options: JSON.parse(process.env.FACTORY_CRAWL_OPTIONS),
  config: fs.readFileSync(config, 'utf8'),
  spec: fs.readFileSync(folder + '/crawl.spec.mjs', 'utf8'),
}));
fs.writeFileSync(process.env.FACTORY_CRAWL_OUT, JSON.stringify({ states: 1, tables: [], skipped: [], controls: [
  { route: '/', state: '', width: 1920, kind: 'button', name: 'Dead', cursor: 'pointer', clickChanged: false, hoverChanged: false, look: { 'font-size': '14px' } },
] }));
process.exit(Number(process.env.FAKE_EXIT || 0));
`;

function makeProject({ playwright = true, config = 'playwright.config.ts', crawl } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'wk-crawl-'));
  const write = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  write('package.json', '{ "name": "app" }');
  if (config) write(config, 'export default {};\n');
  if (playwright) {
    write('node_modules/@playwright/test/package.json', '{ "name": "@playwright/test", "version": "0.0.0" }');
    write('node_modules/@playwright/test/cli.js', FAKE_CLI);
  }
  if (crawl) write('.claude/orchestrator.json', JSON.stringify({ crawl }));
  return root;
}

function run(root, env = {}) {
  return spawnSync(process.execPath, [SCRIPT], { cwd: root, encoding: 'utf8', env: { ...process.env, ...env } });
}

const read = (root, path) => readFileSync(join(root, path), 'utf8');

test('it runs the project Playwright on a temporary config over the project one, writes the report and cleans up', (t) => {
  const root = makeProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = run(root);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const seen = JSON.parse(read(root, 'seen.json'));
  assert.equal(seen.argv[0], 'test');
  assert.match(seen.config, /from '\.\.\/playwright\.config'/);
  assert.match(seen.config, /webServer/);
  assert.match(seen.spec, /crawl-browser\.mjs/);
  assert.deepEqual(seen.options.widths, [360, 740, 1920]);
  assert.match(read(root, '.claude/factory/crawl/crawl.md'), /dead-control: "Dead"/);
  assert.equal(JSON.parse(read(root, '.claude/factory/crawl/crawl.json')).findings.length, 1);
  assert.match(result.stdout, /dead-control/);
  assert.deepEqual(JSON.parse(read(root, '.claude/factory/crawl/styles.json')), [{ route: '/', state: '', width: 1920, kind: 'button', name: 'Dead', look: { 'font-size': '14px' } }], 'the styles the browser applied, for whoever looks for a cause');
  assert.equal(existsSync(join(root, '.factory-crawl')), false);
});

test('a JavaScript config is imported with its extension', (t) => {
  const root = makeProject({ config: 'playwright.config.mjs' });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(run(root).status, 0);
  assert.match(JSON.parse(read(root, 'seen.json')).config, /from '\.\.\/playwright\.config\.mjs'/);
});

test('extra routes and limits come from the crawl settings of the project', (t) => {
  const root = makeProject({ crawl: { routes: ['/valuation'], timeBudgetSeconds: 60 } });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  run(root);
  const { options } = JSON.parse(read(root, 'seen.json'));
  assert.deepEqual(options.routes, ['/valuation']);
  assert.equal(options.timeBudgetSeconds, 60);
});

test('a run that Playwright ends early keeps what was seen, says so, fails, and still cleans up', (t) => {
  const root = makeProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = run(root, { FAKE_EXIT: '1' });
  assert.equal(result.status, 1);
  const report = read(root, '.claude/factory/crawl/crawl.md');
  assert.match(report, /dead-control/);
  assert.match(report, /Playwright ended with code 1/);
  assert.equal(existsSync(join(root, '.factory-crawl')), false);
});

test('without a Playwright config or without Playwright it says which is missing', (t) => {
  const noConfig = makeProject({ config: null });
  const noPlaywright = makeProject({ playwright: false });
  t.after(() => [noConfig, noPlaywright].forEach((root) => rmSync(root, { recursive: true, force: true })));
  assert.match(run(noConfig).stderr, /no playwright\.config/);
  assert.match(run(noPlaywright).stderr, /@playwright\/test is not installed/);
});

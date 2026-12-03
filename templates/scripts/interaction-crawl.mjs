#!/usr/bin/env node
// Clicks through the running app and lists dead controls, column headers that explain nothing, text cursors and
// unmarked tables. No model is involved.
//
//   node scripts/interaction-crawl.mjs [--out <dir>]
//
// It runs the project's own Playwright with a temporary config laid over playwright.config, so the server, the
// address and the browser settings are the project's. Settings (all optional) under "crawl" in
// .claude/orchestrator.json: routes, widths, maxRoutes, maxControls (per screen), timeBudgetSeconds, minFill.
// Writes crawl.json, crawl.md and, where controls were measured, styles.json to --out (default .claude/factory/crawl).
// Findings do not fail it; exit 1 means the crawl itself did not finish or saw nothing.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatReport, judge } from './crawl-rules.mjs';

const TEMPORARY = '.factory-crawl';
const CONFIG_NAMES = ['playwright.config.ts', 'playwright.config.mjs', 'playwright.config.js', 'playwright.config.cjs', 'playwright.config.mts', 'playwright.config.cts'];
const DEFAULTS = { routes: [], widths: [360, 740, 1920], maxRoutes: 20, maxControls: 60, timeBudgetSeconds: 1800 };
const SERVER_START_SECONDS = 900; // the project's web server may build the whole app first

const fail = (message) => {
  process.stderr.write(`interaction-crawl: ${message}\n`);
  process.exit(1);
};

const slashes = (path) => path.replaceAll('\\', '/');
const importPath = (from, to) => {
  const path = slashes(relative(from, to));
  return path.startsWith('.') ? path : `./${path}`;
};

function settings(root) {
  const file = join(root, '.claude', 'orchestrator.json');
  if (!existsSync(file)) return DEFAULTS;
  return { ...DEFAULTS, ...JSON.parse(readFileSync(file, 'utf8')).crawl };
}

function temporaryConfig(root, folder, configName, options) {
  // TypeScript configs are imported without the extension; the others need it.
  const source = importPath(folder, join(root, configName)).replace(/\.ts$/, '');
  return `import { resolve } from 'node:path';
import projectConfig from '${source}';

const root = ${JSON.stringify(slashes(root))};
const server = (entry) => ({ ...entry, cwd: entry.cwd ? resolve(root, entry.cwd) : root });
const anchored = (path) => path && (Array.isArray(path) ? path.map((one) => resolve(root, one)) : resolve(root, path));
const { projects, webServer, globalSetup, globalTeardown, testMatch, testIgnore, ...base } = projectConfig;
const use = { ...base.use, ...projects?.[0]?.use };

export default {
  ...base,
  use: { ...use, baseURL: use.baseURL ?? [webServer].flat()[0]?.url },
  testDir: '.',
  testMatch: 'crawl.spec.mjs',
  outputDir: './results',
  reporter: 'line',
  retries: 0,
  workers: 1,
  timeout: ${(options.timeBudgetSeconds + 120) * 1000},
  globalSetup: anchored(globalSetup),
  globalTeardown: anchored(globalTeardown),
  webServer: Array.isArray(webServer) ? webServer.map(server) : webServer && server(webServer),
};
`;
}

function temporarySpec(folder) {
  const browserPart = importPath(folder, join(dirname(fileURLToPath(import.meta.url)), 'crawl-browser.mjs'));
  return `import { writeFileSync } from 'node:fs';
import { test } from '@playwright/test';
import { crawl } from '${browserPart}';

test('interaction crawl', async ({ browser, baseURL, locale, colorScheme, storageState, timezoneId }) => {
  const contextOptions = Object.fromEntries(Object.entries({ locale, colorScheme, storageState, timezoneId }).filter(([, value]) => value !== undefined));
  await crawl({
    browser, baseURL, contextOptions,
    options: JSON.parse(process.env.FACTORY_CRAWL_OPTIONS),
    save: (observed) => writeFileSync(process.env.FACTORY_CRAWL_OUT, JSON.stringify(observed)),
  });
});
`;
}

function playwrightCli(root) {
  try {
    return join(dirname(createRequire(join(root, 'package.json')).resolve('@playwright/test/package.json')), 'cli.js');
  } catch {
    return fail('@playwright/test is not installed in this project');
  }
}

function main(argv) {
  const root = process.cwd();
  const outFlag = argv.indexOf('--out');
  const out = resolve(root, outFlag >= 0 ? argv[outFlag + 1] : join('.claude', 'factory', 'crawl'));
  const configName = CONFIG_NAMES.find((name) => existsSync(join(root, name)));
  if (!configName) fail('no playwright.config in this folder, so there is no way to start the app');
  const cli = playwrightCli(root);
  const options = settings(root);

  const folder = join(root, TEMPORARY);
  const observedFile = join(folder, 'observed.json');
  let observed = {};
  let run;
  try {
    rmSync(folder, { recursive: true, force: true }); // left by a run that was killed
    mkdirSync(folder);
    const config = join(folder, configName.endsWith('ts') ? 'playwright.config.ts' : 'playwright.config.mjs');
    writeFileSync(config, temporaryConfig(root, folder, configName, options));
    writeFileSync(join(folder, 'crawl.spec.mjs'), temporarySpec(folder));
    run = spawnSync(process.execPath, [cli, 'test', '-c', config], {
      cwd: root,
      stdio: ['ignore', 'inherit', 'inherit'],
      timeout: (options.timeBudgetSeconds + SERVER_START_SECONDS) * 1000,
      env: { ...process.env, FACTORY_CRAWL_OPTIONS: JSON.stringify(options), FACTORY_CRAWL_OUT: observedFile },
    });
    if (existsSync(observedFile)) observed = JSON.parse(readFileSync(observedFile, 'utf8'));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }

  const ended = run.status === 0 ? [] : [`the rest: Playwright ended with ${run.status === null ? 'a time-out' : `code ${run.status}`}`];
  const result = judge({ ...observed, minFill: options.minFill, skipped: [...(observed.skipped ?? []), ...ended] });
  const report = formatReport(result);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'crawl.json'), `${JSON.stringify(result, null, 2)}\n`);
  writeFileSync(join(out, 'crawl.md'), report);
  // The styles the browser applied to each control: not part of the report, kept for a later look for a cause.
  const styles = (observed.controls ?? []).filter((control) => control.look).map(({ route, state, width, kind, name, look }) => ({ route, state, width, kind, name, look }));
  rmSync(join(out, 'styles.json'), { force: true }); // an earlier run's styles are not this build's
  if (styles.length) writeFileSync(join(out, 'styles.json'), `${JSON.stringify(styles, null, 2)}\n`);
  process.stdout.write(report);
  process.exitCode = ended.length || !result.counts.controls ? 1 : 0;
}

main(process.argv.slice(2));

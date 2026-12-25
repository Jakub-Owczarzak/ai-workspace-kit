#!/usr/bin/env node
// Sets up browser end-to-end tests in a project, once: Playwright and its Chromium, a config, a first test, the
// ignore entries and the "# e2e" command in AGENTS.md that the factory reads. It only ADDS: a config, a test folder,
// a script or a command that is already there is kept. Without --yes it prints what it would do and changes nothing,
// because it installs packages and downloads a browser.
//
//   node scripts/e2e-setup.mjs                     the plan
//   node scripts/e2e-setup.mjs --yes               do it
//     --port <n>                                   the local port (default: one derived from the folder name)
//     --serve "<command>" --url <http://...>       how to start the app (not needed for an Expo project)
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const CONFIG_NAMES = ['ts', 'js', 'mjs', 'cjs', 'mts', 'cts'].map((ext) => `playwright.config.${ext}`);
const IGNORED = ['e2e-out/', 'playwright-report/', 'test-results/'];
const E2E_LINE = /#\s*(e2e|end-to-end)\s*$/im;

/** A port that stays the same for a project and differs between projects, so two suites can run at the same time. */
export function portFor(dir) {
  let hash = 0;
  for (const char of basename(resolve(dir)).toLowerCase()) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return 4200 + (hash % 700);
}

const isFree = (port) =>
  new Promise((done) => {
    const server = createServer();
    server.once('error', () => done(false));
    server.listen(port, () => server.close(() => done(true)));
  });

export async function freePort(start, free = isFree) {
  for (let port = start; port < start + 50; port++) if (await free(port)) return port;
  throw new Error(`no free port from ${start}; pass --port`);
}

function packageManager(dir) {
  if (existsSync(join(dir, 'pnpm-lock.yaml'))) {
    const workspace = existsSync(join(dir, 'pnpm-workspace.yaml')) ? ' -w' : '';
    return { run: 'pnpm run', add: `pnpm add -D${workspace}`, exec: 'pnpm exec' };
  }
  if (existsSync(join(dir, 'yarn.lock'))) return { run: 'yarn', add: 'yarn add -D', exec: 'yarn' };
  return { run: 'npm run', add: 'npm install -D', exec: 'npx' };
}

const configText = ({ url, serve }) => `import { defineConfig } from '@playwright/test';

const viewports = [
  { name: 'web-1440', width: 1440, height: 900 },
  { name: 'mobile-360', width: 360, height: 780 },
];

export default defineConfig({
  testDir: 'e2e',
  timeout: 240000,
  outputDir: 'test-results',
  reporter: [['list']],
  use: { baseURL: ${JSON.stringify(url)}, locale: 'en-US' },
  webServer: {
    command: ${JSON.stringify(serve)},
    url: ${JSON.stringify(url)},
    reuseExistingServer: false,
    timeout: 240000,
  },
  projects: viewports.flatMap(({ name, width, height }) =>
    ['light', 'dark'].map((colorScheme) => ({
      name: \`\${name}-\${colorScheme}\`,
      use: { viewport: { width, height }, colorScheme: colorScheme === 'dark' ? 'dark' : 'light' },
    })),
  ),
});
`;

const FIRST_TEST = `import { expect, test } from '@playwright/test';

test('the app opens without an error', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto('/');
  await expect(page.locator('body')).not.toBeEmpty();
  expect(errors).toEqual([]);
});
`;

/** AGENTS.md with the command added: inside the first code block of "## Commands", or in a new Commands section. */
export function withE2eCommand(text, command) {
  if (E2E_LINE.test(text)) return text;
  const line = `${command}   # e2e`;
  const lines = text.split('\n');
  const heading = lines.findIndex((entry) => /^##\s+Commands\s*$/.test(entry.trim()));
  if (heading !== -1) {
    let open = false;
    for (let index = heading + 1; index < lines.length; index++) {
      if (!open && /^##\s/.test(lines[index])) break;
      if (!lines[index].trim().startsWith('```')) continue;
      if (open) {
        lines.splice(index, 0, lines[index].endsWith('\r') ? `${line}\r` : line);
        return lines.join('\n');
      }
      open = true;
    }
  }
  const before = text && !text.endsWith('\n') ? `${text}\n` : text;
  return `${before}${before ? '\n' : ''}## Commands\n\n\`\`\`bash\n${line}\n\`\`\`\n`;
}

/** What has to happen in `dir`: shell commands, files to write and package.json scripts to add. Changes nothing. */
export function planSetup(dir, { port, serve, url } = {}) {
  const read = (name) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : null);
  const manifest = read('package.json');
  if (manifest === null) throw new Error('no package.json here: run this from the project root (browser tests need Node)');
  const pkg = JSON.parse(manifest);
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const pm = packageManager(dir);
  const packages = deps['@playwright/test'] ? [] : ['@playwright/test'];
  const scripts = {};
  const files = {};
  const kept = [];

  const config = CONFIG_NAMES.find((name) => existsSync(join(dir, name)));
  if (config) kept.push(config);
  else {
    if (!serve && deps.expo) {
      const missing = ['react-dom', 'react-native-web'].filter((name) => !deps[name]);
      if (missing.length) throw new Error(`this Expo project cannot run in a browser yet; first run: npx expo install ${missing.join(' ')}`);
      // A static export has one HTML file per route, and "--single" would answer every address with the home page. The
      // single-page export (Expo's default) has only index.html and needs it. The server is the kit's own
      // (scripts/e2e-serve.mjs): `serve` ran out of file handles on a large suite.
      const single = JSON.parse(read('app.json') ?? '{}').expo?.web?.output !== 'static' ? ' --single' : '';
      if (!pkg.scripts?.['e2e:serve']) scripts['e2e:serve'] = `expo export --platform web && node scripts/e2e-serve.mjs dist ${port}${single}`;
      else kept.push('the e2e:serve script');
      serve = `${pm.run} e2e:serve`;
      url ??= `http://localhost:${port}`;
    }
    if (!serve || !url) throw new Error('say how to start the app: --serve "<command>" --url http://localhost:<port>');
    files[existsSync(join(dir, 'tsconfig.json')) ? 'playwright.config.ts' : 'playwright.config.js'] = configText({ url, serve });
  }

  if (existsSync(join(dir, 'e2e'))) kept.push('the e2e/ folder');
  // A config that was already there may point its tests elsewhere or expect other things: add no test to it.
  else if (!config) files[join('e2e', existsSync(join(dir, 'tsconfig.json')) ? 'home.spec.ts' : 'home.spec.js')] = FIRST_TEST;

  if (pkg.scripts?.e2e) kept.push('the e2e script');
  else scripts.e2e = 'playwright test';

  const ignore = read('.gitignore') ?? '';
  const missingIgnores = IGNORED.filter((entry) => !ignore.split(/\r?\n/).includes(entry));
  if (missingIgnores.length) {
    files['.gitignore'] = `${ignore}${ignore && !ignore.endsWith('\n') ? '\n' : ''}\n# e2e output\n${missingIgnores.join('\n')}\n`;
  }
  const agents = read('AGENTS.md') ?? '';
  const nextAgents = withE2eCommand(agents, `${pm.run} e2e`);
  if (nextAgents !== agents) files['AGENTS.md'] = nextAgents;

  const commands = packages.length ? [`${pm.add} ${packages.join(' ')}`] : [];
  commands.push(`${pm.exec} playwright install chromium`);
  return { commands, scripts, files, kept, run: `${pm.run} e2e` };
}

export function applySetup(dir, plan, exec = (command) => execSync(command, { cwd: dir, stdio: 'inherit' })) {
  for (const command of plan.commands) exec(command);
  if (Object.keys(plan.scripts).length) {
    // Read again: installing has just rewritten package.json.
    const text = readFileSync(join(dir, 'package.json'), 'utf8');
    const pkg = JSON.parse(text);
    pkg.scripts = { ...pkg.scripts, ...plan.scripts };
    const indent = /^([ \t]+)"/m.exec(text)?.[1] ?? 2;
    writeFileSync(join(dir, 'package.json'), `${JSON.stringify(pkg, null, indent)}\n`);
  }
  for (const [name, content] of Object.entries(plan.files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
}

async function main(argv) {
  const value = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  const dir = process.cwd();
  const asked = value('--port');
  if (asked !== undefined && !/^\d{2,5}$/.test(asked)) throw new Error('--port must be a number');
  const port = asked ? Number(asked) : await freePort(portFor(dir));
  const plan = planSetup(dir, { port, serve: value('--serve'), url: value('--url') });
  console.log('Commands (they download packages and, the first time, Chromium):');
  for (const command of plan.commands) console.log(`  ${command}`);
  for (const name of Object.keys(plan.scripts)) console.log(`package.json script: ${name} = ${plan.scripts[name]}`);
  for (const name of Object.keys(plan.files)) console.log(`write: ${name}`);
  if (plan.kept.length) console.log(`already there, kept: ${plan.kept.join(', ')}`);
  if (!argv.includes('--yes')) return console.log('\nNothing was changed. Run again with --yes to do it.');
  applySetup(dir, plan);
  console.log(`\nDone. Now run "${plan.run}" and commit the changes.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}

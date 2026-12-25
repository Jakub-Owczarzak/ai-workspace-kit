import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { applySetup, freePort, planSetup, portFor, withE2eCommand } from './e2e-setup.mjs';
import { e2eCommand } from './factory-guard.mjs';

const project = (pkg, files = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'wk-e2e-setup-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg, null, 2));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  return dir;
};
const read = (dir, name) => readFileSync(join(dir, name), 'utf8');
const EXPO = { dependencies: { expo: '~58.0.0', 'react-dom': '19.3.0', 'react-native-web': '~0.21.4' } };

test('an Expo project gets everything the factory needs, and a second run adds nothing', () => {
  const dir = project(EXPO, { 'tsconfig.json': '{}' });
  const ran = [];
  applySetup(dir, planSetup(dir, { port: 4300 }), (command) => ran.push(command));
  assert.deepEqual(ran, ['npm install -D @playwright/test', 'npx playwright install chromium']);
  assert.equal(e2eCommand(read(dir, 'AGENTS.md')), 'npm run e2e');
  const { scripts } = JSON.parse(read(dir, 'package.json'));
  assert.equal(scripts.e2e, 'playwright test');
  assert.match(scripts['e2e:serve'], /node scripts\/e2e-serve\.mjs dist 4300 --single$/);
  assert.match(read(dir, 'playwright.config.ts'), /http:\/\/localhost:4300/);
  assert.ok(existsSync(join(dir, 'e2e', 'home.spec.ts')));
  assert.match(read(dir, '.gitignore'), /^test-results\/$/m);
  assert.deepEqual(planSetup(dir, { port: 4300 }).files, {});
  assert.deepEqual(planSetup(dir, { port: 4300 }).scripts, {});
});

test('a static web export is served without the single-page rewrite', () => {
  const dir = project(EXPO, { 'app.json': '{"expo":{"web":{"output":"static"}}}' });
  assert.match(planSetup(dir, { port: 4300 }).scripts['e2e:serve'], /e2e-serve\.mjs dist 4300$/);
});

test('what is already there is kept', () => {
  const dir = project({ scripts: { e2e: 'mine' } }, { 'playwright.config.js': '// mine' });
  const plan = planSetup(dir, { port: 4300 });
  assert.deepEqual(plan.scripts, {});
  assert.deepEqual(Object.keys(plan.files).sort(), ['.gitignore', 'AGENTS.md']);
});

test('a project it cannot serve is refused with what to do', () => {
  assert.throws(() => planSetup(project({}), { port: 4300 }), /--serve/);
  assert.throws(() => planSetup(project({ dependencies: { expo: '1' } }), { port: 4300 }), /expo install react-dom react-native-web/);
  const plan = planSetup(project({}), { port: 4300, serve: 'npm run dev', url: 'http://localhost:3000' });
  assert.match(plan.files['playwright.config.js'], /localhost:3000/);
});

test('the command goes into an existing Commands block', () => {
  const text = withE2eCommand('# App\n\n## Commands\n\n```bash\nnpm test\n```\n\n## Rules\n', 'pnpm run e2e');
  assert.match(text, /npm test\npnpm run e2e {3}# e2e\n```/);
  assert.equal(e2eCommand(text), 'pnpm run e2e');
});

test('the port is stable for a project and skips a busy one', async () => {
  assert.equal(portFor('/a/post_social_app'), portFor('/b/post_social_app'));
  assert.equal(await freePort(4300, async (port) => port > 4301), 4302);
});

test('without --yes the command prints the plan and changes nothing', () => {
  const dir = project(EXPO);
  const run = spawnSync(process.execPath, [fileURLToPath(new URL('./e2e-setup.mjs', import.meta.url))], { cwd: dir, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Nothing was changed/);
  assert.ok(!existsSync(join(dir, 'AGENTS.md')) && !existsSync(join(dir, 'e2e')));
});

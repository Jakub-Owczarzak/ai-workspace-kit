// Run: node --test factory-services.test.mjs
// What the tests need running is started by the factory, before the first check.
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { projectCommands, serviceCommands } from './factory-guard.mjs';
import { git, makeProject } from '../../test-support/factory-run-fixtures.mjs';

const block = (line) => `\n\`\`\`\n${line}\n\`\`\`\n`;

describe('the "# services" line of AGENTS.md', () => {
  it('is read as a service, not as a check', () => {
    const text = block('pnpm db:start   # services (the local database)\npnpm test   # tests');
    assert.deepEqual(serviceCommands(text), ['pnpm db:start']);
    assert.deepEqual(projectCommands(text), { test: 'pnpm test' });
  });

  it('is not there in an unfilled template', () => {
    assert.deepEqual(serviceCommands(block('<services>      # services (only if needed)')), []);
  });

  const projectWith = (script) => {
    const project = makeProject({ names: ['Alpha'] });
    writeFileSync(join(project.root, 'service.mjs'), script);
    appendFileSync(join(project.root, 'AGENTS.md'), block('node service.mjs   # services'));
    git(project.root, 'add', '-A');
    git(project.root, 'commit', '-q', '-m', 'service');
    return project;
  };

  it('is run when the factory starts', async () => {
    const project = projectWith("import { writeFileSync } from 'node:fs';\nwriteFileSync('.git/service-ran', 'yes');\n");
    const result = await project.run();
    assert.equal(result.status, 'done', project.output.join('\n'));
    assert.ok(existsSync(join(project.root, '.git', 'service-ran')));
  });

  it('stops before any worker when it fails, and says what to look at', async () => {
    const project = projectWith("console.error('Cannot connect to the Docker daemon');\nprocess.exit(1);\n");
    const result = await project.run();
    assert.equal(result.status, 'not-ready', project.output.join('\n'));
    assert.match(result.problems[0], /node service\.mjs.*Docker[\s\S]*Cannot connect to the Docker daemon/);
    assert.equal(project.allCalls().length, 0);
  });
});

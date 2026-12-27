// node --test templates/scripts/factory-guard-expected-fail.test.mjs
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { expectedToFail } from './factory-guard.mjs';

describe('a check AGENTS.md marks as expected to fail', () => {
  const agents = [
    'npm run lint   # expected to fail (outside a fence, so not read)',
    '```',
    'pnpm check:payment-repo   # compares the copy; expected to fail until the package is published',
    'pnpm test                 # test',
    '```',
  ].join('\n');

  it('is matched by its command or by the script name, and only inside the command block', () => {
    assert.equal(expectedToFail(agents, { name: 'check:payment-repo', command: 'pnpm run check:payment-repo' }), true);
    assert.equal(expectedToFail(agents, { name: 'test', command: 'pnpm test' }), false);
    assert.equal(expectedToFail(agents, { name: 'lint', command: 'npm run lint' }), false);
  });
});

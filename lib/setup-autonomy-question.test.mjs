import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const setup = readFileSync(new URL('../skills/setup-workspace/SKILL.md', import.meta.url), 'utf8');

describe('setup-workspace asks about autonomous mode', () => {
  it('asks after the supervisor question, recommends yes, and names the key and its values', () => {
    const supervisor = setup.indexOf('supervisor');
    const autonomy = setup.indexOf('autonomous mode');
    assert.ok(autonomy > supervisor && supervisor > -1, 'the autonomy question follows the supervisor question');
    assert.match(setup, /Recommend \*\*yes\*\*/);
    assert.match(setup, /"autonomy": "full"/);
    assert.match(setup, /\.claude\/orchestrator\.json/);
    assert.match(setup, /off by default/);
  });
});

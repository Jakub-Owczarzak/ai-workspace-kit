import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { onlyFilter, parseScreenshotsLine } from './design-guard.mjs';

describe('parseScreenshotsLine', () => {
  it('returns the prefixes named on the Screenshots line', () => {
    const block = '### Bucket 3\n- Done when: x\n- Screenshots: table-*, `sort-*`.\n- Design: design/table';
    assert.deepEqual(parseScreenshotsLine(block), ['table-*', 'sort-*']);
  });

  it('returns an empty list when the line is absent', () => {
    assert.deepEqual(parseScreenshotsLine('- Design: design/table'), []);
    assert.deepEqual(parseScreenshotsLine(undefined), []);
  });

  it('feeds onlyFilter so only the bucket own screenshots match', () => {
    const keep = onlyFilter(parseScreenshotsLine('- Screenshots: table-*'));
    assert.equal(keep('table-web-dark.png'), true);
    assert.equal(keep('header-web-dark.png'), false);
  });
});

// node --test templates/scripts/factory-run-processes.test.mjs
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { noteStarted } from './factory-run.mjs';

describe('the processes a call leaves running', () => {
  it('notes what the worker started, but not what the user and the next step share', () => {
    const born = Date.now();
    const item = (pid, parent, name) => ({ pid, parent, born, name });
    const seen = new Map();
    noteStarted([item(11, 10, 'node.exe'), item(12, 11, 'adb.exe'), item(13, 11, 'chrome-native-host.exe'), item(14, 11, 'adb'), item(15, 11, 'adbuild.exe'), item(16, 10, 'vmmem')], 10, seen, born);
    assert.deepEqual([...seen.keys()], [11, 15]);
  });
});

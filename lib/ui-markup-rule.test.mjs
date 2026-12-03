// The UI markup rule: the interaction crawl and assistive tools can only find what the markup names.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { selectSections } from './rule-sections.mjs';

const KIT = join(dirname(fileURLToPath(import.meta.url)), '..');
const readKitText = (path) => readFileSync(join(KIT, path), 'utf8');
const option = () => JSON.parse(readKitText('catalog/options.json')).options.find((entry) => entry.id === 'rule.ui-markup');
const ruleText = (installed) => selectSections(readKitText(option().source), (id) => installed.includes(id));

test('the catalog offers the rule to projects with a user interface, off by default', () => {
  assert.equal(option()?.source, 'rules/ui-markup.md');
  assert.equal(option().default, false);
  assert.match(option().appliesWhen, /user interface/i);
});

test('the rule names the roles for tables, tabs and controls', () => {
  const text = ruleText([]);
  for (const role of ['table', 'row', 'columnheader', 'cell', 'tablist', 'tab', 'button', 'link']) {
    assert.ok(text.includes(`\`${role}\``), `the rule does not name the role ${role}`);
  }
  assert.match(text, /aria-sort/);
  assert.match(text, /aria-selected/);
});

test('React Native advice is written only with the Expo stack', () => {
  assert.doesNotMatch(ruleText([]), /React Native/);
  const expo = ruleText(['stack.expo-react-native']);
  assert.match(expo, /React Native/);
  assert.match(expo, /`role` prop/);
});

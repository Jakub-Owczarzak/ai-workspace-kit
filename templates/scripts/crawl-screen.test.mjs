// What the crawl reads from a page, against a stand-in for the few parts of the DOM it uses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readScreen } from './crawl-browser.mjs';

const PLAIN = { visibility: 'visible', display: 'block', backgroundColor: 'transparent', borderLeftWidth: '0px', paddingLeft: '0px', paddingRight: '0px' };

function element({ left = 0, top = 0, width = 100, height = 40, text = '', style = {}, children = [] }) {
  const node = {
    children, parentElement: null, style: { ...PLAIN, ...style }, clientWidth: width, clientLeft: 0,
    innerText: [text, ...children.map((child) => child.innerText)].join(' ').trim(),
    getBoundingClientRect: () => ({ left, top, width, height, right: left + width }),
    getAttribute: () => null, setAttribute: () => {}, matches: () => false, closest: () => null, querySelector: () => null,
    contains: (other) => other === node || node.children.some((child) => child.contains(other)),
  };
  for (const child of children) child.parentElement = node;
  return node;
}

// A card of 1000 pixels: a pinned first column of 200, then three columns. The last one holds only icons in the body.
function showTable({ columnWidth }) {
  const line = (top, texts) => element({
    left: 200, top, width: 800, children: texts.map((text, index) => element({ left: 200 + index * columnWidth, top, width: columnWidth, text })),
  });
  const lines = [line(0, ['Price', 'Value', 'Upside', 'Check']), line(40, ['1', '2', '3', '']), line(80, ['4', '5', '6', '']), line(120, ['7', '8', '9', ''])];
  const card = element({ width: 1000, height: 160, style: { borderLeftWidth: '1px' }, children: [element({ left: 200, width: 800, height: 160, children: lines })] });
  const body = element({ width: 1000, height: 1000, children: [card] });
  const all = (node) => [node, ...node.children.flatMap(all)];
  globalThis.document = {
    body,
    documentElement: { scrollWidth: 1000, clientWidth: 1000 },
    querySelectorAll: (selector) => (selector === 'body *' ? all(body).slice(1) : []),
  };
  globalThis.getComputedStyle = (node) => node.style;
}

test('a table whose last cells hold only icons is still found', () => {
  showTable({ columnWidth: 200 });
  const { tables } = readScreen('data-mark');
  assert.equal(tables.length, 1);
  assert.match(tables[0].name, /Price Value Upside Check/);
});

test('a control that shows only an icon has no letters to compare', () => {
  const button = { ...element({ width: 44, height: 44 }), childNodes: [], querySelectorAll: () => [] };
  showTable({ columnWidth: 200 });
  globalThis.document.querySelectorAll = (selector) => (selector.startsWith('button') ? [button] : []);
  const [control] = readScreen('data-mark').controls;
  assert.deepEqual(Object.keys(control.look), ['background', 'corner radius', 'height']);
});

test('what stands left of the columns, such as a pinned first column, counts as used width', () => {
  showTable({ columnWidth: 200 });
  assert.deepEqual([readScreen('data-mark').tables[0].contentWidth, readScreen('data-mark').tables[0].containerWidth], [1000, 1000]);
  showTable({ columnWidth: 100 });
  assert.equal(readScreen('data-mark').tables[0].contentWidth, 600);
});

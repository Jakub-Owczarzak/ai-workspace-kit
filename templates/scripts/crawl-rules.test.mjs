import { test } from 'node:test';
import assert from 'node:assert/strict';
import { judge, formatReport, requestAllowed } from './crawl-rules.mjs';

const control = (over = {}) => ({
  route: '/', state: '', width: 1920, kind: 'button', name: 'Save', selected: false, disabled: false,
  cursor: 'pointer', overText: true, hoverChanged: false, pressChanged: null, clickChanged: true, ...over,
});
const types = (result) => result.findings.map((finding) => finding.type);

test('a control that changes nothing on hover, press or click is dead', () => {
  assert.deepEqual(types(judge({ controls: [control({ clickChanged: false })] })), ['dead-control']);
  assert.deepEqual(types(judge({ controls: [control()] })), []);
  assert.deepEqual(types(judge({ controls: [control({ clickChanged: false, hoverChanged: true })] })), []);
  assert.match(judge({ controls: [control({ clickChanged: false })] }).findings[0].detail, /aria-selected or aria-current/);
});

test('an already chosen or a disabled control is not dead', () => {
  const controls = [control({ clickChanged: false, selected: true }), control({ clickChanged: false, disabled: true })];
  assert.deepEqual(types(judge({ controls })), []);
});

test('a column header that explains nothing on hover (desktop) or long-press (phone) is reported, although it sorts', () => {
  const desktop = control({ kind: 'header', name: 'P/E' });
  const phone = control({ kind: 'header', name: 'P/E', width: 360, hoverChanged: null, pressChanged: false });
  const result = judge({ controls: [desktop, phone] });
  assert.deepEqual(types(result), ['header-without-explanation']);
  assert.deepEqual(result.findings[0].widths, [360, 1920], 'one finding lists every width');
  assert.deepEqual(types(judge({ controls: [control({ kind: 'header', hoverChanged: true })] })), []);
});

test('a text cursor on a control is reported, also the browser default over selectable text', () => {
  assert.deepEqual(types(judge({ controls: [control({ cursor: 'text' })] })), ['text-cursor']);
  assert.deepEqual(types(judge({ controls: [control({ cursor: 'auto', overText: true })] })), ['text-cursor']);
  assert.deepEqual(types(judge({ controls: [control({ cursor: 'auto', overText: false })] })), []);
});

test('a text cursor is not judged on a phone width, where there is no cursor', () => {
  assert.deepEqual(types(judge({ controls: [control({ cursor: 'text', width: 360 })] })), []);
});

test('a table whose column headers carry no role is reported, not skipped', () => {
  const table = { route: '/', state: '', width: 1920, name: 'Company Price', marked: false };
  assert.deepEqual(types(judge({ tables: [table] })), ['unmarked-table']);
  assert.deepEqual(types(judge({ tables: [{ ...table, marked: true }] })), []);
});

const frame = (over = {}) => ({ route: '/', state: '', width: 1920, name: 'Price', marked: true, contentWidth: 1180, containerWidth: 1200, ...over });

test('on a desktop width a table that leaves much of its frame empty is reported with the share it uses', () => {
  const result = judge({ tables: [frame({ contentWidth: 720 })] });
  assert.deepEqual(types(result), ['table-not-filled']);
  assert.match(result.findings[0].detail, /60%/);
  assert.deepEqual(types(judge({ tables: [frame()] })), []);
  assert.deepEqual(types(judge({ tables: [frame({ contentWidth: 720, width: 360 })] })), []);
});

test('the share a table must use can be set', () => {
  assert.deepEqual(types(judge({ tables: [frame({ contentWidth: 720 })], minFill: 0.5 })), []);
});

test('a desktop table wider than its frame is cut off; on a phone it may scroll', () => {
  assert.deepEqual(types(judge({ tables: [frame({ contentWidth: 1400 })] })), ['table-overflows']);
  assert.deepEqual(types(judge({ tables: [frame({ contentWidth: 1400, width: 360 })] })), []);
});

test('a page that scrolls sideways is reported at every width', () => {
  const pages = [360, 1920].map((width) => ({ route: '/', state: '', width, overflow: 40 }));
  const result = judge({ pages });
  assert.deepEqual(types(result), ['page-overflows']);
  assert.deepEqual(result.findings[0].widths, [360, 1920]);
  assert.deepEqual(types(judge({ pages: [{ ...pages[0], overflow: 1 }] })), [], 'one pixel is rounding');
});

const look = (over = {}) => ({ font: 'Inter', 'font size': '14px', 'corner radius': '8px', ...over });

test('a control that looks different at another width is listed as a difference, not as a finding', () => {
  const controls = [control({ look: look() }), control({ width: 360, look: look({ 'font size': '12px', 'corner radius': '8px' }) })];
  const result = judge({ controls });
  assert.deepEqual(types(result), []);
  assert.equal(result.differences.length, 1);
  assert.equal(result.differences[0].detail, 'font size: 12px at 360, 14px at 1920');
  assert.match(formatReport(result), /Differences between widths[\s\S]*"Save" on \/: font size/);
});

test('controls that look the same, or are other controls, bring no difference', () => {
  const controls = [control({ look: look() }), control({ width: 360, look: look() }), control({ name: 'Other', width: 360, look: look({ font: 'Serif' }) })];
  assert.deepEqual(judge({ controls }).differences, []);
});

test('a property that one width does not have, such as the font of an icon, is not compared', () => {
  const controls = [control({ look: look() }), control({ width: 360, look: { 'corner radius': '8px' } })];
  assert.deepEqual(judge({ controls }).differences, []);
});

test('a long list of differences is cut in the report and says how many are left out', () => {
  const controls = Array.from({ length: 50 }, (_, index) => [1920, 360].map((width) => control({ name: `B${index}`, width, look: look({ font: String(width) }) }))).flat();
  assert.match(formatReport(judge({ controls })), /and 10 more in crawl\.json/);
});

test('the report says what was visited, so an empty list cannot pass for a crawl that saw nothing', () => {
  const text = formatReport(judge({ controls: [control({ kind: 'header' })], states: 3 }));
  assert.match(text, /1 controls \(1 column headers\) in 3 screens/);
  assert.match(text, /header-without-explanation/);
  assert.match(formatReport(judge({})), /Nothing was crawled/);
});

test('what the crawl did not reach is listed', () => {
  assert.match(formatReport(judge({ controls: [control()], skipped: ['/ 360: control limit reached'] })), /Not crawled:[\s\S]*control limit/);
});

test('while clicking, only reading requests to the local server leave the page', () => {
  const base = 'http://localhost:4173/';
  assert.equal(requestAllowed('GET', 'http://localhost:4173/main.js', base), true);
  assert.equal(requestAllowed('POST', 'http://localhost:4173/api/save', base), false);
  assert.equal(requestAllowed('GET', 'https://api.example.com/quote', base), false);
  assert.equal(requestAllowed('GET', 'data:image/png;base64,AAAA', base), true);
});

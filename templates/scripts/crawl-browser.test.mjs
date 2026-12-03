// How the crawl uses the browser, against a stand-in. What it reads from a real page is not covered here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { crawl } from './crawl-browser.mjs';

const BASE = 'http://localhost:4173/';

// An app with a theme button that remembers its choice, as long as the browser context lives.
function standInBrowser() {
  const seen = { open: 0, mostOpen: 0 };
  const newContext = async () => {
    let dark = false;
    let clicks = 0;
    let under = 0;
    const press = (index) => { clicks += 1; if (index === 0) dark = !dark; };
    seen.open += 1;
    seen.mostOpen = Math.max(seen.mostOpen, seen.open);
    const button = (index, name) => ({ index, kind: 'button', name, occurrence: 0, selected: false, disabled: false });
    const page = {
      goto: async () => {},
      waitForLoadState: async () => {},
      waitForTimeout: async () => { await nextTurn(); },
      on: () => {},
      url: () => BASE,
      // Releasing a held mouse button is a click, as in a browser.
      mouse: { move: async (x) => { under = Math.floor(x / 100); }, down: async () => {}, up: async () => press(under) },
      evaluate: async (read) => ({
        readScreen: () => ({ controls: [button(0, dark ? 'Light theme' : 'Dark theme'), button(1, 'Save')], tables: [], links: [], headers: [] }),
        readState: () => ({ content: String(clicks), colors: '' }),
        readCursor: () => ({ cursor: 'pointer', overText: false }),
      })[read.name](),
      locator: (selector) => {
        const index = Number(selector.match(/"(\d+)"/)[1]);
        return {
          getAttribute: async () => String(index),
          scrollIntoViewIfNeeded: async () => {},
          boundingBox: async () => ({ x: index * 100, y: 0, width: 10, height: 10 }),
          click: async () => press(index),
        };
      },
    };
    return { route: async () => {}, on: () => {}, newPage: async () => page, close: async () => { seen.open -= 1; } };
  };
  return { browser: { newContext }, seen };
}

const options = { routes: [], widths: [360, 740, 1920], maxRoutes: 5, maxControls: 10, timeBudgetSeconds: 60 };

test('every try starts without what an earlier click stored', async () => {
  const { browser, seen } = standInBrowser();
  const observed = await crawl({ browser, baseURL: BASE, options });
  assert.deepEqual(observed.skipped, []);
  assert.equal(observed.controls.length, 6, 'two controls at three widths');
  assert.equal(seen.open, 0, 'every context is closed again');
});

test('the widths are crawled at the same time', async () => {
  const { browser, seen } = standInBrowser();
  await crawl({ browser, baseURL: BASE, options });
  assert.equal(seen.mostOpen, 3);
});

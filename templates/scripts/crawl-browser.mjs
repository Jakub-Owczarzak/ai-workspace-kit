// The browser half of the interaction crawl: visit every route and tab at each width, try every control on a fresh
// page, and write down what changed. It gets Playwright's `browser` handed in, so the kit needs no dependency.
import { isDesktop, requestAllowed } from './crawl-rules.mjs';

const SETTLE_MS = 500;
const HOLD_MS = 700; // longer than a long-press delay and the usual tooltip delay
const ACTION_TIMEOUT_MS = 3000;
const MARK = 'data-factory-crawl';

// Runs in the page. Marks each control with a number and returns what it is, plus everything laid out as a table.
export function readScreen(mark) {
  const visible = (element) => {
    const box = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  };
  const label = (element) =>
    (element.getAttribute('aria-label') || element.innerText || element.getAttribute('title') || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  const markedHeader = '[role="columnheader"], th';

  // A table without roles: three or more lines whose cells start at the same horizontal positions.
  const layouts = new Map();
  for (const element of document.querySelectorAll('body *')) {
    const cells = [...element.children].filter(visible);
    if (cells.length < 3 || !visible(element) || element.getBoundingClientRect().height > 120) continue;
    const boxes = cells.map((cell) => cell.getBoundingClientRect());
    if (boxes.some((box, index) => index && box.left < boxes[index - 1].right - 1)) continue; // not side by side
    if (cells.filter((cell) => cell.innerText?.trim()).length < 3) continue; // other cells may hold only an icon
    const key = boxes.map((box) => Math.round(box.left / 4)).join(',');
    layouts.set(key, [...(layouts.get(key) ?? []), element]);
  }
  const grids = [...layouts.values()].filter((lines) => lines.length >= 3);
  const headerLines = grids.map((lines) => lines.reduce((top, line) => (line.getBoundingClientRect().top < top.getBoundingClientRect().top ? line : top)));

  // The frame of a table is the nearest box around its lines that is drawn (border or background), else the page.
  const drawn = (element) => {
    const style = getComputedStyle(element);
    return parseFloat(style.borderLeftWidth) > 0 || !['rgba(0, 0, 0, 0)', 'transparent'].includes(style.backgroundColor);
  };
  const measure = (line) => {
    let frame = line.parentElement;
    while (frame !== document.body && !drawn(frame)) frame = frame.parentElement;
    const style = getComputedStyle(frame);
    const lastCell = [...line.children].filter(visible).at(-1).getBoundingClientRect();
    // Counted from the inner left edge of the frame, so a pinned first column beside these lines is used width.
    const innerLeft = frame.getBoundingClientRect().left + frame.clientLeft + parseFloat(style.paddingLeft);
    return {
      contentWidth: lastCell.right - innerLeft,
      containerWidth: frame.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
    };
  };

  const tables = headerLines.map((line) => ({
    name: label(line),
    marked: Boolean(line.querySelector(markedHeader)),
    ...measure(line),
  }));
  const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
  // A marked table counts even when it is too small or too uneven for the layout search.
  for (const table of document.querySelectorAll('table, [role="table"], [role="grid"]')) {
    if (visible(table) && !headerLines.some((line) => table.contains(line))) {
      tables.push({ name: label(table), marked: Boolean(table.querySelector(markedHeader)) });
    }
  }

  const found = [...document.querySelectorAll('button, a[href], [role="button"], [role="link"], [role="tab"], [role="columnheader"], th')]
    .filter(visible)
    // A header cell that holds a button is tried through its button.
    .filter((element) => !(element.matches(markedHeader) && element.querySelector('button, [role="button"], a[href]')));
  // The look of a control: its box, and the letters of the first element in it that holds text.
  const lookOf = (element) => {
    const box = getComputedStyle(element);
    const written = [element, ...element.querySelectorAll('*')].find((one) => [...one.childNodes].some((node) => node.nodeType === 3 && node.textContent.trim()));
    // A control that shows only an icon has no letters: its inherited font would differ without anyone seeing it.
    const letters = written && getComputedStyle(written);
    return {
      ...(letters && { font: letters.fontFamily, 'font size': letters.fontSize, 'font weight': letters.fontWeight, 'text colour': letters.color }),
      background: box.backgroundColor,
      'corner radius': box.borderTopLeftRadius,
      height: `${Math.round(element.getBoundingClientRect().height)}px`,
    };
  };
  const seen = new Map();
  const controls = found.map((element, index) => {
    element.setAttribute(mark, String(index));
    const inHeader = element.closest(markedHeader) || headerLines.some((line) => line.contains(element));
    const role = element.getAttribute('role');
    const kind = inHeader ? 'header' : role === 'tab' ? 'tab' : element.matches('a[href], [role="link"]') ? 'link' : 'button';
    const name = label(element) || `unnamed ${kind}`;
    const occurrence = seen.get(`${kind} ${name}`) ?? 0;
    seen.set(`${kind} ${name}`, occurrence + 1);
    return {
      index, kind, name, occurrence, look: lookOf(element),
      selected: ['aria-selected', 'aria-current', 'aria-checked'].some((attribute) => !['false', null].includes(element.getAttribute(attribute))),
      disabled: element.disabled === true || element.getAttribute('aria-disabled') === 'true',
    };
  });
  const links = [...document.querySelectorAll('a[href]')].map((link) => link.href);
  return { controls, tables, overflow, links, headers:controls.filter((control) => control.kind === 'header').map((control) => control.name) };
}

// Runs in the page. The corners tell a theme change from a hover colour on the control itself.
function readState() {
  const states = [...document.querySelectorAll('[aria-selected], [aria-sort], [aria-expanded], [aria-checked], [aria-pressed]')]
    .map((element) => ['aria-selected', 'aria-sort', 'aria-expanded', 'aria-checked', 'aria-pressed'].map((name) => element.getAttribute(name)).join(','));
  const shown = [...document.querySelectorAll('body *')].filter((element) => element.getBoundingClientRect().width > 0 && getComputedStyle(element).visibility !== 'hidden' && getComputedStyle(element).opacity !== '0');
  const corners = [[4, 4], [innerWidth - 4, 4], [4, innerHeight - 4], [innerWidth - 4, innerHeight - 4]]
    .map(([x, y]) => document.elementFromPoint(x, y))
    .map((element) => (element ? `${getComputedStyle(element).backgroundColor} ${getComputedStyle(element).color}` : ''));
  return {
    content: JSON.stringify([location.href, document.body.innerText, states, shown.length]),
    colors: corners.join(';'),
  };
}

// Runs in the page: the cursor a mouse gets in the middle of the control.
function readCursor({ mark, index }) {
  const control = document.querySelector(`[${mark}="${index}"]`);
  const box = control.getBoundingClientRect();
  const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) ?? control;
  const style = getComputedStyle(hit);
  const hasText = [...hit.childNodes].some((node) => node.nodeType === 3 && node.textContent.trim());
  return { cursor: style.cursor, overText: hasText && style.userSelect !== 'none' };
}

const pause = (page) => page.waitForTimeout(SETTLE_MS);

// Opens a screen: the route, then the clicks that lead to it.
async function open(page, screen) {
  await page.goto(screen.route, { waitUntil: 'load', timeout: 30000 });
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {}); // a polling app never goes idle
  await pause(page);
  for (const step of screen.steps) {
    const wanted = await locate(page, step);
    if (!wanted) throw new Error(`"${step.name}" is gone`);
    await wanted.click({ timeout: ACTION_TIMEOUT_MS });
    await pause(page);
  }
}

async function locate(page, { kind, name, occurrence }) {
  const screen = await page.evaluate(readScreen, MARK);
  const control = screen.controls.find((item) => item.kind === kind && item.name === name && item.occurrence === occurrence);
  return control ? page.locator(`[${MARK}="${control.index}"]`) : null;
}

const centre = async (locator) => {
  await locator.scrollIntoViewIfNeeded({ timeout: ACTION_TIMEOUT_MS });
  const box = await locator.boundingBox();
  if (!box) throw new Error('not on screen');
  return [box.x + box.width / 2, box.y + box.height / 2];
};

// Tries one control: hover (desktop) or hold (phone), then a click, each in a fresh browser.
async function probe(visit, screen, control, width) {
  const desktop = isDesktop(width);
  const attention = await visit(screen, async (page) => {
    const target = await find(page, control);
    const [x, y] = await centre(target);
    const index = Number(await target.getAttribute(MARK));
    const cursor = await page.evaluate(readCursor, { mark: MARK, index });
    await page.mouse.move(0, 0);
    const rest = await page.evaluate(readState);
    await page.mouse.move(x, y);
    if (!desktop) await page.mouse.down();
    await page.waitForTimeout(HOLD_MS);
    const held = await page.evaluate(readState); // read before release: releasing is already a click
    if (!desktop) await page.mouse.up();
    return { cursor, changed: held.content !== rest.content };
  });

  const click = await visit(screen, async (page) => {
    const target = await find(page, control);
    if (control.disabled) return { changed: false, after: null };
    const before = await page.evaluate(readState);
    await target.click({ timeout: ACTION_TIMEOUT_MS });
    await pause(page);
    const state = await page.evaluate(readState);
    return {
      changed: state.content !== before.content || state.colors !== before.colors,
      after: { url: page.url(), screen: await page.evaluate(readScreen, MARK) },
    };
  });
  return {
    observation: { ...control, ...attention.cursor, hoverChanged: desktop ? attention.changed : null, pressChanged: desktop ? null : attention.changed, clickChanged: click.changed },
    after: click.after,
  };
}

async function find(page, control) {
  const target = await locate(page, control);
  if (!target) throw new Error('gone on a fresh visit');
  return target;
}

const pathOf = (url, base) => {
  const parsed = new URL(url, base);
  return parsed.origin === new URL(base).origin ? parsed.pathname + parsed.search : null;
};

async function crawlWidth({ visit, width, baseURL, options, observed, deadline, save }) {
  const queue = [...new Set([pathOf(baseURL, baseURL), ...options.routes])].map((route) => ({ route, steps: [] }));
  const routes = new Set(queue.map((screen) => screen.route));
  const layouts = new Set();
  const skip = (reason) => observed.skipped.push(`${width}: ${reason}`);
  const addRoute = (url) => {
    const route = pathOf(url, baseURL);
    if (!route || routes.has(route)) return;
    if (routes.size >= options.maxRoutes) return skip(`${route}: route limit ${options.maxRoutes} reached`);
    routes.add(route);
    queue.push({ route, steps: [] });
  };

  while (queue.length) {
    const screen = queue.shift();
    const state = screen.steps.map((step) => step.name).join(' > ');
    const at = { route: screen.route, state, width };
    if (Date.now() > deadline) { skip(`${screen.route} ${state}: out of time`); continue; }
    let read;
    try {
      read = await visit(screen, (page) => page.evaluate(readScreen, MARK));
    } catch (error) {
      skip(`${screen.route} ${state}: ${error.message.split('\n')[0]}`);
      continue;
    }
    observed.states += 1;
    layouts.add(`${screen.route} ${read.headers.join('|')}`);
    observed.tables.push(...read.tables.map((table) => ({ ...at, ...table })));
    observed.pages.push({ ...at, overflow: read.overflow });
    read.links.forEach(addRoute);

    // Behind a tab only what the tab brought is new: its headers, and controls the first screen did not have.
    const wanted = read.controls.filter((control) => !screen.known?.has(`${control.kind} ${control.name} ${control.occurrence}`));
    if (wanted.length > options.maxControls) skip(`${screen.route} ${state}: ${wanted.length - options.maxControls} controls over the limit ${options.maxControls}`);
    for (const control of wanted.slice(0, options.maxControls)) {
      if (Date.now() > deadline) { skip(`${screen.route} ${state}: out of time at "${control.name}"`); break; }
      try {
        const { observation, after } = await probe(visit, screen, control, width);
        observed.controls.push({ ...at, ...observation });
        if (!after) continue;
        if (pathOf(after.url, baseURL) !== screen.route) { addRoute(after.url); continue; }
        // A click that brings other column headers opened another tab or view: crawl it too, one step deep.
        const layout = `${screen.route} ${after.screen.headers.join('|')}`;
        if (screen.steps.length === 0 && after.screen.headers.length && !layouts.has(layout)) {
          layouts.add(layout);
          const known = new Set(read.controls.filter((item) => item.kind !== 'header').map((item) => `${item.kind} ${item.name} ${item.occurrence}`));
          queue.push({ route: screen.route, steps: [control], known });
        }
      } catch (error) {
        skip(`${screen.route} ${state}: "${control.name}": ${error.message.split('\n')[0]}`);
      }
    }
    save(observed);
  }
}

// Every visit gets its own browser context: what an earlier click stored (a theme, a sort order) is gone, so one
// control cannot spoil the next.
const visitor = ({ browser, baseURL, contextOptions, width }) => async (screen, use) => {
  const context = await browser.newContext({ ...contextOptions, baseURL, viewport: { width, height: isDesktop(width) ? 1000 : 800 } });
  try {
    await context.route('**/*', (route) =>
      requestAllowed(route.request().method(), route.request().url(), baseURL) ? route.continue() : route.abort());
    const page = await context.newPage();
    page.on('dialog', (dialog) => dialog.dismiss().catch(() => {}));
    context.on('page', (popup) => { if (popup !== page) popup.close().catch(() => {}); });
    await open(page, screen);
    return await use(page);
  } finally {
    await context.close();
  }
};

export async function crawl({ browser, baseURL, options, contextOptions = {}, save = () => {} }) {
  const observed = { controls: [], tables: [], pages: [], states: 0, skipped: [] };
  const deadline = Date.now() + options.timeBudgetSeconds * 1000;
  // The widths run side by side, each with the whole time budget.
  await Promise.all(options.widths.map((width) => {
    const visit = visitor({ browser, baseURL, contextOptions, width });
    return crawlWidth({ visit, width, baseURL, options, observed, deadline, save });
  }));
  save(observed);
  return observed;
}

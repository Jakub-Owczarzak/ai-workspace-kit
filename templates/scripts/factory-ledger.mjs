// The carry-forward ledger of the factory driver: what a review left open stays listed, with the bucket it came from, until a
// later reviewer closes it or the owner answers it. A bug or an old-code finding older than one bucket and still open holds the
// next commit; what nobody could check is only listed.
// The ledger lives in the driver state (`state.ledger`); `.claude/factory/ledger.md` is its readable copy.

const HEADING = /^(?:(?:Blocking findings|Other findings|Earlier findings|Compared|Ledger|Part \d+)\b|Blocking:)/i;
// "nothing further for these pairs" is a part of a split review saying it has nothing to add.
const NOTHING = /^(?:(?:none|nothing|n\/a|-)?|(?:none|nothing) (?:further|else|more)\b.*?)\.?$/i;
const ITEM = /^\s*(?:\d+\.|[-*])\s*/;

const plain = (line) => line.replace(ITEM, '').replace(/^\[[\w-]+\]\s*/, '').trim();
// Two wordings of one thing are rarely the same; case, spacing, line numbers and the last full stop are ignored.
const keyOf = (text) => text.toLowerCase().replace(/(\.\w+):\d+(?:-\d+)?/g, '$1').replace(/\s+/g, ' ').replace(/\.+$/, '').trim();
const heading = (line) => line.replace(/^\s*#+/, '').replace(/[*_]/g, '').trim();

// A reviewer words one finding anew each time. It is the same one when it has the same kind, names the same files and the same
// code (in backticks), and most of its other words are shared. Without a file named, only the same text counts.
const FILE_NAMED = /[\w/-]+(?:\.[\w-]+)*\.[a-z]{1,5}\b/g;
const named = (text, pattern) => [...new Set(text.match(pattern) ?? [])].sort().join(' ');
const words = (text) => new Set(text.replace(FILE_NAMED, ' ').match(/[\p{L}\p{N}]{3,}/gu) ?? []);
function sameItem(a, b) {
  const [first, second] = [keyOf(a.text), keyOf(b.text)];
  if (first === second) return true;
  if (a.kind !== b.kind || !named(first, FILE_NAMED) || named(first, FILE_NAMED) !== named(second, FILE_NAMED) || named(first, /`[^`]+`/g) !== named(second, /`[^`]+`/g)) return false;
  const [mine, theirs] = [words(first), words(second)];
  const shared = [...mine].filter((word) => theirs.has(word)).length;
  return shared / (mine.size + theirs.size - shared) >= 0.75;
}

/** Every "Not checked" line of a review, each part of a split one included, and nothing of what follows them. */
export function notChecked(reviewText) {
  const items = [];
  let inside = false;
  for (const line of String(reviewText).split(/\r?\n/)) {
    const title = heading(line);
    const opening = title.match(/^Not checked\b:?\s*(.*)$/i);
    if (opening) {
      inside = true;
      if (opening[1]) items.push(opening[1]);
    } else if (HEADING.test(title) || /^\s*#/.test(line)) inside = false;
    else if (inside && line.trim()) {
      if (items.length && /^\s+(?![-*]|\d+\.)/.test(line)) items[items.length - 1] += ` ${line.trim()}`;
      else items.push(line.replace(ITEM, '').trim());
    }
  }
  return items.map((item) => item.trim()).filter((item) => !NOTHING.test(item));
}

/** What one bucket's last review leaves open. */
export function collectItems(reviewText, { leftBugs = [], preExisting = [] } = {}) {
  const doubts = String(reviewText ?? '').split(/\r?\n/).filter((line) => /^\s*(?:\d+\.|[-*])\s*\[nit\]/i.test(line) && /\bunverified\b|\bcannot verify\b/i.test(line));
  return [
    ...leftBugs.map((line) => ({ kind: 'bug', text: plain(line) })),
    ...preExisting.map((line) => ({ kind: 'pre-existing', text: plain(line) })),
    ...doubts.map((line) => ({ kind: /\bcannot verify\b/i.test(line) ? 'cannot verify' : 'unverified', text: plain(line) })),
    ...notChecked(reviewText ?? '').map((text) => ({ kind: 'not checked', text })),
  ].filter((item) => item.text);
}

/** `- L1: closed: <reason>` or `- L1: open: <reason>` lines of a review. */
export function reviewerAnswers(text) {
  const answers = new Map();
  for (const match of String(text ?? '').matchAll(/^[ \t]*(?:\d+\.|[-*])?[ \t]*(L\d+)[ \t]*[:—–-][ \t]*(closed|open)\b[ \t]*[:—–,-]?[ \t]*(.*)$/gim)) {
    answers.set(match[1].toUpperCase(), { state: match[2].toLowerCase(), reason: match[3].trim() });
  }
  return answers;
}

/** `L1: accepted` or `L1: keep open` lines of an answers file the owner wrote. */
export function ownerLines(text) {
  const answers = new Map();
  for (const match of String(text ?? '').matchAll(/^[ \t]*(?:[-*][ \t]*)?(?:Ledger[ \t]+)?(L\d+)[ \t]*:[ \t]*(accepted|keep open)\b/gim)) {
    answers.set(match[1].toUpperCase(), match[2].toLowerCase());
  }
  return answers;
}

/**
 * Brings the ledger up to date before `bucket` is committed: the reviewer's and the owner's answers, then what this review
 * leaves open. `overdue` holds the items that stop the commit. Safe to call again for the same bucket.
 * What nobody could check (a doubt, a "Not checked" line) never stops a commit: an answer to it changes nothing that is built, so
 * it only stays listed, in the report and the pull request.
 * With `autonomy: 'full'` only a bug left in the code stops the commit: any other old item (a finding in code the bucket did not
 * touch) is kept open by the autonomy rule, stays listed for the owner and is returned in `autoKept`.
 */
const UNCHECKED = new Set(['unverified', 'cannot verify', 'not checked']);

export function updateLedger(state, { bucket, reviewText = '', leftBugs, preExisting, ownerText = [], autonomy = 'off' }) {
  const ledger = (state.ledger ??= { items: [], buckets: [] });
  const id = String(bucket);
  if (!ledger.buckets.includes(id)) ledger.buckets.push(id);
  const turn = ledger.buckets.indexOf(id);
  for (const [name, answer] of reviewerAnswers(reviewText)) {
    const item = ledger.items.find((entry) => entry.id === name && entry.status === 'open' && entry.bucket !== id);
    if (item && answer.state === 'closed') Object.assign(item, { status: 'closed', closedIn: id, note: answer.reason });
  }
  const added = [];
  for (const found of collectItems(reviewText, { leftBugs, preExisting })) {
    if (ledger.items.some((item) => sameItem(item, found) && (item.status !== 'closed' || item.bucket === id))) continue;
    const item = { id: `L${ledger.items.length + 1}`, bucket: id, ...found, status: 'open' };
    ledger.items.push(item);
    added.push(item);
  }
  for (const [name, answer] of ownerText.flatMap((text) => [...ownerLines(text)])) {
    const item = ledger.items.find((entry) => entry.id === name && entry.status === 'open');
    if (!item) continue;
    // The script reads a file; it cannot tell who wrote it, so the ledger says "an answers file", not "the owner".
    if (answer === 'accepted') Object.assign(item, { status: 'accepted', acceptedBy: 'file' });
    else Object.assign(item, { kept: true, keptBy: 'file' });
  }
  const overdue = ledger.items.filter((item) => item.status === 'open' && !item.kept && !UNCHECKED.has(item.kind) && turn - ledger.buckets.indexOf(item.bucket) >= 2);
  if (autonomy !== 'full') return { added, overdue, autoKept: [] };
  const autoKept = overdue.filter((item) => item.kind !== 'bug');
  for (const item of autoKept) Object.assign(item, { kept: true, keptBy: 'autonomy' });
  return { added, overdue: overdue.filter((item) => item.kind === 'bug'), autoKept };
}

const openBefore = (ledger, ids) => (ledger?.items ?? []).filter((item) => item.status === 'open' && !ids.map(String).includes(item.bucket));
export const describeItem = (item) => `${item.id} (bucket ${item.bucket}, ${item.kind}): ${item.text}`;

/** What the reviewer of `bucket` is asked about the items earlier buckets left open. */
export function reviewerLedgerText(ledger, bucket) {
  const open = openBefore(ledger, [bucket]);
  if (!open.length) return '';
  return `\n\nEarlier buckets left these items open. Check each, and answer every one in a section \`Ledger\` placed before \`Not checked\`, one line each, without a [bug] or [nit] tag: \`- L1: closed: <what you checked>\` or \`- L1: open: <why>\`. Close only what you checked yourself; an item you do not answer stays open. Do not repeat these items as findings or under Not checked.\n${open.map((item) => `- ${describeItem(item)}`).join('\n')}`;
}

/** The open items from buckets outside this pull request, for its Known gaps. */
export const carriedLines = (ledger, ids) => openBefore(ledger, ids).map((item) => `Carried forward ${describeItem(item)}${item.keptBy === 'autonomy' ? ' [kept open by the autonomy rule, not answered by anyone: yours to decide]' : ''}`);

export const openLines = (ledger) => openBefore(ledger, []).map(describeItem);

export function renderLedger(ledger) {
  const cell = (value) => String(value ?? '').replace(/\|/g, '\\|');
  const kept = (item) => (item.keptBy === 'autonomy' ? 'open (kept by the autonomy rule: yours to decide at the end)' : 'open (kept by an answers file)');
  const status = (item) => (item.status === 'closed' ? `closed in bucket ${item.closedIn}` : item.status === 'open' && item.kept ? kept(item) : item.status === 'accepted' && item.acceptedBy === 'file' ? 'accepted (by an answers file)' : item.status);
  const rows = (ledger?.items ?? []).map((item) => `| ${item.id} | ${item.bucket} | ${item.kind} | ${status(item)} | ${cell(item.text)}${item.note ? ` — ${cell(item.note)}` : ''} |`);
  return ['# Carry-forward ledger', '', '| Item | Bucket | Kind | State | What |', '|---|---|---|---|---|', ...rows, ''].join('\n');
}

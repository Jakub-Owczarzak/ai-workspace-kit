// The final sweep of a factory run, after its last bucket: every design frame as built or not built, and what the last
// look through the running app found. It reports; it never stops a run.

import { basename, extname } from 'node:path';
import { bucketText, parseBucketMap } from './factory-guard.mjs';

const LISTED = 40;
const HEADING = '### Final sweep';

/** The screenshot names a bucket's `Design images:` lines give to a node (`10:1 = table-web-1920-dark`). */
function referenceNames(text, node) {
  const lines = text.split('\n').filter((line) => /^\s*-\s*Design images:/i.test(line)).join('\n');
  return [...lines.matchAll(/(\d+)[:-](\d+)\s*=\s*([\w.-]+)/g)].filter((match) => `${match[1]}:${match[2]}` === node).map((match) => match[3].replace(/\.(?:png|jpe?g|webp)$/i, ''));
}

/** `frames` as the plan audit lists them; `shots` maps a bucket id to its screenshot files. */
export function coverage({ frames, planText, shots = {} }) {
  const done = new Set(parseBucketMap(planText).filter((bucket) => !bucket.pending).map((bucket) => String(bucket.id)));
  return frames.map(({ id, name, buckets, outOfScope }) => {
    const row = (state, built = false) => ({ id, name, state, built, outOfScope: !buckets.length && outOfScope });
    if (!buckets.length) return row(outOfScope ? 'out of scope' : 'not built: in no bucket');
    const finished = buckets.filter((bucket) => done.has(String(bucket)));
    if (!finished.length) return row(`not built: bucket ${buckets.join(', ')} is not done`);
    for (const bucket of finished) {
      const names = referenceNames(bucketText(planText, bucket), id);
      const shot = (shots[bucket] ?? []).find((file) => names.includes(basename(file, extname(file))));
      if (shot) return row(`built in bucket ${bucket}: ${shot.replaceAll('\\', '/')}`, true);
    }
    return row(`built in bucket ${finished.join(', ')}, no screenshot of this frame`, true);
  });
}

const capped = (lines) => (lines.length > LISTED ? [...lines.slice(0, LISTED), `- and ${lines.length - LISTED} more in the report`] : lines);

/** `crawl` is `{ complete, report, findings }` with the findings as lines, or null when the app was not clicked through. */
export function formatSweep({ rows, crawl }) {
  const parts = [];
  if (rows.length) {
    const built = rows.filter((row) => row.built).length;
    const outside = rows.filter((row) => row.outOfScope).length;
    // A built frame with its screenshot needs nobody's eye here.
    const worth = rows.filter((row) => !row.outOfScope && !(row.built && !row.state.includes('no screenshot')));
    parts.push(`${rows.length} design frame(s): ${built} built, ${rows.length - built - outside} not built, ${outside} out of scope.`);
    if (worth.length) parts.push(capped(worth.map((row) => `- ${row.id} ${row.name}: ${row.state}`)).join('\n'));
  }
  if (crawl) {
    parts.push(`The last look through the running app (${crawl.report})${crawl.complete ? '' : ' did not finish, so it saw only part and'} found ${crawl.findings.length}. It uses no model and can be wrong.`);
    if (crawl.findings.length) parts.push(capped(crawl.findings.map((line) => `- ${line}`)).join('\n'));
  }
  return parts.join('\n\n');
}

/** A pull request text with the sweep in it, replacing an earlier one, before the token usage. */
export function withSweepSection(text, sweep) {
  const without = text.replace(new RegExp(`\\n*${HEADING}\\n[\\s\\S]*?(?=\\n### |$(?![\\s\\S]))`), '');
  const at = without.indexOf('\n### Token usage');
  const head = (at === -1 ? without : without.slice(0, at)).replace(/\n+$/, '');
  const tail = at === -1 ? '' : without.slice(at);
  return `${head}\n\n${HEADING}\n\n${sweep}\n${tail}`;
}

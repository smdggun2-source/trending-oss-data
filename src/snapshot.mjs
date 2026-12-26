// Daily snapshot of every public GitHub repository with at least MIN_STARS stars.
//
// The Search API returns at most 1,000 results per query, so the star range is
// cut into slices that each hold <= 1,000 repositories. Slice widths adapt as we
// go: dense low-star ranges get narrow slices, sparse high-star ranges wide ones.
//
// Output: out/snapshot-YYYY-MM-DD.json.gz
//   { date, minStars, fields, rows: [[id, full_name, stars, forks, description,
//     language, license, pushed_at, created_at, archived], ...] }
//
// Env: GITHUB_TOKEN (required), MIN_STARS (default 500), OUT_DIR (default out)

import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { join } from 'node:path';

const TOKEN = process.env.GITHUB_TOKEN;
if (!TOKEN && !process.env.SNAPSHOT_TEST) { console.error('GITHUB_TOKEN is not set'); process.exit(1); }
const MIN_STARS = Number(process.env.MIN_STARS || 500);
const OUT_DIR = process.env.OUT_DIR || 'out';
const CAP = 1000;          // Search API result cap per query
const PER_PAGE = 100;
const SEARCH_GAP_MS = 2100; // 30 search requests per minute

let lastSearchAt = 0;
let searchCalls = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// GitHub sometimes answers with "incomplete_results": some matches were left
// out. Ask again (up to 3 more times) before taking such a page.
let incompleteLeft = 0;
async function search(q, page) {
  for (let i = 0; ; i++) {
    const j = await searchOnce(q, page);
    if (!j.incomplete_results) return j;
    if (i >= 3) { incompleteLeft++; console.warn(`  incomplete_results for "${q}" page ${page}, kept as is`); return j; }
    await sleep(10000 * (i + 1));
  }
}

async function searchOnce(q, page) {
  const wait = lastSearchAt + SEARCH_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=${PER_PAGE}&page=${page}`;
  for (let attempt = 1; ; attempt++) {
    lastSearchAt = Date.now();
    searchCalls++;
    let res;
    // A dropped connection, no answer for a minute or an answer cut off half
    // way: asked again like a server error (one of these used to end the day's run).
    try {
      res = await fetch(url, {
        signal: AbortSignal.timeout(60000),
        headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'trending-oss-data' }
      });
      if (res.ok) return await res.json();
    } catch (e) {
      const why = e.cause?.code || e.cause?.message || e.message;
      if (attempt >= 6) throw new Error(`search failed (${why}) for "${q}" page ${page}`);
      console.warn(`  no answer (${why}), waiting ${2 * 2 ** attempt}s (attempt ${attempt})`);
      await sleep(2000 * 2 ** attempt);
      continue;
    }
    const limited = res.status === 403 || res.status === 429;
    if (attempt >= 6 || !(limited || res.status >= 500)) {
      throw new Error(`search failed ${res.status} for "${q}" page ${page}: ${await res.text()}`);
    }
    // Secondary/primary rate limit: honour retry-after or the reset time.
    const retryAfter = Number(res.headers.get('retry-after'));
    const reset = Number(res.headers.get('x-ratelimit-reset'));
    const remaining = res.headers.get('x-ratelimit-remaining');
    let ms = 2000 * 2 ** attempt;
    if (retryAfter) ms = retryAfter * 1000;
    else if (remaining === '0' && reset) ms = Math.max(1000, reset * 1000 - Date.now() + 1000);
    console.warn(`  ${res.status}, waiting ${Math.round(ms / 1000)}s (attempt ${attempt})`);
    await sleep(ms);
  }
}

const rows = new Map();
function keep(items) {
  for (const r of items) {
    rows.set(r.id, [r.id, r.full_name, r.stargazers_count, r.forks_count, r.description || '',
      r.language || '', r.license?.spdx_id || '', r.pushed_at, r.created_at, r.archived ? 1 : 0]);
  }
}

// Fetch every page of a query whose total is known to be <= CAP.
async function drain(q, first) {
  keep(first.items);
  const pages = Math.ceil(Math.min(first.total_count, CAP) / PER_PAGE);
  for (let p = 2; p <= pages; p++) keep((await search(q, p)).items);
}

// A single star value with more than CAP repositories: split by creation year.
async function drainByYear(stars) {
  const thisYear = new Date().getUTCFullYear();
  for (let y = 2008; y <= thisYear; y++) {
    const q = `stars:${stars} created:${y}-01-01..${y}-12-31`;
    const first = await search(q, 1);
    if (first.total_count > CAP) console.warn(`  still over cap: ${q} (${first.total_count})`);
    await drain(q, first);
  }
}

async function main() {
  const started = Date.now();
  const date = new Date().toISOString().slice(0, 10);
  const total = (await search(`stars:>=${MIN_STARS}`, 1)).total_count;
  console.log(`${date}: ${total} repositories with >= ${MIN_STARS} stars`);

  let lo = MIN_STARS;
  let width = 4;
  let collected = 0;
  for (;;) {
    if (total - collected <= CAP * 0.9) {
      const q = `stars:>=${lo}`;
      const first = await search(q, 1);
      if (first.total_count <= CAP) {
        await drain(q, first);
        console.log(`  ${q}: ${first.total_count} (last slice)`);
        break;
      }
    }
    let hi = lo + width - 1;
    let q = `stars:${lo}..${hi}`;
    let first = await search(q, 1);
    while (first.total_count > CAP && hi > lo) {
      hi = lo + Math.floor((hi - lo) / 2);
      q = hi === lo ? `stars:${lo}` : `stars:${lo}..${hi}`;
      first = await search(q, 1);
    }
    // Past the top: if what is left fits in one query, take it and stop, even
    // when the running count drifted (stars change while we collect).
    if (first.total_count === 0) {
      const rest = await search(`stars:>=${lo}`, 1);
      if (rest.total_count <= CAP) { await drain(`stars:>=${lo}`, rest); console.log(`  stars:>=${lo}: ${rest.total_count} (last slice)`); break; }
    }
    if (first.total_count > CAP) await drainByYear(lo);
    else await drain(q, first);
    collected += first.total_count;
    console.log(`  ${q}: ${first.total_count} (collected ~${collected}/${total}, ${searchCalls} calls)`);
    // Aim the next slice at ~800 results.
    const n = Math.max(first.total_count, 1);
    width = Math.max(1, Math.round((hi - lo + 1) * Math.min(4, 800 / n)));
    lo = hi + 1;
  }

  const out = {
    date, minStars: MIN_STARS,
    fields: ['id', 'full_name', 'stars', 'forks', 'description', 'language', 'license', 'pushed_at', 'created_at', 'archived'],
    rows: [...rows.values()].filter((r) => r[2] >= MIN_STARS).sort((a, b) => b[2] - a[2])
  };
  // Far fewer than GitHub counted at the start means pages went missing: write
  // nothing, so yesterday's snapshot stays published (the publish step fails).
  checkSize(out.rows.length, total, await prevCount());
  await mkdir(OUT_DIR, { recursive: true });
  const file = join(OUT_DIR, `snapshot-${date}.json.gz`);
  await writeFile(file, gzipSync(JSON.stringify(out)));
  const mins = ((Date.now() - started) / 60000).toFixed(1);
  console.log(`wrote ${file}: ${out.rows.length} repositories (expected ~${total}), ${searchCalls} search calls, ${mins} min`);
}

// Yesterday's count (same star limit), or null when there is none to compare with.
async function prevCount() {
  const p = process.env.PREV_SNAPSHOT;
  if (!p || !existsSync(p)) return null;
  try { const d = JSON.parse(gunzipSync(await readFile(p))); return d.minStars === MIN_STARS && Array.isArray(d.rows) ? d.rows.length : null; } catch { return null; }
}

// Nothing, far fewer than GitHub counted at the start, or far fewer than
// yesterday means pages went missing: write nothing, so yesterday's snapshot
// stays published (the publish step fails).
export function checkSize(n, total, prev) {
  if (!n) throw new Error('no repositories collected; not publishing');
  if (n < total * 0.97) throw new Error(`only ${n} of ~${total} repositories collected (${incompleteLeft} incomplete pages); not publishing`);
  if (prev && n < prev * 0.9) throw new Error(`only ${n} repositories, yesterday ${prev}; not publishing`);
}

if (!process.env.SNAPSHOT_TEST) main().catch((e) => { console.error(e); process.exit(1); });

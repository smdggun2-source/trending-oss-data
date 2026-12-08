// Star gains per repository over 30 / 90 / 365 days, and the small file the app reads.
//
// Each run:
//  1. Folds the newest daily snapshot into the state: one count of new stars per
//     UTC day per repository (snapshot of day t minus snapshot of day t-1 = stars
//     received on day t-1).
//  2. Backfills repositories the state has not seen yet from GitHub's star-history
//     endpoint (/repositories/{id}/stargazers/history: daily counts, 30 weeks a page),
//     until the request budget for this run is spent. Newest repositories go first.
//  3. Writes trending-latest.json.gz: top lists per period, plus how far the backfill is.
//
// State (history.json.gz): { v, snapDate, repos: { id: { s, e, f, c } } }
//   s: stars in the snapshot of snapDate     e: last day (days since epoch) in c
//   c: new stars per day, oldest first, ending at e (at most KEEP days)
//   f: 1 when c reaches back to the repository's creation
//   m: day the repository first went missing from the snapshot (dropped after 7 days)
//
// Env: GITHUB_TOKEN (required), SNAPSHOT (path to snapshot .json.gz), STATE_IN (optional),
//      OUT_DIR (default out), MAX_MINUTES (default 50), TOP (default 100)

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { join } from 'node:path';

const TOKEN = process.env.GITHUB_TOKEN;
if (!TOKEN) { console.error('GITHUB_TOKEN is not set'); process.exit(1); }
const SNAPSHOT = process.env.SNAPSHOT;
if (!SNAPSHOT) { console.error('SNAPSHOT is not set'); process.exit(1); }
const STATE_IN = process.env.STATE_IN;
const OUT_DIR = process.env.OUT_DIR || 'out';
const MAX_MS = Number(process.env.MAX_MINUTES || 50) * 60000;
const TOP = Number(process.env.TOP || 100);
const KEEP = 370;
const PERIODS = [30, 90, 365];
const DAY = 86400000;

const started = Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dayOf = (iso) => Math.floor(Date.parse(iso) / DAY);
const isoOf = (d) => new Date(d * DAY).toISOString().slice(0, 10);
const readGz = async (p) => JSON.parse(gunzipSync(await readFile(p)));

let calls = 0;
let outOfBudget = false;

// GET with rate-limit handling. Returns { status, data, next } or null when the budget is spent.
async function get(url) {
  for (let attempt = 1; ; attempt++) {
    if (Date.now() - started > MAX_MS) { outOfBudget = true; return null; }
    calls++;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'trending-oss-data' }
    });
    const remaining = Number(res.headers.get('x-ratelimit-remaining'));
    if (res.ok) {
      if (remaining < 100) outOfBudget = true; // leave some for publishing
      const next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') || '')?.[1] || null;
      return { status: res.status, data: await res.json(), next };
    }
    if (res.status === 404 || res.status === 451 || res.status === 422) return { status: res.status, data: null, next: null };
    const limited = res.status === 403 || res.status === 429;
    if (limited && remaining === 0) { outOfBudget = true; return null; } // primary limit: next run continues
    if (attempt >= 5 || !(limited || res.status >= 500)) throw new Error(`${res.status} for ${url}: ${await res.text()}`);
    const retryAfter = Number(res.headers.get('retry-after'));
    const ms = retryAfter ? retryAfter * 1000 : 2000 * 2 ** attempt;
    console.warn(`  ${res.status}, waiting ${Math.round(ms / 1000)}s`);
    await sleep(ms);
  }
}

// Daily counts for one repository, days <= endDay. Fetches a second page only when the
// first 30 weeks suggest the year total could matter for the lists.
async function backfill(id, stars, endDay) {
  const counts = new Map();
  let url = `https://api.github.com/repositories/${id}/stargazers/history`;
  let page = 0;
  let sinceCreation = false;
  while (url) {
    const r = await get(url);
    if (!r) return null;
    if (r.status !== 200) return { gone: true };
    page++;
    for (const w of r.data) {
      const d0 = Math.floor(w.week / 86400);
      w.days.forEach((n, i) => { if (d0 + i <= endDay && d0 + i > endDay - KEEP) counts.set(d0 + i, n); });
    }
    if (!r.next) { sinceCreation = true; break; }
    const sum = [...counts.values()].reduce((a, b) => a + b, 0);
    const oldest = Math.min(...counts.keys());
    if (page >= 2 || oldest <= endDay - KEEP + 1) break;
    if (sum < 300 && sum < 0.25 * Math.max(stars - sum, 500)) break;
    url = r.next;
  }
  const first = counts.size ? Math.min(...counts.keys()) : endDay + 1;
  const c = [];
  for (let d = Math.max(first, endDay - KEEP + 1); d <= endDay; d++) c.push(counts.get(d) || 0);
  return { s: stars, e: endDay, f: sinceCreation ? 1 : 0, c };
}

function windowGain(r, P) {
  const n = Math.min(P, r.c.length);
  let g = 0;
  for (let i = r.c.length - n; i < r.c.length; i++) g += r.c[i];
  const exact = n === P || r.f === 1;
  if (!exact && n > 0) g = Math.round(g * P / n);
  return { g: Math.max(0, g), exact };
}

async function main() {
  const snap = await readGz(SNAPSHOT);
  const snapDay = dayOf(snap.date);
  const state = STATE_IN && existsSync(STATE_IN) ? await readGz(STATE_IN) : { v: 1, snapDate: null, repos: {} };
  const repos = state.repos;
  const rows = new Map(snap.rows.map((r) => [String(r[0]), r]));
  let changed = false;

  // 1. Fold the snapshot in.
  if (state.snapDate !== snap.date) {
    const endDay = snapDay - 1;
    let applied = 0;
    for (const [id, r] of Object.entries(repos)) {
      const row = rows.get(id);
      if (!row) { r.m ??= snapDay; if (snapDay - r.m >= 7) delete repos[id]; continue; }
      delete r.m;
      const gap = endDay - r.e;
      if (gap <= 0) continue;
      const diff = row[2] - r.s;
      const each = Math.trunc(diff / gap); // a missed day spreads the change evenly
      for (let i = 0; i < gap; i++) r.c.push(i === gap - 1 ? diff - each * (gap - 1) : each);
      if (r.c.length > KEEP) r.c.splice(0, r.c.length - KEEP);
      r.s = row[2]; r.e = endDay; applied++;
    }
    console.log(`folded snapshot ${snap.date} into ${applied} repositories`);
    state.snapDate = snap.date;
    changed = true;
  }

  // 2. Backfill what the state has not seen, newest repositories first.
  const queue = snap.rows.filter((r) => !repos[String(r[0])]).sort((a, b) => b[8].localeCompare(a[8]));
  let filled = 0;
  for (const row of queue) {
    if (outOfBudget) break;
    const r = await backfill(row[0], row[2], snapDay - 1);
    if (!r) break;
    if (!r.gone) { repos[String(row[0])] = r; filled++; changed = true; }
    if (filled % 500 === 0 && filled) console.log(`  backfilled ${filled}/${queue.length} (${calls} calls)`);
  }
  const pending = snap.rows.filter((r) => !repos[String(r[0])]).length;
  console.log(`backfilled ${filled}, pending ${pending}, ${calls} calls, ${((Date.now() - started) / 60000).toFixed(1)} min`);
  await mkdir(OUT_DIR, { recursive: true });
  await writeFile(join(OUT_DIR, "pending.txt"), String(pending));

  if (!changed) { console.log('nothing changed'); return; }

  // 3. Star check. Forks per star are the one signal we have for every repository
  //    (GitHub no longer shows who starred). Typical: ~100 forks per 1,000 stars;
  //    under 10 is in the bottom 1-2%. Level 1 = worth a look, level 2 = suspicious:
  //    a young repository whose low-fork stars also came in a 3-day burst, or whose
  //    owner has 3+ young low-fork repositories. Old organisations' read-only mirrors
  //    (symfony/*) also have few forks, so level 2 only applies to the last 2 years.
  const lowFork = (row) => row[3] * 1000 < 10 * row[2];
  const young = (row) => snapDay - dayOf(row[8]) <= 730;
  const ownerLow = {};
  for (const row of snap.rows) if (lowFork(row) && young(row)) { const o = row[1].split('/')[0]; ownerLow[o] = (ownerLow[o] || 0) + 1; }
  function starCheck(row, r) {
    if (!lowFork(row)) return [0, ''];
    if (!young(row)) return [1, 'lowfork'];
    if (ownerLow[row[1].split('/')[0]] >= 3) return [2, 'cluster'];
    if (r) {
      let tot = 0, best = 0;
      for (const n of r.c) tot += n;
      for (let i = 0; i + 3 <= r.c.length; i++) best = Math.max(best, r.c[i] + r.c[i + 1] + r.c[i + 2]);
      if (tot >= 500 && best >= 0.8 * tot) return [2, 'burst'];
    }
    return [1, 'lowfork'];
  }

  // 4. Lists for the app. Level-2 repositories are left out of the lists; `hidden`
  //    says which ones would have made the top, so the app can offer to show them.
  const scored = [];
  for (const row of snap.rows) {
    const r = repos[String(row[0])];
    if (!r) continue;
    const per = PERIODS.map((P) => {
      const { g, exact } = windowGain(r, P);
      return { g, exact, score: g / Math.max(row[2] - g, 500) };
    });
    scored.push({ row, per, check: starCheck(row, r) });
  }
  const used = new Map();
  const idx = ({ row }) => { if (!used.has(row[0])) used.set(row[0], used.size); return used.get(row[0]); };
  const pick = (arr) => ({
    ids: arr.filter((x) => x.check[0] < 2).slice(0, TOP).map(idx),
    hidden: arr.slice(0, TOP).filter((x) => x.check[0] === 2).map(idx)
  });
  const lists = {};
  PERIODS.forEach((P, i) => {
    const has = scored.filter((x) => x.per[i].g > 0);
    const many = pick([...has].sort((a, b) => b.per[i].g - a.per[i].g || b.row[2] - a.row[2]));
    const fast = pick([...has].sort((a, b) => b.per[i].score - a.per[i].score || b.per[i].g - a.per[i].g));
    lists[P] = { many: many.ids, fast: fast.ids, hidden: { many: many.hidden, fast: fast.hidden } };
  });
  const all = pick([...scored].sort((a, b) => b.row[2] - a.row[2]));
  lists.all = all.ids;
  lists.hidden = { all: all.hidden };
  const byId = new Map(scored.map((x) => [x.row[0], x]));
  const out = {
    date: snap.date,
    asOf: isoOf(snapDay - 1),
    coverage: { done: snap.rows.length - pending, total: snap.rows.length },
    periods: PERIODS,
    fields: ['full_name', 'stars', 'forks', 'description', 'language', 'license', 'pushed_at', 'created_at', 'archived', 'gains', 'exact', 'star_check'],
    repos: [...used.keys()].map((id) => {
      const { row, per, check } = byId.get(id);
      return [row[1], row[2], row[3], row[4], row[5], row[6], row[7], row[8], row[9], per.map((p) => p.g), per.map((p) => (p.exact ? 1 : 0)), check];
    }),
    lists
  };
  await mkdir(OUT_DIR, { recursive: true });
  await writeFile(join(OUT_DIR, 'trending-latest.json.gz'), gzipSync(JSON.stringify(out)));
  await writeFile(join(OUT_DIR, 'history.json.gz'), gzipSync(JSON.stringify(state)));
  console.log(`wrote trending-latest.json.gz (${out.repos.length} repositories) and history.json.gz`);
}

main().catch((e) => { console.error(e); process.exit(1); });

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
//   a: [first, last] day ranges in c that were filled by spreading one change over
//      days the snapshot missed (the split per day is a guess; see windowGain)
//
// Env: GITHUB_TOKEN (required), SNAPSHOT (path to snapshot .json.gz), STATE_IN (optional),
//      OUT_DIR (default out), MAX_MINUTES (default 50), TOP (default 100)

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { readAdvisories, needsCheck, nextHealth } from './advisories.mjs';

const TOKEN = process.env.GITHUB_TOKEN;
if (!TOKEN) { console.error('GITHUB_TOKEN is not set'); process.exit(1); }
const SNAPSHOT = process.env.SNAPSHOT;
if (!SNAPSHOT) { console.error('SNAPSHOT is not set'); process.exit(1); }
const STATE_IN = process.env.STATE_IN;
const LATEST_IN = process.env.LATEST_IN;   // the app file now published, if any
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
    let res, data;
    // A dropped connection or an answer cut off half way is asked again.
    try {
      res = await fetch(url, {
        signal: AbortSignal.timeout(60000),
        headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'trending-oss-data' }
      });
      if (res.ok) data = await res.json();
    } catch (e) {
      if (attempt >= 5) throw e;
      await sleep(2000 * 2 ** attempt);
      continue;
    }
    // A missing header must not read as 0 (that would stop the run at once).
    const rh = res.headers.get('x-ratelimit-remaining');
    const remaining = rh === null ? Infinity : Number(rh);
    if (res.ok) {
      // Leave enough for the health checks of every listed repository (up to ~700) and publishing.
      if (remaining < 900) outOfBudget = true;
      const next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') || '')?.[1] || null;
      return { status: res.status, data, next };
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

// Daily counts for one repository, days <= endDay. The snapshot was taken some
// hours into the next day, so its stars hold a part of that day too. That part
// goes to endDay, as when a snapshot is folded in; otherwise it is in no day at
// all, and a project that rises fast on its first day looks much slower. Fetches a second page only when the
// first 30 weeks suggest the year total could matter for the lists, or when the
// repository has so many stars that it could reach the year lists whatever the
// first page says (mayMatter; see yearCouldMatter).
async function backfill(id, stars, endDay, mayMatter = false) {
  const counts = new Map();
  let url = `https://api.github.com/repositories/${id}/stargazers/history`;
  let page = 0;
  let sinceCreation = false;
  let snapPart = 0;   // stars of the snapshot's own day, up to now
  while (url) {
    const r = await get(url);
    if (!r) return null;
    if (r.status !== 200) return { gone: true };
    page++;
    for (const w of r.data) {
      const d0 = Math.floor(w.week / 86400);
      w.days.forEach((n, i) => { if (d0 + i <= endDay && d0 + i > endDay - KEEP) counts.set(d0 + i, n); if (d0 + i === endDay + 1) snapPart = n; });
    }
    if (!r.next) { sinceCreation = true; break; }
    const sum = [...counts.values()].reduce((a, b) => a + b, 0);
    const oldest = Math.min(...counts.keys());
    if (page >= 2 || oldest <= endDay - KEEP + 1) break;
    if (!mayMatter && sum < 300 && sum < 0.25 * Math.max(stars - sum, 500)) break;
    url = r.next;
  }
  const first = counts.size ? Math.min(...counts.keys()) : endDay + 1;
  const c = [];
  for (let d = Math.max(first, endDay - KEEP + 1); d <= endDay; d++) c.push(counts.get(d) || 0);
  const r = { s: stars, e: endDay, f: sinceCreation ? 1 : 0, c };
  // Known since creation: exactly what is missing. Otherwise the count of that
  // day, only while it is still that day (later it holds stars of the next snapshot).
  if (wholeLife(r)) addLost(r);
  else if (c.length && Math.floor(Date.now() / DAY) === endDay + 1) c[c.length - 1] += Math.max(0, snapPart);
  return r;
}

// Every day since the repository was made is known and kept.
const wholeLife = (r) => r.f === 1 && r.c.length < KEEP;
// All the stars of such a repository were received on the known days. Stars in
// no day (the first snapshot's own day, not counted before 2026-12-27) are put
// on the last day, or, for one counted for longer, on the day it reached 500
// stars, which is when the snapshots first had it (they began on 2026-12-07).
const FIRST_DAY = dayOf('2026-12-06');
function addLost(r) {
  const lost = r.s - r.c.reduce((a, b) => a + b, 0);
  if (lost <= 0) return 0;
  if (!r.c.length) { r.c.push(lost); return lost; }
  let sum = 0, i = r.c.findIndex((n) => (sum += n) >= 500);
  if (i < 0) i = r.c.length - 1;
  r.c[Math.min(r.c.length - 1, Math.max(i, FIRST_DAY - (r.e - r.c.length + 1)))] += lost;
  return lost;
}

// A year that is not fully known (fewer than 365 days, not since creation).
const yearShort = (r) => r.c.length < 365 && r.f !== 1;

// The lowest year gain and year score that still make the top lists, from the
// repositories whose year is fully known. A repository whose year is not fully
// known could still reach a list if all its stars came in the unknown part:
// gain at most its stars, score at most stars / 500.
function yearBar(repos) {
  const g = [], sc = [];
  for (const r of Object.values(repos)) {
    if (yearShort(r)) continue;
    const { g: y } = windowGain(r, 365);
    g.push(y); sc.push(y / Math.max(r.s - y, 500));
  }
  const nth = (a) => (a.length >= TOP ? a.sort((x, y) => y - x)[TOP - 1] : 0);
  return { many: nth(g), fast: nth(sc) };
}
const yearCouldMatter = (stars, bar) => stars > bar.many || stars / 500 > bar.fast;

// stars: the stars shown for it (the gain never says more than those).
function windowGain(r, P, stars = r.s) {
  const n = Math.min(P, r.c.length);
  let g = 0;
  for (let i = r.c.length - n; i < r.c.length; i++) g += r.c[i];
  // A spread range cut by the start of the window holds a guessed part.
  const from = r.e - n + 1;
  const cut = (r.a || []).some(([a0, a1]) => a0 < from && from <= a1);
  const exact = (n === P || r.f === 1) && !cut;
  if (!exact && n > 0) g = Math.round(g * P / n);
  // A gain can never be more than all the stars the repository has now (the
  // day counts include stars that were later taken back).
  return { g: Math.max(0, Math.min(g, stars)), exact };
}

async function main() {
  const snap = await readGz(SNAPSHOT);
  const snapDay = dayOf(snap.date);
  const state = STATE_IN && existsSync(STATE_IN) ? await readGz(STATE_IN) : { v: 1, snapDate: null, repos: {} };
  const repos = state.repos;
  const countIn = Object.keys(repos).length;
  // Repositories whose star history cannot be read (deleted, blocked): tried
  // again after 7 days, and meanwhile not counted as "still waiting".
  state.gone ??= {};
  for (const [id, d] of Object.entries(state.gone)) if (snapDay - d >= 7) delete state.gone[id];
  const rows = new Map(snap.rows.map((r) => [String(r[0]), r]));
  let changed = false;

  // 1. Fold the snapshot in. A second snapshot of the same day (started by hand)
  //    is folded in too: what changed since the first one goes to the same last
  //    day, so the gains and the stars shown come from one snapshot. With the same
  //    snapshot as last time nothing differs and nothing is changed.
  {
    const again = state.snapDate === snap.date;
    const endDay = snapDay - 1;
    let applied = 0;
    for (const [id, r] of Object.entries(repos)) {
      const row = rows.get(id);
      if (!row) { r.m ??= snapDay; if (snapDay - r.m >= 7) delete repos[id]; continue; }
      delete r.m;
      const gap = endDay - r.e;
      const diff = row[2] - r.s;
      if (gap === 0 && again && diff) {
        if (r.c.length) r.c[r.c.length - 1] += diff; else r.c.push(diff);
        r.s = row[2]; applied++;
      }
      if (gap <= 0) continue;
      const each = Math.trunc(diff / gap); // a missed day spreads the change evenly
      for (let i = 0; i < gap; i++) r.c.push(i === gap - 1 ? diff - each * (gap - 1) : each);
      if (r.c.length > KEEP) r.c.splice(0, r.c.length - KEEP);
      if (gap > 1) (r.a ||= []).push([r.e + 1, endDay]);
      r.s = row[2]; r.e = endDay; applied++;
      // Ranges that left the kept days are forgotten.
      if (r.a) { r.a = r.a.filter(([, a1]) => a1 > endDay - r.c.length); if (!r.a.length) delete r.a; }
    }
    if (!again || applied) {
      console.log(`folded ${again ? 'another ' : ''}snapshot ${snap.date} into ${applied} repositories`);
      state.snapDate = snap.date;
      changed = true;
    }
  }

  // Stars that are in no day (see addLost). Once put right nothing is missing
  // any more, so this changes a repository only once.
  let found = 0;
  for (const r of Object.values(repos)) if (wholeLife(r) && addLost(r)) found++;
  if (found) { changed = true; console.log(`put the missing stars of the first day back for ${found} repositories`); }

  // 2a. Repositories whose year is not fully known but that could reach the year
  //     lists: read their older star days now, so none is left out unseen.
  //     (Earlier runs read only the newest 30 weeks for most repositories.)
  const bar = yearBar(repos);
  let extended = 0;
  for (const [id, r] of Object.entries(repos)) {
    if (outOfBudget) break;
    if (!yearShort(r) || r.y === snapDay || !yearCouldMatter(r.s, bar)) continue;
    let full;
    try { full = await backfill(id, r.s, r.e, true); } catch (e) { console.warn(`  year of ${id}: ${String(e.message).slice(0, 120)}`); r.y = snapDay; continue; }
    if (!full) break;
    r.y = snapDay; changed = true;
    if (full.gone) continue;
    // Keep the days already counted from snapshots; add only the older ones.
    const older = full.c.length - r.c.length;
    if (older > 0) { r.c = [...full.c.slice(0, older), ...r.c]; if (r.c.length > KEEP) r.c.splice(0, r.c.length - KEEP); }
    if (full.f) r.f = 1;
    extended++;
  }
  console.log(`year bar: gain ${bar.many}, score ${bar.fast.toFixed(1)}; read older days for ${extended} repositories`);

  // 2. Backfill what the state has not seen, newest repositories first.
  const waiting = (r) => !repos[String(r[0])] && !state.gone[String(r[0])];
  const queue = snap.rows.filter(waiting).sort((a, b) => b[8].localeCompare(a[8]));
  let filled = 0, failed = 0;
  const inRow = [];
  for (const row of queue) {
    if (outOfBudget) break;
    // One repository that keeps failing (an error, a network problem) is put
    // aside until tomorrow and the rest go on; five in a row means GitHub itself
    // is in trouble, so stop here and keep what was filled so far.
    let r;
    try { r = await backfill(row[0], row[2], snapDay - 1, yearCouldMatter(row[2], bar)); } catch (e) {
      console.warn(`  ${row[1]}: ${String(e.message).slice(0, 120)}; tried again tomorrow`);
      state.gone[String(row[0])] = snapDay - 6;
      failed++; changed = true;
      inRow.push(String(row[0]));
      if (inRow.length >= 5) {
        // Not these repositories but GitHub: they stay waiting, not put aside.
        for (const id of inRow) delete state.gone[id];
        failed -= inRow.length;
        console.warn('  5 repositories failed in a row: GitHub seems to be in trouble, stopping the backfill for now');
        break;
      }
      continue;
    }
    inRow.length = 0;
    if (!r) break;
    if (!r.gone) { repos[String(row[0])] = r; filled++; changed = true; }
    else { state.gone[String(row[0])] = snapDay; changed = true; }
    if (filled % 500 === 0 && filled) console.log(`  backfilled ${filled}/${queue.length} (${calls} calls)`);
  }
  const pending = snap.rows.filter(waiting).length;
  console.log(`backfilled ${filled}, failed ${failed}, pending ${pending}, ${calls} calls, ${((Date.now() - started) / 60000).toFixed(1)} min`);
  await mkdir(OUT_DIR, { recursive: true });
  // Another round or run only helps when this one got somewhere; otherwise the
  // regular schedule tries again (no run after run that changes nothing).
  await writeFile(join(OUT_DIR, "pending.txt"), String(filled > 0 ? pending : 0));

  // The app file is built again when it is missing, older than the snapshot
  // (an upload that failed last time), or made with other translations.
  const KO_IN = process.env.KO_IN || 'in/translations.json.gz';
  const CAT_IN = process.env.CAT_IN || 'in/categories.json.gz';
  const tk = createHash('sha1');
  for (const f of [KO_IN, CAT_IN]) tk.update(existsSync(f) ? await readFile(f) : Buffer.from('-'));
  const trKey = tk.digest('hex').slice(0, 16);
  let latest = null;
  try { if (LATEST_IN && existsSync(LATEST_IN)) latest = await readGz(LATEST_IN); } catch { latest = null; }
  let reason = changed ? 'stars' : '';
  if (!reason && LATEST_IN && (!latest || latest.date !== snap.date)) reason = 'stale';
  if (!reason && LATEST_IN && latest.tk !== trKey) reason = 'translations';
  // Health facts that could not be read today are tried again (3 times a day at most).
  if (!reason && Object.values(state.health || {}).some((h) => h.d === snapDay && needsCheck(h, snapDay))) reason = 'security';
  if (!reason) { console.log('nothing changed'); return; }
  if (reason !== 'stars') console.log(`rebuilding the app file (${{ stale: 'the published one is missing or older than the snapshot', translations: 'translations changed', security: 'reading security advisories again' }[reason]})`);
  await writeFile(join(OUT_DIR, 'rebuilt-for.txt'), reason);

  // 3. Star facts. GitHub no longer shows who starred, so we report observed facts
  //    only; the app shows them as one plain line, never as a verdict or a filter.
  //    Forks per 1,000 stars: typical ~100, under 10 is the bottom 1-2%.
  //    star_check = [level, forks per 1,000 stars, % of stars in the busiest 3 days,
  //                  other young low-fork repositories of the same owner,
  //                  outside issue/PR authors in 90 days (level >= 1 only; step 5)]
  //    level 0: nothing to say. 1: few forks. 2: few forks and (a 3-day burst or 3+
  //    such repositories under the owner), young repositories only (read-only
  //    mirrors of old organisations, e.g. symfony/*, also have few forks).
  const lowFork = (row) => row[3] * 1000 < 10 * row[2];
  const young = (row) => snapDay - dayOf(row[8]) <= 730;
  const ownerLow = {};
  for (const row of snap.rows) if (lowFork(row) && young(row)) { const o = row[1].split('/')[0]; ownerLow[o] = (ownerLow[o] || 0) + 1; }
  function starCheck(row, r) {
    const per1k = Math.round(row[3] * 1000 / Math.max(row[2], 1));
    let tot = 0, best = 0;
    if (r) {
      // Days with lost stars count as 0, so the share stays between 0 and 100.
      const c = r.c.map((n) => Math.max(0, n));
      for (const n of c) tot += n;
      for (let i = 0; i < c.length; i++) best = Math.max(best, c[i] + (c[i + 1] || 0) + (c[i + 2] || 0));
    }
    const burst = tot >= 500 ? Math.min(100, Math.round(100 * best / tot)) : 0;
    const siblings = young(row) && lowFork(row) ? (ownerLow[row[1].split('/')[0]] || 1) - 1 : 0;
    let level = 0;
    if (lowFork(row)) level = young(row) && (burst >= 80 || siblings >= 2) ? 2 : 1;
    return [level, per1k, burst, siblings];
  }

  // 4. Lists for the app.
  const scored = [];
  for (const row of snap.rows) {
    const r = repos[String(row[0])];
    if (!r) continue;
    const per = PERIODS.map((P) => {
      const { g, exact } = windowGain(r, P, row[2]);
      return { g, exact, score: g / Math.max(row[2] - g, 500) };
    });
    scored.push({ row, per, check: starCheck(row, r) });
  }
  const used = new Map();
  const idx = ({ row }) => { if (!used.has(row[0])) used.set(row[0], used.size); return used.get(row[0]); };
  const pick = (arr) => arr.slice(0, TOP).map(idx);
  const lists = {};
  PERIODS.forEach((P, i) => {
    const has = scored.filter((x) => x.per[i].g > 0);
    lists[P] = {
      many: pick([...has].sort((a, b) => b.per[i].g - a.per[i].g || b.row[2] - a.row[2])),
      fast: pick([...has].sort((a, b) => b.per[i].score - a.per[i].score || b.per[i].g - a.per[i].g))
    };
  });
  lists.all = pick([...scored].sort((a, b) => b.row[2] - a.row[2]));
  const byId = new Map(scored.map((x) => [x.row[0], x]));

  // 5. For listed repositories with few forks, count outside people (not owner,
  //    member, collaborator or earlier contributor; no bots) who opened an issue or
  //    pull request in the last 90 days. One GraphQL query per 10 repositories.
  const flagged = [...used.keys()].map((id) => byId.get(id)).filter((x) => x.check[0] >= 1);
  // Counted back from now, when GitHub is asked (the snapshot can be days old).
  const since = Date.now() - 90 * DAY;
  const OUTSIDE = new Set(['NONE', 'FIRST_TIMER', 'FIRST_TIME_CONTRIBUTOR']);
  const sub = 'first:100, orderBy:{field:CREATED_AT, direction:DESC}) { nodes { createdAt authorAssociation author { login } } }';
  for (let i = 0; i < flagged.length; i += 10) {
    const batch = flagged.slice(i, i + 10);
    const query = '{' + batch.map((x, k) => {
      const [o, n] = x.row[1].split('/');
      return `r${k}: repository(owner: ${JSON.stringify(o)}, name: ${JSON.stringify(n)}) { issues(${sub} pullRequests(${sub} }`;
    }).join(' ') + '}';
    try {
      const res = await fetch('https://api.github.com/graphql', {
        method: 'POST', body: JSON.stringify({ query }),
        headers: { Authorization: `Bearer ${TOKEN}`, 'User-Agent': 'trending-oss-data' }
      });
      const data = (await res.json()).data || {};
      batch.forEach((x, k) => {
        const r = data[`r${k}`];
        if (!r) return;
        const people = new Set();
        for (const n of [...r.issues.nodes, ...r.pullRequests.nodes]) {
          const login = n.author?.login;
          if (login && !login.endsWith('[bot]') && OUTSIDE.has(n.authorAssociation) && Date.parse(n.createdAt) >= since) people.add(login);
        }
        // Only the newest 100 of each were read: if all 100 are within the 90 days,
        // older ones may be missed, and the app says "of the latest 100".
        const cut = (nodes) => nodes.length >= 100 && Date.parse(nodes[nodes.length - 1].createdAt) >= since;
        x.check.push(people.size, cut(r.issues.nodes) || cut(r.pullRequests.nodes) ? 1 : 0);
      });
    } catch (e) { console.warn(`  outside-author count failed: ${e.message}`); }
  }
  console.log(`counted outside authors for ${flagged.filter((x) => x.check.length > 4).length}/${flagged.length} low-fork repositories`);

  // 6. Health facts for the app's three lights, once a day per listed repository
  //    (the app itself has no token, and unauthenticated calls are 60 an hour):
  //    commits on the default branch in 30 days, archived, latest release, and the
  //    repository's published security advisories (total, without a patched version).
  state.health ??= {};
  const listed = [...used.keys()];
  // (Also, at most 3 times, answers saved the old way.) Every failure below is
  // kept as one to try again; "at" is the day the check really ran, which is not
  // the snapshot's day when the snapshot is late.
  const stale = listed.filter((id) => needsCheck(state.health[id], snapDay));
  const today = Math.floor(Date.now() / DAY);
  // The 30 days end on the day of the check ("at", the day the app shows), not
  // on the snapshot's day: with a late snapshot that would count more days.
  const since30 = new Date(Date.now() - 30 * DAY).toISOString();
  const headers = { Authorization: `Bearer ${TOKEN}`, 'User-Agent': 'trending-oss-data', Accept: 'application/vnd.github+json' };
  for (let i = 0; i < stale.length; i += 20) {
    const batch = stale.slice(i, i + 20);
    const query = '{' + batch.map((id, k) => {
      const [o, n] = byId.get(id).row[1].split('/');
      return `r${k}: repository(owner: ${JSON.stringify(o)}, name: ${JSON.stringify(n)}) { isArchived latestRelease { tagName }
        defaultBranchRef { target { ... on Commit { history(since: ${JSON.stringify(since30)}) { totalCount } } } } }`;
    }).join(' ') + '}';
    let data = {};
    try {
      const res = await fetch('https://api.github.com/graphql', { method: 'POST', body: JSON.stringify({ query }), headers });
      data = (await res.json()).data || {};
    } catch (e) { console.warn(`  health query failed: ${e.message}`); }
    for (const [k, id] of batch.entries()) {
      const r = data[`r${k}`] || null;
      // Every page of advisories; then [all, without a fixed version, hitting the newest release, cut short].
      const got = r ? await readAdvisories(byId.get(id).row[1], headers) : null;
      state.health[id] = nextHealth(state.health[id], r, got, snapDay, today);
    }
  }
  for (const id of Object.keys(state.health)) if (snapDay - state.health[id].d > 30) delete state.health[id];
  console.log(`health facts: ${stale.length} refreshed, ${listed.length} listed`);
  const healthOf = (id) => {
    const h = state.health[id];
    // [commits in 30 days, archived, newest release, advisories, without a fix, day checked,
    //  advisories hitting the newest release (null = could not say for sure), day advisories
    //  were read, how complete (0 all, 1 too many to read, 2 a page failed part way),
    //  for a new release not read yet: [last release, its advisories, day read] or null]
    if (!h) return null;
    const at = h.at !== undefined ? h.at : h.d;
    const prev = !h.adv && h.prev ? [h.prev.tag, h.prev.n ?? null, h.prev.ad != null ? isoOf(h.prev.ad) : null] : null;
    return [h.c30, h.arch, h.tag, h.adv ? h.adv[0] : null, h.adv ? h.adv[1] : null, at != null ? isoOf(at) : null, h.adv ? h.adv[2] ?? null : null, h.ad != null ? isoOf(h.ad) : null, h.adv?.[3] || 0, prev];
  };
  // Korean descriptions, translated once each by translate.mjs (see there).
  const ko = existsSync(KO_IN) ? JSON.parse(gunzipSync(await readFile(KO_IN))) : {};
  const koOf = (row) => (ko[row[1]] && ko[row[1]].s === (row[4] || '') ? ko[row[1]].t || null : null);
  // Categories, also made by translate.mjs from what is on the lists.
  const cats = existsSync(CAT_IN) ? JSON.parse(gunzipSync(await readFile(CAT_IN))) : { labels: {}, groups: {} };
  const catOf = (row) => { const l = cats.labels[row[1]]; return l && l.s === (row[4] || '') && l.k ? (cats.groups[l.k] || '기타') : null; };
  const out = {
    date: snap.date,
    tk: trKey,
    asOf: isoOf(snapDay - 1),
    // done: repositories with a star history (on the lists); missing: ones whose
    // history could not be read (tried again later); the rest are still waiting.
    coverage: { done: snap.rows.filter((r) => repos[String(r[0])]).length, total: snap.rows.length, missing: snap.rows.filter((r) => !repos[String(r[0])] && state.gone[String(r[0])] !== undefined).length },
    periods: PERIODS,
    fields: ['full_name', 'stars', 'forks', 'description', 'language', 'license', 'pushed_at', 'created_at', 'archived', 'gains', 'exact', 'star_check', 'health', 'desc_ko', 'cat'],
    repos: [...used.keys()].map((id) => {
      const { row, per, check } = byId.get(id);
      return [row[1], row[2], row[3], row[4], row[5], row[6], row[7], row[8], row[9], per.map((p) => p.g), per.map((p) => (p.exact ? 1 : 0)), check, healthOf(id), koOf(row), catOf(row)];
    }),
    lists
  };
  // A history much smaller than the one read in means something went wrong
  // (a broken snapshot, a bad download): stop rather than replace months of days.
  const countOut = Object.keys(repos).length;
  if (countIn >= 1000 && countOut < countIn * 0.9) throw new Error(`history would shrink from ${countIn} to ${countOut} repositories; not writing it`);
  if (!out.repos.length) throw new Error('the app file would be empty; not writing it');
  await mkdir(OUT_DIR, { recursive: true });
  await writeFile(join(OUT_DIR, 'trending-latest.json.gz'), gzipSync(JSON.stringify(out)));
  await writeFile(join(OUT_DIR, 'history.json.gz'), gzipSync(JSON.stringify(state)));
  console.log(`wrote trending-latest.json.gz (${out.repos.length} repositories) and history.json.gz`);
}

main().catch((e) => { console.error(e); process.exit(1); });

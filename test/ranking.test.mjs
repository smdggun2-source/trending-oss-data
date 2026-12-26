// The rankings, from a fixed input: trending.mjs runs from start to end and its
// lists are compared with (1) an order worked out by hand and (2) for 120 made-up
// repositories, one worked out here in another way (a day -> stars map).
// Also: the 30-day and 90-day counts end on the day of the check, not on the
// day of a late snapshot.
import { writeFileSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
const HERE = dirname(fileURLToPath(import.meta.url));
const DAY = 86400000;
let bad = 0; const ok = (c, m, x = '') => { console.log((c ? 'PASS ' : 'FAIL ') + m + (c ? '' : '  ' + x)); if (!c) bad++; };
const iso = (d) => new Date(d * DAY).toISOString().slice(0, 10);
const snapDay = Math.floor(Date.now() / DAY) - 5;   // a snapshot 5 days late

// repos: { id: { name, before, now, forks, f, days: Map(day -> stars) } }; the last
// day (snapDay - 1) is not in the state: it comes from the snapshot (now - before).
// again: the state already holds this day (a second snapshot on the same day).
function run(name, repos, top, again = false) {
  const W = join(tmpdir(), 'toss-test', name); rmSync(W, { recursive: true, force: true }); mkdirSync(W, { recursive: true });
  const rows = [], state = { v: 1, snapDate: iso(again ? snapDay : snapDay - 1), repos: {} };
  for (const [id, r] of Object.entries(repos)) {
    rows.push([Number(id), r.name, r.now, r.forks, 'd', 'JS', 'MIT', iso(snapDay) + 'T00:00:00Z', '2018-01-01T00:00:00Z', 0]);
    const c = []; for (let d = r.first; d <= snapDay - (again ? 1 : 2); d++) c.push(r.days.get(d) || 0);
    state.repos[id] = { s: r.before, e: snapDay - (again ? 1 : 2), f: r.f, c };
  }
  writeFileSync(join(W, 'snap.json.gz'), gzipSync(JSON.stringify({ date: iso(snapDay), minStars: 500, fields: [], rows })));
  writeFileSync(join(W, 'state.json.gz'), gzipSync(JSON.stringify(state)));
  const p = spawnSync(process.execPath, ['--import', pathToFileURL(join(HERE, 'fake-github-rank.mjs')).href, join(HERE, '..', 'src', 'trending.mjs')], {
    cwd: W, encoding: 'utf8', timeout: 120000,
    env: { ...process.env, TOP: String(top), GITHUB_TOKEN: 'test', SNAPSHOT: 'snap.json.gz', STATE_IN: 'state.json.gz', OUT_DIR: 'out', KO_IN: 'none', CAT_IN: 'none', LATEST_IN: again ? 'none' : '' }
  });
  if (p.status !== 0) { ok(false, `${name}: trending.mjs ran`, p.stdout + p.stderr); process.exit(1); }
  const out = JSON.parse(gunzipSync(readFileSync(join(W, 'out/trending-latest.json.gz'))));
  const at = (k) => out.fields.indexOf(k);
  const names = (list) => list.map((i) => out.repos[i][at('full_name')]);
  return { log: p.stdout, names: (P, sort) => names(P === 'all' ? out.lists.all : out.lists[P][sort]),
    get: (n, k) => out.repos.find((r) => r[at('full_name')] === n)?.[at(k)] };
}

// (1) By hand. Day numbers are "days before the snapshot"; day 1 comes from the snapshot.
const at = (o) => new Map(Object.entries(o).map(([d, n]) => [snapDay - d, n]));
const whole = (name, before, now, days) => ({ name, before, now, forks: 500, f: 0, first: snapDay - 370, days: at(days) });
const hand = {
  1: whole('h/big', 50000, 50100, { 10: 300, 60: 600, 300: 9000 }),     // 30: 400, 90: 1000, 365: 10000
  2: whole('h/new', 1400, 1500, { 30: 900, 31: 50 }),                   // 30: 1000 (day 30 counts, 31 not), 90 and 365: 1050
  3: whole('h/edge', 3000, 3000, { 90: 1200, 91: 700, 365: 80, 366: 5000 }), // 30: 0, 90: 1200, 365: 1980 (366 does not count)
  4: whole('h/loss', 2050, 2000, { 5: 450 })                            // 50 stars lost on the last day: 400 everywhere
};
const h = run('ranking-hand', hand, 10);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const is = (m, got, want) => ok(same(got, want), m, `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
is('gains of h/big', h.get('h/big', 'gains'), [400, 1000, 10000]);
is('gains of h/new: the 30th day back counts, the 31st does not', h.get('h/new', 'gains'), [1000, 1050, 1050]);
is('gains of h/edge: the same for 90 and 365 days', h.get('h/edge', 'gains'), [0, 1200, 1980]);
is('gains of h/loss: lost stars are taken off', h.get('h/loss', 'gains'), [400, 400, 400]);
is('30 days, most stars: equal gains -> more stars first; no gain -> not listed', h.names(30, 'many'), ['h/new', 'h/big', 'h/loss']);
is('90 days, most stars', h.names(90, 'many'), ['h/edge', 'h/new', 'h/big', 'h/loss']);
is('a year, most stars', h.names(365, 'many'), ['h/big', 'h/edge', 'h/new', 'h/loss']);
// new 1000/500, loss 400/1600, big 400/49700
is('30 days, fastest: gain against the stars before (at least 500)', h.names(30, 'fast'), ['h/new', 'h/loss', 'h/big']);
// new 1050/500 (450 before, counted as 500), edge 1980/1020, loss 400/1600 = 0.25, big 10000/40100 = 0.249
is('a year, fastest', h.names(365, 'fast'), ['h/new', 'h/edge', 'h/loss', 'h/big']);
is('all: by stars', h.names('all'), ['h/big', 'h/edge', 'h/loss', 'h/new']);

// (2) 120 made-up repositories (always the same ones), some with a short history.
let seed = 7; const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
const many = {};
for (let id = 1; id <= 120; id++) {
  const kind = id % 4;                         // 0: only 60 days known, 1: 60 days old, others: whole year
  const first = snapDay - (kind < 2 ? 60 : 370);
  const days = new Map(); let sum = 0;
  const pace = Math.ceil(rnd() ** 3 * 200);
  for (let d = first; d <= snapDay - 2; d++) { const n = Math.floor((rnd() * 1.1 - 0.1) * pace); days.set(d, n); sum += n; }
  const last = Math.floor(rnd() * pace * 2), had = 500 + Math.floor(rnd() ** 4 * 60000);
  // Known since it was made: its stars are the ones of its days, nothing before.
  const before = Math.max(0, sum) + (kind === 1 ? 0 : had);
  many[id] = { name: `m/${id}`, before, now: before + last, forks: 500, f: kind === 1 ? 1 : 0, first, days };
}
const g = run('ranking-many', many, 40);
const want = Object.values(many).map((r) => {
  const all = new Map(r.days).set(snapDay - 1, r.now - r.before);
  const gain = (P) => {
    let sum = 0, known = 0;
    for (const [d, n] of all) if (d >= snapDay - P && d < snapDay) { sum += n; known++; }
    const guess = known < P && !r.f;           // unknown days: the known pace goes on
    return { g: Math.max(0, Math.min(r.now, guess ? Math.round(sum * P / known) : sum)), exact: guess ? 0 : 1 };
  };
  return { ...r, 30: gain(30), 90: gain(90), 365: gain(365) };
});
let wrong = 0;
for (const r of want) {
  const got = g.get(r.name, 'gains'); if (!got) continue;
  if (!same(got, [r[30].g, r[90].g, r[365].g]) || !same(g.get(r.name, 'exact'), [r[30].exact, r[90].exact, r[365].exact])) wrong++;
}
ok(wrong === 0, 'made-up: every gain and "약" mark the same', `${wrong} differ`);
const speed = (r, P) => r[P].g / Math.max(r.now - r[P].g, 500);
for (const P of [30, 90, 365]) {
  const has = want.filter((r) => r[P].g > 0);
  is(`made-up: ${P} days, most stars`, g.names(P, 'many'), [...has].sort((a, b) => b[P].g - a[P].g || b.now - a.now).slice(0, 40).map((r) => r.name));
  is(`made-up: ${P} days, fastest`, g.names(P, 'fast'), [...has].sort((a, b) => speed(b, P) - speed(a, P) || b[P].g - a[P].g).slice(0, 40).map((r) => r.name));
}
is('made-up: all', g.names('all'), [...want].sort((a, b) => b.now - a.now).slice(0, 40).map((r) => r.name));

// (3) A late snapshot: the counts go back from the day of the check.
const from = Date.parse((/SINCE30 (\S+)/.exec(h.log) || [])[1]);
ok(Math.abs(Date.now() - 30 * DAY - from) < 10 * 60000, 'commits: 30 days back from the check, not from a snapshot 5 days late', new Date(from || 0).toISOString());
const low = run('ranking-late', { 1: { ...hand[1], forks: 10 } }, 10);
is('outside people: 90 days back from the check (88 days ago counts, 92 does not)', low.get('h/big', 'star_check')?.[4], 1);
// (4) Two snapshots on one day: the first (before) is in the state, the second (now)
// is shown. A repository younger than a month: all its stars are gains.
const twice = run('ranking-twice', { 1: { name: 't/young', before: 1000, now: 1020, forks: 500, f: 1, first: snapDay - 10, days: at({ 9: 700, 1: 350 }) } }, 10, true);
is('two snapshots on one day: the gain goes up to the stars shown', [twice.get('t/young', 'stars'), twice.get('t/young', 'gains')], [1020, [1020, 1020, 1020]]);
// An older one: what changed since the first snapshot is in the gain, and only once.
const old2 = { 1: { name: 't/old', before: 9000, now: 9040, forks: 500, f: 0, first: snapDay - 370, days: at({ 5: 100, 1: 60 }) } };
const second = run('ranking-second', old2, 10, true);
is('second snapshot of a day: its new stars are in every gain', second.get('t/old', 'gains'), [200, 200, 200]);
const st = JSON.parse(gunzipSync(readFileSync(join(tmpdir(), 'toss-test/ranking-second/out/history.json.gz')))).repos[1];
is('kept with the stars of the second one, on the same last day', [st.s, st.e, st.c.at(-1), st.c.length], [9040, snapDay - 1, 100, 370]);
const third = run('ranking-third', { 1: { ...old2[1], before: 9040, days: at({ 5: 100, 1: 100 }) } }, 10, true);
is('the same snapshot read again: nothing is added twice', [third.get('t/old', 'gains'), /folded/.test(third.log)], [[200, 200, 200], false]);
console.log(bad ? `${bad} FAILED` : 'all passed');
process.exit(bad ? 1 : 0);

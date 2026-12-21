// trending.mjs from start to end against a fake GitHub (test/fake-github.mjs):
//  - 11: a repository that got its stars ~250 days ago, nothing since, is read
//        back far enough and reaches the year list;
//  - 23: a gain whose window starts inside a spread (missed-day) range shows 약.
import { writeFileSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
const HERE = dirname(fileURLToPath(import.meta.url));
const W = join(tmpdir(), 'toss-test', 'trending-year'); rmSync(W, { recursive: true, force: true }); mkdirSync(W, { recursive: true });
let bad = 0; const ok = (c, m, x = '') => { console.log((c ? 'PASS ' : 'FAIL ') + m + (c ? '' : '  ' + x)); if (!c) bad++; };

const DAY = 86400000; const date = '2026-12-20'; const snapDay = Math.floor(Date.parse(date) / DAY);
const iso = (d) => new Date(d * DAY).toISOString().slice(0, 10);
const e = snapDay - 4; // the last 3 days were missed
const full = (total) => { const c = Array(370).fill(0); c[269] = total; return c; };
const short = () => Array(210).fill(0);
const row = (id, name, stars) => [id, name, stars, 50, 'd', 'JS', 'MIT', '2026-12-01T00:00:00Z', '2018-01-01T00:00:00Z', 0];
writeFileSync(join(W, 'snap.json.gz'), gzipSync(JSON.stringify({ date, minStars: 500, fields: [], rows: [row(1, 'o/a', 1530), row(2, 'o/b', 930), row(3, 'o/c', 5030), row(4, 'o/d', 630), row(5, 'o/e', 730)] })));
writeFileSync(join(W, 'state.json.gz'), gzipSync(JSON.stringify({ v: 1, snapDate: iso(snapDay - 3), repos: {
  1: { s: 1500, e, f: 0, c: full(1000) },
  2: { s: 900, e, f: 0, c: full(800) },
  3: { s: 5000, e, f: 0, c: short() },          // year not known; 4000 stars ~250 days ago (fake GitHub)
  4: { s: 600, e, f: 0, c: short() },           // year not known, but too small to reach a list
  5: { s: 700, e, f: 0, c: full(10), a: [[snapDay - 32, snapDay - 29]] } // spread range cut by the 30-day window
} })));
const r = spawnSync(process.execPath, ['--import', pathToFileURL(join(HERE, 'fake-github.mjs')).href, join(HERE, '..', 'src', 'trending.mjs')], {
  cwd: W, encoding: 'utf8', timeout: 120000,
  env: { ...process.env, END_DAY: String(snapDay - 1), TOP: '2', GITHUB_TOKEN: 'test', SNAPSHOT: 'snap.json.gz', STATE_IN: 'state.json.gz', OUT_DIR: 'out', KO_IN: 'none', CAT_IN: 'none', LATEST_IN: '' }
});
ok(r.status === 0, 'trending.mjs ran', r.stdout + r.stderr);
const calls = JSON.parse((/CALLS (.*)/.exec(r.stdout) || [, '{}'])[1]);
const rd = (p) => JSON.parse(gunzipSync(readFileSync(join(W, p))));
const L = rd('out/trending-latest.json.gz'), H = rd('out/history.json.gz');
const f = L.fields, at = (k) => f.indexOf(k);
const by = Object.fromEntries(L.repos.map((a, i) => [a[at('full_name')], { i, a }]));
ok(by['o/c'] && L.lists['365'].many[0] === by['o/c'].i, '11: o/c is first in the year list', JSON.stringify(L.lists['365']));
ok(by['o/c'] && by['o/c'].a[at('gains')][2] === 4030 && by['o/c'].a[at('exact')][2] === 1, '11: its year gain is read, not guessed', JSON.stringify(by['o/c']?.a.slice(9, 11)));
ok(H.repos[3].c.length >= 365, '11: older days kept in the state', H.repos[3].c.length);
ok(!calls['4'] && H.repos[4].c.length === 213, '11: o/d (could not reach a list) was not read again', JSON.stringify(calls));
ok(by['o/e'] && by['o/e'].a[at('exact')].join() === '0,1,1', '23: window cutting a spread range -> 약', JSON.stringify(by['o/e']?.a[at('exact')]));
ok(by['o/a'] && by['o/a'].a[at('exact')].join() === '1,1,1', '23: a spread range inside every window stays exact');
ok(JSON.stringify(H.repos[1].a) === JSON.stringify([[snapDay - 3, snapDay - 1]]), '23: the spread days are remembered', JSON.stringify(H.repos[1].a));
process.exit(bad ? 1 : 0);

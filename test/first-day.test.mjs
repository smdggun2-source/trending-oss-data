// A new project on the day it first reaches 500 stars: the snapshot is taken some
// hours into the day, and the stars of those hours must be in the gains.
import { writeFileSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
const HERE = dirname(fileURLToPath(import.meta.url)), DAY = 86400000;
let bad = 0; const ok = (c, m, x = '') => { console.log((c ? 'PASS ' : 'FAIL ') + m + (c ? '' : '  ' + JSON.stringify(x))); if (!c) bad++; };
const today = Math.floor(Date.now() / DAY), iso = (d) => new Date(d * DAY).toISOString().slice(0, 10);
// rows: [id, name, stars]; repos: the state before; history: { id: { more: older pages exist, days: { daysAgo: stars } } }
function run(name, rows, repos, history, { snapDay = today, stateDay = today - 1 } = {}) {
  const W = join(tmpdir(), 'toss-test', 'first-' + name); rmSync(W, { recursive: true, force: true }); mkdirSync(W, { recursive: true });
  const gz = (f, x) => writeFileSync(join(W, f), gzipSync(JSON.stringify(x)));
  gz('snap.json.gz', { date: iso(snapDay), minStars: 500, rows: rows.map(([id, n, s]) => [id, n, s, 500, 'd', 'JS', 'MIT', iso(snapDay) + 'T00:00:00Z', iso(snapDay - 3) + 'T00:00:00Z', 0]) });
  gz('state.json.gz', { v: 1, snapDate: iso(stateDay), repos });
  writeFileSync(join(W, 'history.json'), JSON.stringify(history));
  const p = spawnSync(process.execPath, ['--import', pathToFileURL(join(HERE, 'fake-github-first.mjs')).href, join(HERE, '..', 'src', 'trending.mjs')], { cwd: W, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, GITHUB_TOKEN: 'test', SNAPSHOT: 'snap.json.gz', STATE_IN: 'state.json.gz', OUT_DIR: 'out', KO_IN: 'none', CAT_IN: 'none', LATEST_IN: 'none' } });
  if (p.status !== 0) { ok(false, name + ' ran', p.stdout + p.stderr); process.exit(1); }
  const out = JSON.parse(gunzipSync(readFileSync(join(W, 'out/trending-latest.json.gz')))), i = out.fields.indexOf('gains');
  return { log: p.stdout, gains: Object.fromEntries(out.repos.map((r) => [r[0], r[i]])), repos: JSON.parse(gunzipSync(readFileSync(join(W, 'out/history.json.gz')))).repos };
}
// Made 2 days ago: 100 yesterday, 4,900 today until the snapshot.
let r = run('new', [[1, 'n/fast', 5000]], {}, { 1: { days: { 1: 100, 0: 4950 } } });
ok(r.gains['n/fast'].join() === '5000,5000,5000', 'a new project: all its stars are gains, also those of its first day', r.gains);
ok(r.repos[1].c.at(-1) === 5000, 'they are on the last counted day', r.repos[1].c.slice(-3));
const next = run('next', [[1, 'n/fast', 5600]], r.repos, {}, { snapDay: today + 1, stateDay: today });
ok(next.gains['n/fast'][0] === 5600, 'the next day adds only what is new', next.gains);
// Older, not read back to its creation: the day's own count until now.
r = run('older', [[2, 'n/old', 9000]], {}, { 2: { more: true, days: { 40: 50, 5: 300, 0: 700 } } });
ok(r.gains['n/old'][0] === 1000, 'an older project: today\'s stars until now are added', r.gains);
r = run('late', [[2, 'n/old', 9000]], {}, { 2: { more: true, days: { 40: 50, 5: 300, 1: 700, 0: 800 } } }, { snapDay: today - 1, stateDay: today - 2 });
ok(r.gains['n/old'][0] === 300, 'read a day later: that day is left to the next snapshot, not counted twice', r.gains);
// One counted before this was put right: 13 days known, 4,000 of its first day missing.
const c = [100, 450, ...Array(11).fill(200)], st = { 3: { s: 6750, e: today - 2, f: 1, c } };
r = run('repair', [[3, 'n/kept', 6950]], st, {});
ok(r.gains['n/kept'][0] === 6950 && /missing stars of the first day back for 1/.test(r.log), 'stars missing from before are put back', [r.gains, r.log]);
ok(r.repos[3].c.reduce((a, b) => a + b, 0) === 6950, 'and the days add up to the stars', r.repos[3].c);
const again = run('repair2', [[3, 'n/kept', 6950]], r.repos, {}, { stateDay: today });
ok(!/missing stars/.test(again.log) && again.gains['n/kept'][0] === 6950, 'only once', again.log);
r = run('part', [[4, 'n/part', 9200]], { 4: { s: 9000, e: today - 2, f: 0, c: [10, 20] } }, {});
ok(!/missing stars/.test(r.log), 'a project whose start is not known is left as it is', r.log);
console.log(bad ? `${bad} FAILED` : 'all passed'); process.exit(bad ? 1 : 0);

// snapshot.mjs from start to end against a fake GitHub search: nobody is left
// out, waits are the ones GitHub asks for, and a snapshot with missing pages is
// never written.
import { writeFileSync, readFileSync, rmSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
const HERE = dirname(fileURLToPath(import.meta.url));
let bad = 0; const ok = (c, m, x = '') => { console.log((c ? 'PASS ' : 'FAIL ') + m + (c ? '' : '  ' + JSON.stringify(x))); if (!c) bad++; };
function run(kase, prevRows) {
  const W = join(tmpdir(), 'toss-test', 'snapshot-' + kase + (prevRows || '')); rmSync(W, { recursive: true, force: true }); mkdirSync(W, { recursive: true });
  if (prevRows) writeFileSync(join(W, 'prev.json.gz'), gzipSync(JSON.stringify({ date: '2026-01-01', minStars: 500, rows: Array(prevRows).fill([1]) })));
  const env = { ...process.env, FAKE_CASE: kase, GITHUB_TOKEN: 'test', MIN_STARS: '500', OUT_DIR: 'out', PREV_SNAPSHOT: 'prev.json.gz' }; delete env.SNAPSHOT_TEST;
  const p = spawnSync(process.execPath, ['--import', pathToFileURL(join(HERE, 'fake-search.mjs')).href, join(HERE, '..', 'src', 'snapshot.mjs')], { cwd: W, encoding: 'utf8', timeout: 60000, env });
  const f = existsSync(join(W, 'out')) ? readdirSync(join(W, 'out')) : [];
  return { code: p.status, err: p.stderr, log: JSON.parse(readFileSync(join(W, 'log.json'), 'utf8')), files: f, data: f[0] ? JSON.parse(gunzipSync(readFileSync(join(W, 'out', f[0])))) : null };
}
let r = run('ok');
ok(r.code === 0 && r.files.length === 1 && r.files[0] === `snapshot-${r.data?.date}.json.gz`, 'writes one file named after the day', [r.code, r.files, r.err.slice(0, 300)]);
const ids = r.data.rows.map((x) => x[0]);
ok(ids.length === 4000 && new Set(ids).size === 4000, 'every repository, each one once', ids.length);
ok(r.data.rows.filter((x) => x[2] === 500).length === 1700, '1,700 with the same stars (more than a search returns): all there, by year made');
ok(r.data.rows.every((x, i) => !i || r.data.rows[i - 1][2] >= x[2]), 'most stars first');
ok(r.log.over === 0, 'never asks past the 1,000th result', r.log.over);
const seven = r.data.rows.find((x) => x[0] === 7), eight = r.data.rows.find((x) => x[0] === 8);
ok(JSON.stringify(seven) === JSON.stringify([7, 'o/7', 500, 3, '', '', 'MIT', '2026-01-01T00:00:00Z', '2021-06-01T00:00:00Z', 1]) && eight[6] === '' && eight[9] === 0, 'values in the order of the field names; none is an empty text', [seven, eight]);
const gaps = r.log.waits.filter((w) => w > 1500 && w <= 2100).length;
ok(gaps >= r.log.calls - 5, 'about 2 seconds between searches (30 a minute)', [gaps, r.log.calls]);
r = run('limits');
ok(r.code === 0 && r.data.rows.length === 4000, 'told to slow down and a server error on the way: still all of them', [r.code, r.err.slice(0, 200)]);
ok(r.log.waits.includes(7000), 'waits as long as GitHub says');
r = run('incomplete');
ok(r.code === 0 && r.data.rows.length === 4000, 'pages cut short are asked again', [r.code, r.data?.rows.length]);
r = run('missing');
ok(r.code === 1 && !r.files.length && /not publishing/.test(r.err), 'pages missing: writes nothing and fails', [r.code, r.files, r.err.slice(0, 200)]);
r = run('down');
ok(r.code === 1 && !r.files.length && r.log.calls === 6, 'GitHub is down: stops after 6 tries, writes nothing', [r.code, r.log.calls]);
r = run('dropped');
ok(r.code === 0 && r.data.rows.length === 4000 && r.log.waits.includes(4000) && r.log.waits.includes(8000), 'the connection drops on the way: asked again after a wait, still all of them', [r.code, r.err.slice(0, 300)]);
r = run('gone');
ok(r.code === 1 && !r.files.length && r.log.calls === 6 && /UND_ERR_SOCKET/.test(r.err), 'no connection at all: stops after 6 tries, says why', [r.code, r.log.calls, r.err.slice(0, 300)]);
r = run('ok', 5000);
ok(r.code === 1 && !r.files.length && /yesterday 5000/.test(r.err), 'far fewer than yesterday: writes nothing', [r.code, r.err.slice(0, 200)]);
r = run('ok', 4100);
ok(r.code === 0 && r.files.length === 1, 'a little fewer than yesterday: fine', r.code);
console.log(bad ? `${bad} FAILED` : 'all passed'); process.exit(bad ? 1 : 0);

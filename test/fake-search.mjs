// Fake GitHub search for snapshot.test.mjs. FAKE_CASE picks what goes wrong.
// Waiting takes no time: the asked waits are only noted.
import { writeFileSync } from 'node:fs';
const CASE = process.env.FAKE_CASE || 'ok';
const real = globalThis.setTimeout;
const log = { waits: [], calls: 0, over: 0 };
globalThis.setTimeout = (fn, ms, ...a) => { log.waits.push(Math.round(ms)); return real(fn, 0, ...a); };
process.on('exit', () => writeFileSync('log.json', JSON.stringify(log)));

// 4,000 repositories: 1,700 with exactly 500 stars (more than one search can
// return, made in 2015-2024), the rest spread up to 400,000 stars.
const repos = [];
for (let i = 0; i < 1700; i++) repos.push({ id: i + 1, stars: 500, year: 2015 + (i % 10) });
for (let i = 0; i < 2300; i++) repos.push({ id: 5000 + i, stars: 501 + Math.floor((i / 2300) ** 6 * 399499), year: 2020 });
const row = (r) => ({ id: r.id, full_name: `o/${r.id}`, stargazers_count: r.stars, forks_count: 3, description: null, language: null,
  license: r.id % 2 ? { spdx_id: 'MIT' } : null, pushed_at: '2026-01-01T00:00:00Z', created_at: `${r.year}-06-01T00:00:00Z`, archived: r.id === 7 });
let n = 0;
globalThis.fetch = async (url) => {
  log.calls++; n++;
  const u = new URL(url), q = u.searchParams.get('q'), page = +u.searchParams.get('page');
  if (CASE === 'limits' && n === 3) return new Response('slow down', { status: 403, headers: { 'retry-after': '7' } });
  if (CASE === 'limits' && n === 6) return new Response('oops', { status: 502 });
  // The connection drops: once on a first page, twice in a row, and an answer cut off half way.
  if (CASE === 'dropped' && [2, 9, 10].includes(n)) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_SOCKET' } });
  if (CASE === 'dropped' && n === 20) return new Response('{"total_count": 12, "ite');
  if (CASE === 'gone') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_SOCKET' } });
  if (CASE === 'down') return new Response('oops', { status: 502 });
  const s = /stars:(>=)?(\d+)(?:\.\.(\d+))?/.exec(q), y = /created:(\d{4})/.exec(q);
  const lo = +s[2], hi = s[1] ? Infinity : +(s[3] || s[2]);
  let hit = repos.filter((r) => r.stars >= lo && r.stars <= hi && (!y || r.year === +y[1])).sort((a, b) => b.stars - a.stars || a.id - b.id);
  const total = hit.length;
  // As GitHub does: nothing past the 1,000th result.
  if (page > 10) { log.over++; return new Response('Only the first 1000 search results are available', { status: 422 }); }
  let items = hit.slice((page - 1) * 100, page * 100);
  if (CASE === 'missing' && page > 1) items = [];                      // pages come back empty
  const part = CASE === 'incomplete' && n % 5 === 0;                   // now and then a page is cut short; asked again it is whole
  if (part) items = items.slice(0, 10);
  return new Response(JSON.stringify({ total_count: total, incomplete_results: part, items: items.map(row) }));
};

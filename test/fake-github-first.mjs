// Fake GitHub for first-day.test.mjs: star history from history.json. The first
// answer to every address is a dropped connection.
import { readFileSync } from 'node:fs';
const H = JSON.parse(readFileSync('history.json', 'utf8')), today = Math.floor(Date.now() / 86400000), seen = new Set();
const real = globalThis.setTimeout; globalThis.setTimeout = (fn, ms, ...a) => real(fn, 0, ...a);
globalThis.fetch = async (url) => {
  const u = String(url), m = /repositories\/(\d+)\/stargazers\/history/.exec(u), headers = { 'x-ratelimit-remaining': '4000' };
  if (!m) return new Response(u.endsWith('/graphql') ? '{"data":{}}' : '[]', { headers });
  if (!seen.has(u)) { seen.add(u); throw new TypeError('fetch failed'); }
  const h = H[m[1]]; if (!h) return new Response('null', { status: 404, headers });
  const first = h.more ? today - 200 : today - 1, weeks = [];
  for (let w = first; w <= today; w += 7) weeks.push({ week: w * 86400, days: Array.from({ length: 7 }, (_, i) => h.days[today - w - i] || 0) });
  if (h.more) headers.link = `<${u}?page=2>; rel="next"`;
  return new Response(JSON.stringify(weeks), { headers });
};

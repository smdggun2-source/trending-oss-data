// Fake GitHub: star history for id 3 has 4000 stars ~250 days ago, nothing recently.
globalThis.__calls = {};
const DAY = 86400;
globalThis.fetch = async (url, opt) => {
  const u = String(url);
  const m = /repositories\/(\d+)\/stargazers\/history(?:\?page=(\d))?/.exec(u);
  if (m) {
    const id = m[1], page = Number(m[2] || 1);
    globalThis.__calls[id] = (globalThis.__calls[id] || 0) + 1;
    const end = Number(process.env.END_DAY); // last day wanted
    // 30 weeks per page, newest first; weeks start on day multiples of 7.
    const lastWeek = end - (end % 7);
    const weeks = [];
    for (let k = 0; k < 30; k++) {
      const w0 = lastWeek - 7 * (k + 30 * (page - 1));
      const days = Array.from({ length: 7 }, (_, i) => (id === '3' && w0 + i === end - 250 ? 4000 : 0));
      weeks.push({ week: w0 * DAY, days });
    }
    const headers = { 'x-ratelimit-remaining': '4000' };
    if (page < 2) headers.link = `<https://api.github.com/repositories/${id}/stargazers/history?page=2>; rel="next"`;
    return new Response(JSON.stringify(weeks.reverse()), { headers });
  }
  return new Response(JSON.stringify({ data: {} }), { headers: { 'x-ratelimit-remaining': '4000' } });
};
process.on('exit', () => console.log('CALLS', JSON.stringify(globalThis.__calls)));

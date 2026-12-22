// Fake GitHub for ranking.test.mjs: no star history to read (404), and for
// GraphQL it notes from which day commits are counted and answers one issue by an
// outsider 88 days ago and one 92 days ago (seen from now).
const ago = (d) => new Date(Date.now() - d * 86400000).toISOString();
globalThis.fetch = async (url, opt) => {
  const headers = { 'x-ratelimit-remaining': '4000' };
  if (!String(url).endsWith('/graphql')) return new Response('null', { status: 404, headers });
  const { query } = JSON.parse(opt.body);
  const since = /history\(since: "([^"]+)"\)/.exec(query);
  if (since) console.log('SINCE30', since[1]);
  const data = {};
  if (query.includes('issues(')) {
    const node = (login, d) => ({ createdAt: ago(d), authorAssociation: 'NONE', author: { login } });
    for (const [, k] of query.matchAll(/(r\d+): repository/g)) data[k] = { issues: { nodes: [node('new', 88), node('old', 92)] }, pullRequests: { nodes: [] } };
  }
  return new Response(JSON.stringify({ data }), { headers });
};

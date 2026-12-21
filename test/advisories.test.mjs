// No internet in tests: every answer comes from the test itself.
globalThis.fetch = async (u) => { throw new Error(`internet blocked in tests: ${u}`); };
const A = await import('../src/advisories.mjs');
let bad = 0; const ok = (c, m, x = '') => { console.log((c ? 'PASS ' : 'FAIL ') + m + (c ? '' : '  ' + x)); if (!c) bad++; };
// ranges
ok(A.inRange('1.4.3', '< 1.2.3') === false, '1.4.3 not in "< 1.2.3"');
ok(A.inRange('1.1.0', '>= 1.0.0, < 1.2.3') === true, '1.1.0 in ">= 1.0.0, < 1.2.3"');
ok(A.inRange('2.0.0', '<= 2.0') === true, '2.0.0 in "<= 2.0"');
ok(A.inRange('1.0.0-beta', '< 1.0.0') === true, 'test release 1.0.0-beta is below 1.0.0');
ok(A.inRange('1.0.0', '= 1.0.0') === true && A.inRange('1.0.1', '1.0.0') === false, 'exact version ranges');
ok(A.inRange('1.0.0', '< 1.2.3 || >= 2.0') === null, 'unreadable range -> cannot compare');
// tags
ok(A.versionOfTag('v1.4.3') === '1.4.3' && A.versionOfTag('release-2.0') === '2.0' && A.versionOfTag('@scope/pkg@3.1.0') === '3.1.0', 'tags v1.4.3, release-2.0, pkg@3.1.0');
ok(A.versionOfTag('nightly') === null && A.versionOfTag('') === null, 'tags without a version -> null');
// advise
const adv = (r, patched = '1.2.3') => ({ vulnerabilities: [{ vulnerable_version_range: r, patched_versions: patched }] });
ok(JSON.stringify(A.adviseOf([adv('< 1.2.3'), adv('< 1.4.0')], 'v1.4.3')) === "[2,0,0,0]", 'all fixed before newest -> [2,0,0]');
ok(JSON.stringify(A.adviseOf([adv('< 1.2.3'), adv('< 1.5.0', '1.5.0')], 'v1.4.3')) === "[2,0,1,0]", 'one still hits newest -> [2,0,1]');
ok(JSON.stringify(A.adviseOf([adv('< 1.2.3')], '')) === "[1,null,null,0]", 'no release -> cannot compare (nor say "not fixed")');
ok(JSON.stringify(A.adviseOf([adv('< 1.2.3', null)], 'v1.4.3')) === "[1,0,0,0]", 'H09: no fixed version, but only old versions hit -> not "그대로"');
ok(JSON.stringify(A.adviseOf([adv('< 2.0.0', null)], 'v1.4.3')) === "[1,1,1,0]", 'H09: no fixed version and the newest is hit -> "그대로"');
// paging, retry
const page = (n, next) => new Response(JSON.stringify(Array.from({ length: n }, (_, i) => adv('< 1.0.0'))), { headers: next ? { link: `<${next}>; rel="next"` } : {} });
let calls = 0;
let r = await A.readAdvisories('o/r', {}, async (u) => { calls++; return u.includes('page=2') ? page(30) : page(100, 'https://api.github.com/x?page=2'); });
ok(r.list.length === 130 && calls === 2, 'reads the second page too (130 advisories)', JSON.stringify({ n: r.list?.length, calls }));
r = await A.readAdvisories('o/r', {}, async () => new Response('busy', { status: 503 }));
ok(r.retry === true, 'server busy -> try again later');
r = await A.readAdvisories('o/r', {}, async () => new Response('nf', { status: 404 }));
ok(r.list === null && !r.retry, 'not found -> unknown (not "no problems")');
console.log(bad ? `${bad} FAILED` : 'all passed');

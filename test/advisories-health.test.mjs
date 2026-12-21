// No internet in tests: every answer comes from the test itself.
globalThis.fetch = async (u) => { throw new Error(`internet blocked in tests: ${u}`); };
const A = await import('../src/advisories.mjs');
let bad = 0; const ok = (c, m, x = '') => { console.log((c ? 'PASS ' : 'FAIL ') + m + (c ? '' : '  ' + x)); if (!c) bad++; };
const J = JSON.stringify;
const adv = (r, name, patched = '9.9.9') => ({ vulnerabilities: [{ package: name ? { ecosystem: 'npm', name } : undefined, vulnerable_version_range: r, patched_versions: patched }] });
// B05
ok(J(A.adviseOf([adv('< 2.0.0'), adv('< 1.2 || >= 3')], 'v1.5.0')) === '[2,0,1,0]', 'B05: one sure hit stays red even if another range cannot be read');
ok(J(A.adviseOf([adv('< 1.0.0'), adv('< 1.2 || >= 3')], 'v1.5.0')) === '[2,0,null,0]', 'B05: no hit + one unreadable -> cannot say (not "fine")');
ok(J(A.adviseOf([adv('< 1.0.0'), adv('< 1.2.0')], 'v1.5.0')) === '[2,0,0,0]', 'B05: all read and none hit -> fine');
// B06
ok(J(A.adviseOf([adv('< 2.0.0', 'server')], 'client@5.0.0')) === '[1,0,null,0]', 'B06: server advisory vs client@5.0.0 -> cannot say');
ok(J(A.adviseOf([adv('< 2.0.0', 'server')], 'server@1.0.0')) === '[1,0,1,0]', 'B06: server advisory vs server@1.0.0 -> hit');
ok(J(A.adviseOf([adv('< 2.0.0', '@acme/server')], 'server@3.0.0')) === '[1,0,0,0]', 'B06: @acme/server vs server@3.0.0 -> same program, fixed');
ok(J(A.adviseOf([adv('< 2.0.0', 'server'), adv('< 1.0.0', 'client')], 'v5.0.0')) === '[2,0,null,0]', 'B06: two programs, tag names none -> cannot say');
ok(J(A.adviseOf([adv('< 2.0.0', 'pkg'), adv('< 1.0.0', 'PKG')], 'v5.0.0')) === '[2,0,0,0]', 'B06: one program (any letter case) -> compared');
ok(J(A.adviseOf([adv('< 2.0.0', 'server'), adv('< 9.0.0', 'client')], 'client@5.0.0')) === '[2,0,1,0]', 'B06: client hit counts even with another program unsure');
// B07 cut
ok(J(A.adviseOf([adv('< 1.0.0')], 'v1.5.0', true)) === '[1,0,null,1]', 'B07: list cut short, no hit -> cannot say, marked cut');
ok(J(A.adviseOf([adv('< 2.0.0')], 'v1.5.0', true)) === '[1,0,1,1]', 'B07: list cut short with a hit -> red');
const page = (n, next) => new Response(J(Array.from({ length: n }, () => adv('< 1.0.0'))), { headers: next ? { link: `<${next}>; rel="next"` } : {} });
let r = await A.readAdvisories('o/r', {}, async () => page(100, 'https://api.github.com/x?page=2'));
ok(r.list.length === 1000 && r.cut === true, 'B07: 10 pages and more left -> cut', J({ n: r.list?.length, cut: r.cut }));
r = await A.readAdvisories('o/r', {}, async () => page(5));
ok(r.cut === false, 'B07: one page, nothing left -> not cut');
r = await A.readAdvisories('o/r', {}, async () => new Response('{broken', { status: 200 }));
ok(r.retry === true, 'B07: broken answer -> try again (no crash)');
// B03 + B07 nextHealth
const repo = (tag) => ({ isArchived: false, latestRelease: tag ? { tagName: tag } : null, defaultBranchRef: { target: { history: { totalCount: 7 } } } });
const old = { d: 100, at: 100, c30: 3, arch: 0, tag: 'v1.0.0', adv: [2, 0, 0, 0], ad: 100, v: A.HEALTH_V };
let h = A.nextHealth(old, repo('v2.0.0'), { retry: true }, 101, 101);
ok(h.adv[2] === null && h.adv[0] === 2 && h.ad === 100 && h.retry === 1 && h.tries === 1, 'B03: new release + read failed -> old "fine" dropped, counts kept with old day', J(h));
h = A.nextHealth(old, repo('v1.0.0'), { retry: true }, 101, 101);
ok(h.adv[2] === 0 && h.ad === 100, 'B03: same release + read failed -> old answer kept with its day');
h = A.nextHealth({ d: 100, c30: 3, arch: 0, tag: 'v1.0.0', adv: [2, 0, 0], ad: 100 }, repo('v1.0.0'), { retry: true }, 101, 101);
ok(h.adv[2] === null, 'B03: old-way answer is not trusted for the newest release');
h = A.nextHealth(old, null, null, 101, 101);
ok(h.retry === 1 && h.tries === 1 && h.at === 100 && h.d === 101 && h.adv[2] === 0, 'B07: repository missing from answer -> try again, keeps old check day', J(h));
h = A.nextHealth(undefined, null, null, 101, 101);
ok(h.retry === 1 && h.adv === null && h.at === null, 'B07: missing, nothing before -> unknown, try again');
let x = { d: 101, retry: 1, tries: 1, v: A.HEALTH_V };
for (let i = 0; i < 2; i++) x = A.nextHealth(x, null, null, 101, 101);
ok(x.tries === 3 && A.needsCheck(x, 101) === false, 'B07: stops after 3 tries a day', J(x));
ok(A.needsCheck(x, 102) === true, 'B07: tries again the next day');
ok(A.needsCheck({ d: 101, adv: [1, 0, 0], tries: 3 }, 101) === false && A.needsCheck({ d: 101, adv: [1, 0, 0] }, 101) === true, 'B07: old-way answers re-read, but only 3 times a day');
h = A.nextHealth(old, repo('v2.0.0'), { list: [adv('< 1.0.0')], cut: false }, 100, 103);
ok(h.at === 103 && h.ad === 103 && h.d === 100 && h.adv[2] === 0 && !h.retry, 'B07: late snapshot -> real check day saved (103), not snapshot day (100)', J(h));
ok(A.needsCheck(h, 100) === false, 'good answer is not read again the same day');
console.log(bad ? `${bad} FAILED` : 'all passed');
ok(A.inRange('0.17.0', '>=0.16.0 <0.17.6') === true && A.inRange('1.0.24', '> 0.2.116 < 1.0.24') === false, 'ranges written with spaces are read');
ok(A.inRange('1.0.0', '< 1.2 || >= 3') === null && A.inRange('0.1.5', '> 0.1.1 [Beta] < 0.1.9 [Beta]') === null, 'odd ranges still cannot be read');
ok(A.versionOfTag('20261219-041656') === null && A.versionOfTag('2024.1.0') === '2024.1.0', 'a date tag is not a version; 2024.1.0 still is');

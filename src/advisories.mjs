// A repository's published security advisories, read to the end, and what they
// mean for its newest release. Used by trending.mjs for the app's security light.

// Reads every page (100 per page, at most 10 pages). Returns { list, cut } or
// { retry: true } when GitHub could not answer now (busy, limit, error, broken
// answer). cut: more pages were left after 10, so the list is not complete.
// A later page that fails gives { list, partial: true }: what was read is kept
// (a problem found on page 1 is still a problem), and it is read again later.
export async function readAdvisories(full, headers, fetchFn = fetch) {
  const list = [];
  let url = `https://api.github.com/repos/${full}/security-advisories?state=published&per_page=100`;
  for (let page = 0; url && page < 10; page++) {
    let res, items;
    const failed = () => (page ? { list, cut: false, partial: true } : { retry: true });
    try { res = await fetchFn(url, { headers }); } catch { return failed(); }
    if (!res.ok) return res.status === 403 || res.status === 429 || res.status >= 500 ? failed() : page ? failed() : { list: null };
    try { items = await res.json(); } catch { return failed(); }
    if (!Array.isArray(items)) return failed();
    list.push(...items.filter((a) => a && !a.withdrawn_at));
    url = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') || '')?.[1] || null;
  }
  return { list, cut: !!url };
}

// [all advisories, ones that hit the newest release with no fixed version,
//  ones that hit the newest release, how complete the reading was].
// The third is null when that cannot be said for sure: no release, an unreadable
// range or tag, an advisory naming no program or another program of the same
// repository, or a list not read to the end. One advisory that surely hits the
// newest release is enough to say so, whatever the others are.
// The fourth: 0 read to the end, 1 too many to read (cut after 10 pages),
// 2 a page failed part way (PARTIAL).
export const PARTIAL = 2;
export function adviseOf(list, latestTag, cut = false, partial = false) {
  const { hits, unsure, noFix } = hitsLatest(list, latestTag);
  const done = cut ? 1 : partial ? PARTIAL : 0;
  return [list.length, hits === null ? null : noFix, hits > 0 ? hits : unsure || done || hits === null ? null : 0, done];
}

const pkgName = (s) => String(s || '').trim().toLowerCase();
const scopeOf = (s) => (s.startsWith('@') && s.includes('/') ? s.slice(0, s.indexOf('/')) : '');
const lastPart = (s) => s.split('/').pop();
// The same program: the same full name, or the same last part when only one of
// the two names has a scope ("@acme/server" and "server@3.0.0"). Two different
// scopes ("@a/client", "@b/client") are two programs.
function sameProgram(name, prog) {
  const n = pkgName(name);
  if (!n || !prog) return false;
  if (n === prog) return true;
  const a = scopeOf(n), b = scopeOf(prog);
  return !(a && b) && lastPart(n) === lastPart(prog);
}
// The release tag's program, "client@5.0.0" -> "client"; none for "v5.0.0".
export function programOfTag(tag) {
  const t = String(tag || '').trim();
  const i = t.lastIndexOf('@');
  return i > 0 ? pkgName(t.slice(0, i)) : '';
}

function hitsLatest(list, tag) {
  const v = versionOfTag(tag);
  if (!v) return { hits: null, unsure: 0, noFix: 0 };
  const prog = programOfTag(tag);
  // Without a program in the tag, advisories about two or more programs mean we
  // cannot tell which one this release is.
  const names = new Set();
  for (const a of list) for (const x of a.vulnerabilities || []) if (x.package?.name) names.add(pkgName(x.package.name));
  const mixed = !prog && names.size > 1;
  let hits = 0, unsure = 0, noFix = 0;
  for (const a of list) {
    const vulns = a.vulnerabilities || [];
    if (!vulns.length) { unsure++; continue; }             // nothing says which program or versions
    let hit = false, unk = false, open = false;
    for (const x of vulns) {
      if (mixed || (prog && !sameProgram(x.package?.name, prog))) { unk = true; continue; }
      const r = inRange(v, x.vulnerable_version_range);
      if (r === null) unk = true; else if (r) { hit = true; if (!x.patched_versions) open = true; }
    }
    if (hit) { hits++; if (open) noFix++; } else if (unk) unsure++;
  }
  return { hits, unsure, noFix };
}

// "v1.4.3", "release-1.4.3", "pkg@1.4.3" -> "1.4.3"; anything else -> null.
// A date or build number ("20261219-041656") is not a version to compare.
export function versionOfTag(tag) {
  const t = String(tag || '').trim().split('@').pop();
  const m = /^(?:v|version|release|rel)?[-_ ]?(\d+(?:\.\d+){0,3}(?:-[0-9A-Za-z.-]+)?)$/i.exec(t);
  return m && m[1].split(/[.-]/)[0].length < 6 ? m[1] : null;
}

// Health facts kept per listed repository; v marks the current way of reading them.
export const HEALTH_V = 4;

// Read again: not read for this snapshot day yet, or (at most 3 times a day) the
// last read failed or was made the old way.
export function needsCheck(h, snapDay) {
  if (!h || h.d !== snapDay) return true;
  return (h.tries || 0) < 3 && (!!h.retry || h.v !== HEALTH_V);
}

// The new health record. r: the repository's answer (null when it did not come
// back), got: readAdvisories' answer, today: the day the check really ran.
export function nextHealth(old, r, got, snapDay, today) {
  const tries = (old?.d === snapDay ? old.tries || 0 : 0) + 1;
  if (!r) {
    // Nothing came back: keep the last facts with their own days, try again.
    return old ? { ...old, at: old.at !== undefined ? old.at : old.d, d: snapDay, retry: 1, tries }
      : { d: snapDay, at: null, c30: null, arch: 0, tag: '', adv: null, ad: null, v: HEALTH_V, retry: 1, tries };
  }
  const tag = r.latestRelease?.tagName || '';
  const base = { d: snapDay, at: today, c30: r.defaultBranchRef?.target?.history?.totalCount ?? null, arch: r.isArchived ? 1 : 0, tag, v: HEALTH_V };
  // The last facts still say something about this release only when they were
  // read for the same release, the current way.
  const same = !!old?.adv && old.tag === tag && old.v === HEALTH_V;
  // For a new release that could not be read: the last count, as a note only.
  const prev = old?.adv ? { tag: old.tag || '', n: old.adv[0], ad: old.ad ?? old.at ?? old.d } : old?.prev || null;
  if (got.list && !got.partial) return { ...base, adv: adviseOf(got.list, tag, got.cut), ad: today };
  if (got.list) {
    // Part read: what was found stays. Problems found before for this same
    // release are not undone by a reading that stopped early.
    const adv = adviseOf(got.list, tag, false, true);
    if (same) {
      adv[0] = Math.max(adv[0], old.adv[0] || 0);
      if ((old.adv[2] || 0) > (adv[2] || 0)) adv[2] = old.adv[2];
      if ((old.adv[1] || 0) > (adv[1] || 0)) adv[1] = old.adv[1];
    }
    return { ...base, adv, ad: today, retry: 1, tries };
  }
  if (got.retry) {
    if (same) return { ...base, adv: old.adv, ad: old.ad ?? old.at ?? old.d, retry: 1, tries };
    return { ...base, adv: null, ad: null, prev, retry: 1, tries };
  }
  return { ...base, adv: null, ad: null };
}

// GitHub ranges: "< 1.2.3", ">= 1.0.0, < 1.2.3", ">=1.0.0 <1.2.3", "<= 2.0", "= 1.0.0", "1.0.0".
// true/false, or null when the range cannot be read.
export function inRange(v, range) {
  const parts = String(range || '').split(',').flatMap((s) => s.trim().split(/\s+(?=[<>=])/)).map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return null;
  for (const p of parts) {
    const m = /^(<=|>=|<|>|=)?\s*v?(\d+(?:\.\d+){0,3}(?:-[0-9A-Za-z.-]+)?)$/.exec(p);
    if (!m) return null;
    const c = semCmp(v, m[2]);
    const op = m[1] || '=';
    const ok = op === '<' ? c < 0 : op === '<=' ? c <= 0 : op === '>' ? c > 0 : op === '>=' ? c >= 0 : c === 0;
    if (!ok) return false;
  }
  return true;
}

export function semCmp(a, b) {
  const split = (s) => { const t = String(s).replace(/^v/, '').split('+')[0]; const i = t.indexOf('-'); return [(i < 0 ? t : t.slice(0, i)).split('.'), i < 0 ? null : t.slice(i + 1).split('.')]; };
  const id = (p, q) => { const np = /^\d+$/.test(p), nq = /^\d+$/.test(q); if (np && nq) return Math.sign(Number(p) - Number(q)); if (np !== nq) return np ? -1 : 1; return p < q ? -1 : p > q ? 1 : 0; };
  const [x, xp] = split(a), [y, yp] = split(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = id(x[i] ?? '0', y[i] ?? '0'); if (d) return d; }
  if (!xp || !yp) return xp ? -1 : yp ? 1 : 0;
  for (let i = 0; i < Math.max(xp.length, yp.length); i++) { if (xp[i] === undefined) return -1; if (yp[i] === undefined) return 1; const d = id(xp[i], yp[i]); if (d) return d; }
  return 0;
}

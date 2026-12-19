// A repository's published security advisories, read to the end, and what they
// mean for its newest release. Used by trending.mjs for the app's security light.

// Reads every page (100 per page, at most 10 pages). Returns { list, cut } or
// { retry: true } when GitHub could not answer now (busy, limit, error, broken
// answer). cut: more pages were left after 10, so the list is not complete.
export async function readAdvisories(full, headers, fetchFn = fetch) {
  const list = [];
  let url = `https://api.github.com/repos/${full}/security-advisories?state=published&per_page=100`;
  for (let page = 0; url && page < 10; page++) {
    let res, items;
    try { res = await fetchFn(url, { headers }); } catch { return { retry: true }; }
    if (!res.ok) return res.status === 403 || res.status === 429 || res.status >= 500 ? { retry: true } : { list: null };
    try { items = await res.json(); } catch { return { retry: true }; }
    if (!Array.isArray(items)) return { retry: true };
    list.push(...items.filter((a) => a && !a.withdrawn_at));
    url = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') || '')?.[1] || null;
  }
  return { list, cut: !!url };
}

// [all advisories, ones with no fixed version, ones that hit the newest release,
//  1 when the list was cut short]. The third is null when that cannot be said for
// sure: no release, an unreadable range or tag, an advisory about another program
// of the same repository, or a list cut short. One advisory that surely hits the
// newest release is enough to say so, whatever the others are.
export function adviseOf(list, latestTag, cut = false) {
  const noFix = list.filter((a) => !(a.vulnerabilities || []).length || a.vulnerabilities.some((v) => !v.patched_versions)).length;
  const { hits, unsure } = hitsLatest(list, latestTag);
  return [list.length, noFix, hits > 0 ? hits : unsure || cut || hits === null ? null : 0, cut ? 1 : 0];
}

const pkgName = (s) => String(s || '').trim().toLowerCase();
const lastPart = (s) => s.split('/').pop();
// The release tag's program, "client@5.0.0" -> "client"; none for "v5.0.0".
export function programOfTag(tag) {
  const t = String(tag || '').trim();
  const i = t.lastIndexOf('@');
  return i > 0 ? pkgName(t.slice(0, i)) : '';
}

function hitsLatest(list, tag) {
  const v = versionOfTag(tag);
  if (!v) return { hits: null, unsure: 0 };
  const prog = programOfTag(tag);
  // Without a program in the tag, advisories about two or more programs mean we
  // cannot tell which one this release is.
  const names = new Set();
  for (const a of list) for (const x of a.vulnerabilities || []) if (x.package?.name) names.add(pkgName(x.package.name));
  const mixed = !prog && names.size > 1;
  const same = (name) => { const n = pkgName(name); return n === prog || lastPart(n) === lastPart(prog); };
  let hits = 0, unsure = 0;
  for (const a of list) {
    const vulns = a.vulnerabilities || [];
    if (!vulns.length) { hits++; continue; }               // nothing says which versions: count it
    let hit = false, unk = false;
    for (const x of vulns) {
      if (mixed || (prog && !same(x.package?.name))) { unk = true; continue; }
      const r = inRange(v, x.vulnerable_version_range);
      if (r === null) unk = true; else if (r) hit = true;
    }
    if (hit) hits++; else if (unk) unsure++;
  }
  return { hits, unsure };
}

// "v1.4.3", "release-1.4.3", "pkg@1.4.3" -> "1.4.3"; anything else -> null.
// A date or build number ("20261219-041656") is not a version to compare.
export function versionOfTag(tag) {
  const t = String(tag || '').trim().split('@').pop();
  const m = /^(?:v|version|release|rel)?[-_ ]?(\d+(?:\.\d+){0,3}(?:-[0-9A-Za-z.-]+)?)$/i.exec(t);
  return m && m[1].split(/[.-]/)[0].length < 6 ? m[1] : null;
}

// Health facts kept per listed repository; v marks the current way of reading them.
export const HEALTH_V = 3;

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
  if (got.list) return { ...base, adv: adviseOf(got.list, tag, got.cut), ad: today };
  if (got.retry) {
    // Keep the last counts with the day they were read. Whether they hit the newest
    // release holds only for the same release, compared the current way.
    if (!old?.adv) return { ...base, adv: null, ad: null, retry: 1, tries };
    const adv = [old.adv[0], old.adv[1], old.tag === tag && old.v === HEALTH_V ? old.adv[2] ?? null : null, old.adv[3] || 0];
    return { ...base, adv, ad: old.ad ?? old.at ?? old.d, retry: 1, tries };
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

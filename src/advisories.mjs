// A repository's published security advisories, read to the end, and what they
// mean for its newest release. Used by trending.mjs for the app's security light.

// Reads every page (100 per page, at most 10 pages). Returns { list } or
// { retry: true } when GitHub could not answer now (busy, limit, error).
export async function readAdvisories(full, headers, fetchFn = fetch) {
  const list = [];
  let url = `https://api.github.com/repos/${full}/security-advisories?state=published&per_page=100`;
  for (let page = 0; url && page < 10; page++) {
    let res;
    try { res = await fetchFn(url, { headers }); } catch { return { retry: true }; }
    if (!res.ok) return res.status === 403 || res.status === 429 || res.status >= 500 ? { retry: true } : { list: null };
    const items = await res.json();
    if (!Array.isArray(items)) return { retry: true };
    list.push(...items.filter((a) => !a.withdrawn_at));
    url = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') || '')?.[1] || null;
  }
  return { list };
}

// [all advisories, ones with no fixed version, ones that also hit the newest
// release (null = could not compare: no release, or a range or tag we cannot read)]
export function adviseOf(list, latestTag) {
  const noFix = list.filter((a) => !(a.vulnerabilities || []).length || a.vulnerabilities.some((v) => !v.patched_versions)).length;
  return [list.length, noFix, hitsLatest(list, latestTag)];
}

function hitsLatest(list, tag) {
  const v = versionOfTag(tag);
  if (!v) return null;
  let hits = 0;
  for (const a of list) {
    const vulns = a.vulnerabilities || [];
    if (!vulns.length) { hits++; continue; }               // nothing says which versions: count it
    let hit = false;
    for (const x of vulns) {
      const r = inRange(v, x.vulnerable_version_range);
      if (r === null) return null;
      if (r) hit = true;
    }
    if (hit) hits++;
  }
  return hits;
}

// "v1.4.3", "release-1.4.3", "pkg@1.4.3" -> "1.4.3"; anything else -> null.
export function versionOfTag(tag) {
  const t = String(tag || '').trim().split('@').pop();
  const m = /^(?:v|version|release|rel)?[-_ ]?(\d+(?:\.\d+){0,3}(?:-[0-9A-Za-z.-]+)?)$/i.exec(t);
  return m ? m[1] : null;
}

// GitHub ranges: "< 1.2.3", ">= 1.0.0, < 1.2.3", "<= 2.0", "= 1.0.0", "1.0.0".
// true/false, or null when the range cannot be read.
export function inRange(v, range) {
  const parts = String(range || '').split(',').map((s) => s.trim()).filter(Boolean);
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

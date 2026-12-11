// Translate the descriptions of listed repositories into Korean, once each.
//
// Runs in GitHub Actions with a small open model served by Ollama on the
// runner's CPU, so it costs nothing. Translations are cached in
// translations.json.gz ({ full_name: { s: original, t: korean } }); trending.mjs
// reads that cache and adds a desc_ko field to the app file. An entry is redone
// only when the original description changes.
//
//   node src/translate.mjs            translate what is missing, then patch the app file
//   node src/translate.mjs --apply    only patch the app file from the cache
//
// It also sorts the listed repositories into categories that come from the data
// itself: the model names, for each repository once, the field it is used in;
// then one more call merges those names into a few groups. The groups are made
// again on every run, so they follow whatever is on the lists. Cached in
// categories.json.gz ({ labels: { full_name: { s, k } }, groups: { label: group } }).
// trending.mjs and --apply add a cat field (group name or null) to the app file.
//
// Env: TRENDING (app file, in), KO_IN (cache, optional), CAT_IN, OUT_DIR, MODEL,
//      MAX_MINUTES (stop translating after this long; the rest waits for the next run).

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { join } from 'node:path';

const TRENDING = process.env.TRENDING || 'in/trending-latest.json.gz';
const KO_IN = process.env.KO_IN || 'in/translations.json.gz';
const CAT_IN = process.env.CAT_IN || 'in/categories.json.gz';
const OUT_DIR = process.env.OUT_DIR || 'out';
const MODEL = process.env.MODEL || 'gemma3n:e4b';
const MAX_MS = Number(process.env.MAX_MINUTES || 150) * 60000;
const OLLAMA = process.env.OLLAMA || 'http://127.0.0.1:11434';
const APPLY_ONLY = process.argv.includes('--apply');

const HANGUL = /[가-힣]/;
// Drop a heading line the model sometimes adds, such as "프로젝트 설명:".
const tidy = (t) => t.replace(/^[^\n]{0,30}[:：]\s*\n+/, '').trim();
const readGz = async (p) => JSON.parse(gunzipSync(await readFile(p)));

const PROMPT = (d) =>
  'Translate this software project description into natural, easy Korean.\n' +
  'Rules:\n' +
  '- Keep product names, project names, model names, commands and links exactly as written, in their original letters. Do not write them in Korean letters.\n' +
  '- If the text says the same thing twice in two languages, translate it only once.\n' +
  '- Use polite plain sentences (~해요 or ~입니다 style is fine). Do not add anything that is not in the text.\n' +
  '- Reply with the Korean translation only, no notes or quotes.\n\n' +
  d;

async function ask(content, num_predict) {
  const res = await fetch(`${OLLAMA}/api/chat`, {
    method: 'POST',
    signal: AbortSignal.timeout(180000),
    body: JSON.stringify({
      model: MODEL, stream: false, think: false,
      options: { temperature: 0, num_predict },
      messages: [{ role: 'user', content }]
    })
  });
  if (!res.ok) throw new Error(`ollama ${res.status}`);
  return String((await res.json()).message?.content || '').trim();
}

async function translate(d) {
  const t = tidy((await ask(PROMPT(d.slice(0, 600)), 400)).replace(/^["'“”]+|["'“”]+$/g, '').trim());
  // Reject output that is empty, not Korean, or runs far longer than the source.
  if (!t || !HANGUL.test(t) || t.length > d.length * 2 + 80) return null;
  return t;
}

// ---------- categories ----------
// Step 1: one broad field per repository, in English (the small model is far
// steadier in English). Step 2: merge close names. Step 3: Korean group names.
const LABEL_V = 2;
const LABEL_PROMPT = (name, d, lang) =>
  'Read this software project. What broad field is it used in?\n' +
  'Answer with 1 or 2 English words naming the field, as general as you can. Lowercase. No sentence, no punctuation, nothing else.\n\n' +
  `Project: ${name}\nLanguage: ${lang || 'unknown'}\nDescription: ${d.slice(0, 500)}`;

const GROUP_PROMPT = (counts) =>
  'Below are field names given to software projects, each with how many projects got it.\n' +
  'Put names that mean the same thing or are very close into one group. Keep different fields apart.\n' +
  'Every name below must go into exactly one group. Name each group with 1 or 2 English words taken from its biggest member.\n' +
  'Reply with JSON only, in this form: {"group name": ["field name", "field name"]}\n\n' +
  counts.map(([k, n]) => `${k} (${n})`).join('\n');

const KO_NAME_PROMPT = (g, members) =>
  `Give a short, easy Korean name (2 to 8 letters) for this group of software projects: "${g}" (it covers: ${members.slice(0, 8).join(', ')}).\n` +
  'Keep well-known short words such as AI as they are. Reply with the Korean name only, no romanization, no notes.';

const MAX_GROUPS = 8;
const MIN_SIZE = 3;      // smaller groups go into 기타
const OTHER = '기타';

function cleanLabel(t) {
  t = t.split('\n')[0].replace(/\(.*$/, '').replace(/[^a-zA-Z0-9 &/+-]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!t || t.length > 30 || t.split(' ').length > 3) return null;
  return t;
}
function cleanKo(t) {
  t = t.split('\n')[0].replace(/\(.*$/, '').replace(/^["'“”\[]+|["'“”\]\.]+$/g, '').trim();
  if (!t || !HANGUL.test(t) || t.length > 12) return null;
  return t;
}

// Make groups from the labels of the listed repositories: { label: Korean group name }.
async function makeGroups(labelsOfListed, oldKo) {
  const counts = new Map();
  for (const k of labelsOfListed) if (k) counts.set(k, (counts.get(k) || 0) + 1);
  const sorted = [...counts].sort((a, b) => b[1] - a[1]);
  const groupOf = {};
  try {
    const raw = await ask(GROUP_PROMPT(sorted), 3000);
    const j = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
    for (const [g, names] of Object.entries(j)) {
      const gn = cleanLabel(g);
      if (!gn || !Array.isArray(names)) continue;
      for (const n of names) if (counts.has(n) && !groupOf[n]) groupOf[n] = gn;
    }
  } catch (e) { console.log(`grouping failed (${e.message}); using the field names as they are`); }
  for (const [k] of sorted) if (!groupOf[k]) groupOf[k] = k;   // names the model left out keep their own group
  // Keep the biggest groups; small ones go into 기타.
  const size = new Map(), members = new Map();
  for (const [k, n] of sorted) {
    const g = groupOf[k];
    size.set(g, (size.get(g) || 0) + n);
    members.set(g, [...(members.get(g) || []), k]);
  }
  const keep = [...size].filter(([, n]) => n >= MIN_SIZE).sort((a, b) => b[1] - a[1]).slice(0, MAX_GROUPS).map(([g]) => g);
  const ko = {};
  for (const g of keep) {
    let name = oldKo[g] || null;
    if (!name) { try { name = cleanKo(await ask(KO_NAME_PROMPT(g, members.get(g)), 20)); } catch { /* below */ } }
    ko[g] = name || g;
  }
  // Two groups may come out with the same Korean name: they become one.
  const out = {};
  for (const [k] of sorted) out[k] = keep.includes(groupOf[k]) ? ko[groupOf[k]] : OTHER;
  console.log('groups: ' + keep.map((g) => `${ko[g]} (${g}) ${size.get(g)}`).join(', ') + `; 기타 ${sorted.reduce((t, [k, n]) => t + (out[k] === OTHER ? n : 0), 0)}`);
  return { groups: out, ko };
}

const catOf = (cats, name, d) => {
  const l = cats.labels[name];
  return l && l.s === (d || '') && l.k ? (cats.groups[l.k] || OTHER) : null;
};

// Add desc_ko and cat to the app file from the caches.
function apply(data, cache, cats) {
  let ci = data.fields.indexOf('cat');
  if (ci < 0) { ci = data.fields.length; data.fields.push('cat'); }
  for (const row of data.repos) row[ci] = catOf(cats, row[0], row[data.fields.indexOf('description')]);
  return applyKo(data, cache);
}

function applyKo(data, cache) {
  const f = data.fields;
  const di = f.indexOf('description');
  let ki = f.indexOf('desc_ko');
  if (ki < 0) { ki = f.length; f.push('desc_ko'); }
  let n = 0;
  for (const row of data.repos) {
    const d = row[di] || '';
    const c = cache[row[0]];
    row[ki] = c && c.s === d ? tidy(c.t) : null;
    if (row[ki]) n++;
  }
  return n;
}

async function main() {
  const data = await readGz(TRENDING);
  const cache = existsSync(KO_IN) ? await readGz(KO_IN) : {};
  const cats = existsSync(CAT_IN) ? await readGz(CAT_IN) : { labels: {}, groups: {} };
  cats.ko = cats.ko || {};
  for (const c of Object.values(cache)) if (c && c.t) c.t = tidy(c.t);
  const di = data.fields.indexOf('description');

  if (!APPLY_ONLY) {
    const t0 = Date.now();
    const todo = data.repos.filter((r) => {
      const d = r[di] || '';
      if (!d) return false;
      if (HANGUL.test(d)) { cache[r[0]] = { s: d, t: d }; return false; } // already Korean
      return cache[r[0]]?.s !== d;
    });
    console.log(`${todo.length} descriptions to translate with ${MODEL}`);
    let done = 0, failed = 0, errors = 0, broken = false;
    for (const r of todo) {
      if (Date.now() - t0 > MAX_MS) break;
      const d = r[di];
      let t = null;
      try { t = await translate(d); errors = 0; } catch (e) {
        console.log(`  ${r[0]}: ${e.message}`);
        if (++errors >= 5) { console.log('the model is not answering; stopping'); broken = true; break; }
      }
      if (t) { cache[r[0]] = { s: d, t }; done++; } else failed++;
    }
    // A broken model server should not start run after run: report nothing left.
    const left = broken ? 0 : todo.length - done - failed;
    console.log(`translated ${done}, failed ${failed}, left for next run ${left}`);
    // Forget repositories that have been off the lists for 30 days.
    const today = Date.parse(data.date) || Date.now();
    for (const r of data.repos) if (cache[r[0]]) cache[r[0]].u = data.date;
    for (const k of Object.keys(cache)) if (today - (Date.parse(cache[k].u) || today) > 30 * 86400000) delete cache[k];
    await mkdir(OUT_DIR, { recursive: true });
    await writeFile(join(OUT_DIR, 'translations.json.gz'), gzipSync(JSON.stringify(cache)));

    // Name the field of each listed repository once, then group the names again.
    const li = data.fields.indexOf('language');
    const unlabeled = data.repos.filter((r) => (r[di] || '') && (cats.labels[r[0]]?.s !== r[di] || cats.labels[r[0]]?.v !== LABEL_V));
    let labeled = 0, labelLeft = 0;
    for (const r of unlabeled) {
      if (broken || Date.now() - t0 > MAX_MS) { labelLeft++; continue; }
      try {
        const k = cleanLabel(await ask(LABEL_PROMPT(r[0], r[di], r[li]), 12));
        if (k) { cats.labels[r[0]] = { s: r[di], k, v: LABEL_V }; labeled++; } else delete cats.labels[r[0]];
      } catch (e) { console.log(`  ${r[0]}: ${e.message}`); }
    }
    console.log(`named the field of ${labeled} repositories, left for next run ${labelLeft}`);
    if (!broken) Object.assign(cats, await makeGroups(data.repos.map((r) => (cats.labels[r[0]]?.s === (r[di] || '') && cats.labels[r[0]].v === LABEL_V ? cats.labels[r[0]].k : null)), cats.ko));
    const listedNames = new Set(data.repos.map((r) => r[0]));
    for (const k of Object.keys(cats.labels)) if (!listedNames.has(k)) delete cats.labels[k];
    await writeFile(join(OUT_DIR, 'categories.json.gz'), gzipSync(JSON.stringify(cats)));
    await writeFile(join(OUT_DIR, 'translate-left.txt'), String(left + labelLeft));
  }

  const n = apply(data, cache, cats);
  await mkdir(OUT_DIR, { recursive: true });
  await writeFile(join(OUT_DIR, 'trending-latest.json.gz'), gzipSync(JSON.stringify(data)));
  console.log(`app file: ${n} of ${data.repos.length} descriptions in Korean`);
}

main().catch((e) => { console.error(e); process.exit(1); });

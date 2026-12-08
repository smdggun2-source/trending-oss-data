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
// Env: TRENDING (app file, in), KO_IN (cache, optional), OUT_DIR, MODEL,
//      MAX_MINUTES (stop translating after this long; the rest waits for the next run).

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { join } from 'node:path';

const TRENDING = process.env.TRENDING || 'in/trending-latest.json.gz';
const KO_IN = process.env.KO_IN || 'in/translations.json.gz';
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

async function translate(d) {
  const res = await fetch(`${OLLAMA}/api/chat`, {
    method: 'POST',
    signal: AbortSignal.timeout(180000),
    body: JSON.stringify({
      model: MODEL, stream: false, think: false,
      options: { temperature: 0, num_predict: 400 },
      messages: [{ role: 'user', content: PROMPT(d.slice(0, 600)) }]
    })
  });
  if (!res.ok) throw new Error(`ollama ${res.status}`);
  const t = tidy(String((await res.json()).message?.content || '').trim().replace(/^["'“”]+|["'“”]+$/g, '').trim());
  // Reject output that is empty, not Korean, or runs far longer than the source.
  if (!t || !HANGUL.test(t) || t.length > d.length * 2 + 80) return null;
  return t;
}

// Add desc_ko to the app file from the cache.
function apply(data, cache) {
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
    await writeFile(join(OUT_DIR, 'translate-left.txt'), String(left));
  }

  const n = apply(data, cache);
  await mkdir(OUT_DIR, { recursive: true });
  await writeFile(join(OUT_DIR, 'trending-latest.json.gz'), gzipSync(JSON.stringify(data)));
  console.log(`app file: ${n} of ${data.repos.length} descriptions in Korean`);
}

main().catch((e) => { console.error(e); process.exit(1); });

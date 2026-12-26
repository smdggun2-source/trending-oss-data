// Translate the descriptions of listed repositories into Korean, once each.
//
// Runs in GitHub Actions with a small open model served by Ollama on the
// runner's CPU, so it costs nothing. Translations are cached in
// translations.json.gz ({ full_name: { s: original, t: korean } }); trending.mjs
// reads that cache and adds a desc_ko field to the app file. An entry is redone
// only when the original description changes. One whose answers are not usable
// is kept as { s, f: tries } and tried again, at most 3 times; then the original
// is kept as it is (t = s), like a description with nothing to translate.
// v: the rule version an entry was made with (RULE_V).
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
// Mostly Korean already? One Hangul syllable counts as three Latin letters (it
// holds about as much), so "Claude Code용 플러그인" stays as it is while
// "Korean language learning tool for students. 한국어" is translated.
function mostlyKorean(d) {
  const n = (re) => (d.match(re) || []).length;
  const ko = n(/[가-힣]/g), other = n(/[A-Za-z]/g) + 3 * n(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu);
  return ko > 0 && ko * 3 >= other;
}
// Drop a heading line the model sometimes adds, such as "프로젝트 설명:".
const tidy = (t) => t.replace(/^[^\n]{0,30}[:：]\s*\n+/, '').trim();
// Words the small model often gets wrong. Each is put right only when the
// original really has the English word, so other uses stay as they are. The last
// item: another English word that the same Korean could stand for; then nothing
// is changed (a honeypot is 허니팟, and cloud code is 클라우드 코드).
const TERMS = [
  [/\bred[\s-]?team/i, /(?<![가-힣])(?:적|붉은|빨간)\s?팀/g, '레드팀'],
  [/\bblue[\s-]?team/i, /(?<![가-힣])(?:청|푸른|파란)\s?팀/g, '블루팀'],
  [/\bharness(es)?\b/i, /(?<![가-힣])(?:하네스|하니스)/g, '실행 도구'],
  [/\bharness(es)?\b/i, /(?<![가-힣])(?:허니|하우징)/g, '실행 도구', /honey|housing/i],
  [/\bclaude code\b/i, /클로드\s?코드/g, 'Claude Code'],
  [/\bclaude code\b/i, /클라우드\s?코드/g, 'Claude Code', /\bcloud[\s-]?(based\s)?cod/i],
  [/\bclaude\b/i, /클로드/g, 'Claude'],
  [/\bcodex\b/i, /코덱스/g, 'Codex'],
  [/\bopencode\b/i, /오픈\s?코드/g, 'OpenCode'],
  [/\bopenclaw\b/i, /오픈\s?클로(?!드)/g, 'OpenClaw'],
  [/\bantigravity\b/i, /[앤안]티그래비티/g, 'Antigravity'],
  // Chinese words the model leaves as they are.
  [/任务管理器/, /任务管理器/g, '작업 관리자'],
  [/抖音/, /抖音/g, '더우인'],
  [/小红书/, /小红书/g, '샤오홍슈'],
  [/飞书/, /飞书/g, '페이슈'],
  [/钉钉/, /钉钉/g, '딩톡'],
  [/B站/, /B站/g, '빌리빌리'],
  [/高并发/, /[고高]并发/g, '동시 처리'],
  [/简中|繁中|简体|繁体/, /한국어\s?\(간체/g, '중국어(간체']
];
// The Korean ending after a word that no longer ends in a consonant (하우징을 -> 도구를).
const ENDINGS = { 을: '를', 은: '는', 이: '가', 과: '와', 으로: '로' };
function fixTerms(source, t) {
  if (!t || t === source) return t;   // the original itself is never changed
  for (const [en, ko, right, not] of TERMS) if (en.test(source) && !not?.test(source)) t = t.replace(ko, right).replaceAll(`${right}(${right})`, right);
  return t.replace(/실행 도구(으로|을|은|이|과)(?![가-힣])/g, (_, e) => '실행 도구' + ENDINGS[e]);
}
const readGz = async (p) => JSON.parse(gunzipSync(await readFile(p)));

const PROMPT = (d) =>
  'Translate this software project description into natural, easy Korean.\n' +
  'Rules:\n' +
  '- Keep product names, project names, model names, commands and links exactly as written, in their original letters. Do not write them in Korean letters.\n' +
  '- If the text says the same thing twice in two languages, translate it only once.\n' +
  '- Use polite plain sentences (~해요 or ~입니다 style is fine). Do not add anything that is not in the text.\n' +
  '- Reply with the Korean translation only, no notes or quotes.\n\n' +
  d;

// Words that are not in the source: a blank to fill in ("[Project Name]", "[Link]").
// A source with brackets of its own may have them translated ("[NOTE: ...]").
const BLANK = /\[[^\]\n]*\b(?:name|link|url|command|project|product|model|description)\b[^\]\n]*\]/gi;
const madeUpBlank = (d, t) => (d.includes('[') ? (t.match(BLANK) || []).some((x) => !d.includes(x)) : /\[[^\]\n]+\]/.test(t));
const onePar = (d) => !/\n\s*\n/.test(d.trim());
// A translation kept from before that the rules of today would not take.
// Only an opening line ("이 프로젝트는 다음과 같습니다."): it says nothing.
const saysNothing = (t) => /^[^.\n]*다음과 같(?:습니다|아요|이 설명[^.\n]*)[.:]?$/.test(t.trim());
const badKept = (c) => !!c.t && c.t !== c.s && (saysNothing(c.t) || madeUpBlank(c.s, c.t) || (onePar(c.s) && !onePar(c.t)));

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

// Version 2: only a mostly Korean description is kept as it is. An answer equal to
// a source with some Hangul is final under it, and not asked for again every run.
const RULE_V = 2;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
// Same letters and digits, whatever the punctuation ("A · B" and "A, B").
const bare = (x) => String(x).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

// { t } a usable translation | { same: true } nothing to translate (only names) | null
async function translate(d, again = false) {
  let t = tidy((await ask(PROMPT(d.slice(0, 600)) + (again ? '\n\nThe text above is the whole description. Translate only that text. Do not write about the project in general and do not use square brackets.' : ''), 400)).replace(/^["'“”]+|["'“”]+$/g, '').trim());
  // Looked at before the cut below: blanks further on mean that it is no translation at all.
  const whole = t;
  // One paragraph in, one paragraph out: after a short source the small model
  // sometimes goes on with paragraphs it made up.
  if (onePar(d)) t = t.split(/\n\s*\n/)[0].trim().replace(/^["'“”]+|["'“”]+$/g, '').trim();
  // The answer is the source again (a list of names): nothing to translate.
  // Not for Chinese or Japanese text: that is simply left untranslated.
  if (t && !HANGUL.test(t) && !CJK.test(d) && bare(t) === bare(d)) return { same: true };
  // Reject output that is empty, not Korean, or runs far longer than the source.
  if (!t || !HANGUL.test(t) || t.length > d.length * 2 + 80) {
    console.log(`  not used (${!t ? 'empty' : !HANGUL.test(t) ? 'no Korean' : 'too long'}): ${JSON.stringify(t.slice(0, 200))}`);
    return null;
  }
  // Blanks to fill in instead of a translation: asked once more, told not to.
  if (saysNothing(t) || (madeUpBlank(d, whole) && (again || onePar(whole))) || madeUpBlank(d, t)) {
    console.log(`  not used (blanks to fill in): ${JSON.stringify(t.slice(0, 200))}`);
    return again ? null : translate(d, true);
  }
  return { t: fixTerms(d, t) };
}

// ---------- categories ----------
// Step 1: one broad field per repository, in English (the small model is far
// steadier in English). Step 2: merge close names. Step 3: Korean group names.
const LABEL_V = 2;
const LABEL_PROMPT = (name, d, lang) =>
  'Read this software project. What broad field is it used in?\n' +
  'Answer with 1 or 2 English words naming the field, as general as you can. Lowercase. No sentence, no punctuation, nothing else.\n\n' +
  `Project: ${name}\nLanguage: ${lang || 'unknown'}\nDescription: ${d.slice(0, 500)}`;

// The model's field names vary in wording ("game development", "gaming"), so
// common wordings get one plain Korean name here. This only names fields; which
// groups appear still depends on what is on the lists that day.
const MEDIA = '사진·영상·음악';
const FIELD_NAMES = [
  [/artificial intelligence|\bai\b|machine learning|natural language|speech recognition|\bllm/, 'AI'],
  [/secur|privacy|hacking/, '보안'],
  [/game|gaming/, '게임'],
  [/financ|trading|crypto|blockchain/, '금융'],
  [/educat|learning|teaching/, '교육'],
  [/mobile|android|\bios\b/, '모바일 앱'],
  [/social/, '소셜 미디어'],
  [/video|audio|sound|voice|media|stream|image|photo|graphic|television|music/, MEDIA],
  [/design|user interface|\bui\b|\bart\b/, '디자인'],
  [/web/, '웹'],
  [/operating system|system software|virtuali|hardware|embedded|computer systems|system maintenance/, '운영체제·시스템'],
  [/cloud|network|telecom|internet|remote access|devops|server/, '네트워크·서버'],
  [/document|text processing|\bfile|knowledge|information management|productivity|office/, '문서·업무'],
  [/automation|robot/, '자동화'],
  [/software|programming|computer science|information technology|testing|development|developer|coding/, '개발 도구']
];
// The small model sometimes calls a tool with a playful look a game. It counts
// as one only when the project's own words say something about games; if not, the
// model is asked once more, told that it is not a game.
const GAME_WORDS = /game|gaming|unity|unreal|godot|minecraft|roblox|steam|emulat|nintendo|xbox|playstation|ps[1-5]\b|\bgta\b|pixel|\brpg\b|chess|게임|游戏|遊戲|ゲーム/i;
// The same for photos and videos: a graphics card driver and a TV cleaner were called that.
const MEDIA_WORDS = /music|audio|sound|voice|song|speech|podcast|karaoke|capcut|音乐|음악|video|movie|film|cinema|photo|image|picture|camera|graphic(?!s (?:card|driver))|media|youtube|tiktok|douyin|iptv|svg|vector|animat|motion|illustrat|\b3d\b|render|draw|paint|art\b|design|pixel|subtitle|영상|사진|그림|视频|影|图|抖音|剪辑|動画|写真/i;
const ODD = { 게임: [GAME_WORDS, 'This project is not a game and not about games.'], [MEDIA]: [MEDIA_WORDS, 'This project is not about photos, videos, music or graphics.'] };
const oddField = (label, name, d) => { const o = ODD[fieldName(label)]; return o && !o[0].test(`${name} ${d}`) ? o[1] : null; };
const NO_FIELD = 'unclear';   // no field: goes into 기타
const askField = async (name, d, lang) => {
  const k = cleanLabel(await ask(LABEL_PROMPT(name, d, lang), 12));
  const note = k && oddField(k, name, d);
  if (!note) return k;
  const again = cleanLabel(await ask(LABEL_PROMPT(name, d, lang) + `\n\n${note}`, 12));
  return !again || oddField(again, name, d) ? NO_FIELD : again;
};
const fieldName = (label) => (FIELD_NAMES.find(([re]) => re.test(label)) || [])[1] || null;

const KO_NAME_PROMPT = (label) =>
  `Translate this software field name into the common, easy Korean word for it: "${label}".\n` +
  'Reply with the Korean word only (2 to 8 letters). No romanization, no notes.';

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
// Past the time limit no new names are asked for (those fields stay in 기타 until
// the next run), so the run always has time left to upload what it made.
let groupLeft = 0;
async function makeGroups(labelsOfListed, oldKo, overTime = () => false) {
  const counts = new Map();
  for (const k of labelsOfListed) if (k) counts.set(k, (counts.get(k) || 0) + 1);
  const ko = {};
  const nameOf = (k) => fieldName(k) || ko[k] || oldKo[k] || null;
  // Fields with no fixed name are named by the model only when they are big enough to show.
  for (const [k, n] of counts) {
    if (fieldName(k) || n < MIN_SIZE || k === NO_FIELD) continue;
    let name = oldKo[k] || null;
    if (!name && overTime()) { groupLeft++; continue; }
    if (!name) { try { name = cleanKo(await ask(KO_NAME_PROMPT(k), 20)); } catch { /* below */ } }
    if (name) ko[k] = name;
  }
  const size = new Map();
  for (const [k, n] of counts) { const g = nameOf(k); if (g) size.set(g, (size.get(g) || 0) + n); }
  const keep = new Set([...size].filter(([, n]) => n >= MIN_SIZE).sort((a, b) => b[1] - a[1]).slice(0, MAX_GROUPS).map(([g]) => g));
  const groups = {};
  let other = 0;
  for (const [k, n] of counts) { const g = nameOf(k); groups[k] = g && keep.has(g) ? g : OTHER; if (groups[k] === OTHER) other += n; }
  console.log('groups: ' + [...keep].map((g) => `${g} ${size.get(g)}`).join(', ') + `; 기타 ${other}`);
  return { groups, ko };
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
    row[ki] = c && c.s === d && c.t ? tidy(c.t) : null;   // { s, f } = not usable yet
    if (row[ki]) n++;
  }
  return n;
}

async function main() {
  const data = await readGz(TRENDING);
  const cache = existsSync(KO_IN) ? await readGz(KO_IN) : {};
  const cats = existsSync(CAT_IN) ? await readGz(CAT_IN) : { labels: {}, groups: {} };
  cats.ko = cats.ko || {};
  for (const c of Object.values(cache)) if (c && c.t) c.t = fixTerms(c.s, tidy(c.t));
  // Not shown any more, and asked about again below (a first try).
  for (const [k, c] of Object.entries(cache)) if (c && badKept(c)) cache[k] = { s: c.s, u: c.u };
  const di = data.fields.indexOf('description');

  if (!APPLY_ONLY) {
    const t0 = Date.now();
    const todo = data.repos.filter((r) => {
      const d = r[di] || '';
      if (!d) return false;
      if (mostlyKorean(d)) { cache[r[0]] = { s: d, t: d }; return false; } // already Korean
      const c = cache[r[0]];
      // Kept as it was only because it had some Hangul (the old rule): translate it now.
      const oldRule = c && c.t === d && !c.f && c.v !== RULE_V && HANGUL.test(d);
      return c?.s !== d || !c.t || oldRule;   // new, changed, or not usable yet
    });
    console.log(`${todo.length} descriptions to translate with ${MODEL}`);
    let done = 0, failed = 0, kept = 0, errors = 0, broken = false;
    for (const r of todo) {
      if (Date.now() - t0 > MAX_MS) break;
      const d = r[di];
      let got = null, answered = false;
      try { got = await translate(d); answered = true; errors = 0; } catch (e) {
        console.log(`  ${r[0]}: ${e.message}`);
        if (++errors >= 5) { console.log('the model is not answering; stopping'); broken = true; break; }
      }
      if (got?.t) { cache[r[0]] = { s: d, t: got.t, v: RULE_V }; done++; }
      else if (got?.same) { cache[r[0]] = { s: d, t: d, v: RULE_V }; done++; console.log(`  ${r[0]}: only names, kept as it is`); }
      else {
        failed++;
        // An answer that was not usable counts as a try (a model that did not answer does not).
        if (answered) {
          const f = (cache[r[0]]?.s === d ? cache[r[0]].f || 0 : 0) + 1;
          cache[r[0]] = f >= 3 ? { s: d, t: d, f } : { s: d, f };
          if (f >= 3) { kept++; console.log(`  ${r[0]}: no usable answer 3 times, the original is kept`); }
        }
      }
    }
    // A broken model server should not start run after run: report nothing left.
    // Failed ones stay "left": they are tried again (see translate-left.txt below).
    // Ones kept in the original after 3 tries are finished, not left.
    const left = broken ? 0 : todo.length - done - kept;
    console.log(`translated ${done}, failed ${failed}, left for next run ${left}`);
    // Forget repositories that have been off the lists for 30 days.
    const today = Date.parse(data.date) || Date.now();
    for (const r of data.repos) if (cache[r[0]]) cache[r[0]].u = data.date;
    for (const k of Object.keys(cache)) if (today - (Date.parse(cache[k].u) || today) > 30 * 86400000) delete cache[k];
    await mkdir(OUT_DIR, { recursive: true });
    await writeFile(join(OUT_DIR, 'translations.json.gz'), gzipSync(JSON.stringify(cache)));

    // Name the field of each listed repository once, then group the names again.
    const li = data.fields.indexOf('language');
    const unlabeled = data.repos.filter((r) => (r[di] || '') && (cats.labels[r[0]]?.s !== r[di] || cats.labels[r[0]]?.v !== LABEL_V || oddField(cats.labels[r[0]].k, r[0], r[di])
      || (cats.labels[r[0]].k === NO_FIELD && MEDIA_WORDS.test(`${r[0]} ${r[di]}`))));
    let labeled = 0, labelLeft = 0, labelErrors = 0;
    for (const r of unlabeled) {
      if (broken || Date.now() - t0 > MAX_MS) { labelLeft++; continue; }
      try {
        const k = await askField(r[0], r[di], r[li]);
        labelErrors = 0;
        if (k) { cats.labels[r[0]] = { s: r[di], k, v: LABEL_V, u: data.date }; labeled++; } else { delete cats.labels[r[0]]; labelLeft++; }
      } catch (e) {
        console.log(`  ${r[0]}: ${e.message}`);
        labelLeft++;
        if (++labelErrors >= 5) { console.log('the model is not answering; stopping'); broken = true; }
      }
    }
    console.log(`named the field of ${labeled} repositories, left for next run ${labelLeft}`);
    if (!broken) Object.assign(cats, await makeGroups(data.repos.map((r) => (cats.labels[r[0]]?.s === (r[di] || '') && cats.labels[r[0]].v === LABEL_V ? cats.labels[r[0]].k : null)), cats.ko, () => Date.now() - t0 > MAX_MS));
    if (groupLeft) console.log(`time is up: ${groupLeft} field names left for next run`);
    // Like translations, forget a field 30 days after its repository left the lists.
    for (const r of data.repos) if (cats.labels[r[0]]) cats.labels[r[0]].u = data.date;
    for (const k of Object.keys(cats.labels)) if (today - (Date.parse(cats.labels[k].u) || today) > 30 * 86400000) delete cats.labels[k];
    await writeFile(join(OUT_DIR, 'categories.json.gz'), gzipSync(JSON.stringify(cats)));
    // A broken model server should not start run after run: report nothing left.
    // A follow-up run only when this one got somewhere, so ones that keep failing
    // do not start run after run; the daily schedule still tries them again.
    await writeFile(join(OUT_DIR, 'translate-left.txt'), String(broken || done + kept + labeled === 0 ? 0 : left + labelLeft + groupLeft));
  }

  const n = apply(data, cache, cats);
  await mkdir(OUT_DIR, { recursive: true });
  await writeFile(join(OUT_DIR, 'trending-latest.json.gz'), gzipSync(JSON.stringify(data)));
  console.log(`app file: ${n} of ${data.repos.length} descriptions in Korean`);
}

main().catch((e) => { console.error(e); process.exit(1); });

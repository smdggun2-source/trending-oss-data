// translate.mjs from start to end with a fake model: what is asked, what is kept,
// and what counts as left for the next run (which starts another run).
import { writeFileSync, readFileSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
const HERE = dirname(fileURLToPath(import.meta.url));
let bad = 0; const ok = (c, m, x = '') => { console.log((c ? 'PASS ' : 'FAIL ') + m + (c ? '' : '  ' + JSON.stringify(x))); if (!c) bad++; };
const gz = (f, x) => writeFileSync(f, gzipSync(JSON.stringify(x)));
const un = (f) => JSON.parse(gunzipSync(readFileSync(f)));
let k = 0;
// repos: { name: description }; cache: translations kept from before
function run(repos, answers = [], cache = null, { cats = null, date = '2026-12-22' } = {}) {
  const W = join(tmpdir(), 'toss-test', 'translate-' + ++k); rmSync(W, { recursive: true, force: true }); mkdirSync(join(W, 'in'), { recursive: true });
  gz(join(W, 'in/trending-latest.json.gz'), { date, fields: ['full_name', 'description', 'language'], repos: Object.entries(repos).map(([n, d]) => [n, d, 'JS']) });
  if (cache) gz(join(W, 'in/translations.json.gz'), cache);
  if (cats) gz(join(W, 'in/categories.json.gz'), cats);
  writeFileSync(join(W, 'answers.json'), JSON.stringify(answers)); writeFileSync(join(W, 'asked.txt'), '');
  const p = spawnSync(process.execPath, ['--import', pathToFileURL(join(HERE, 'fake-ollama.mjs')).href, join(HERE, '..', 'src', 'translate.mjs')], {
    cwd: W, encoding: 'utf8', timeout: 60000, env: { ...process.env, TRENDING: 'in/trending-latest.json.gz', KO_IN: 'in/translations.json.gz', CAT_IN: 'in/categories.json.gz', OUT_DIR: 'out', OLLAMA: 'http://127.0.0.1:11434' } });
  if (p.status !== 0) { ok(false, `run ${k} ended well`, p.stderr.slice(0, 400)); process.exit(1); }
  const app = un(join(W, 'out/trending-latest.json.gz')), i = (f) => app.fields.indexOf(f);
  const asked = readFileSync(join(W, 'asked.txt'), 'utf8').split('\n').filter(Boolean);
  return { log: p.stdout, left: +readFileSync(join(W, 'out/translate-left.txt'), 'utf8'), cache: un(join(W, 'out/translations.json.gz')), cats: un(join(W, 'out/categories.json.gz')),
    asked: asked.filter((x) => x[0] === 'T').map((x) => x.slice(2)), named: asked.filter((x) => x[0] === 'L').length,
    ko: Object.fromEntries(app.repos.map((r) => [r[0], r[i('desc_ko')]])), cat: Object.fromEntries(app.repos.map((r) => [r[0], r[i('cat')]])) };
}
let r = run({ 'a/en': 'A fast web server', 'a/ko': '빠른 웹 서버예요', 'a/none': '' }, [['T', 'fast web', '빠른 웹 서버입니다.']]);
ok(r.ko['a/en'] === '빠른 웹 서버입니다.' && r.asked.length === 1, 'an English description is translated', r.ko);
ok(r.ko['a/ko'] === '빠른 웹 서버예요', 'a Korean one is kept and not asked about');
ok(r.ko['a/none'] === null && r.cat['a/none'] === null, 'no description: no translation, no category');
ok(r.left === 0, 'all done: nothing left', r.left);
let again = run({ 'a/en': 'A fast web server', 'a/ko': '빠른 웹 서버예요' }, [], r.cache, { cats: r.cats });
ok(again.asked.length === 0 && again.named === 0 && again.ko['a/en'] === '빠른 웹 서버입니다.', 'next run: nothing is asked again', again.asked);
again = run({ 'a/en': 'A slow web server' }, [['T', 'slow web', '느린 웹 서버입니다.']], r.cache, { cats: r.cats });
ok(again.ko['a/en'] === '느린 웹 서버입니다.', 'the description changed: translated again');

// Not usable answers: three tries, then the original stays.
const useless = [['T', 'odd one', 'still English']];
r = run({ 'b/odd': 'An odd one', 'b/good': 'A good one' }, useless);
ok(r.ko['b/odd'] === null && r.left === 1, 'not usable (1st): not shown, left for the next run', [r.ko, r.left]);
r = run({ 'b/odd': 'An odd one' }, useless, r.cache, { cats: r.cats });
ok(r.left === 0 && r.cache['b/odd'].f === 2, '2nd, and nothing else got done: no new run is started for it', [r.left, r.cache['b/odd']]);
r = run({ 'b/odd': 'An odd one', 'b/new': 'A new one' }, useless, r.cache, { cats: r.cats });
ok(r.ko['b/odd'] === 'An odd one' && /left for next run 0/.test(r.log) && r.left === 0, 'L01: 3rd: the original is kept and it does not count as left', [r.ko, r.left, r.log.slice(0, 300)]);
r = run({ 'b/odd': 'An odd one' }, useless, r.cache, { cats: r.cats });
ok(r.asked.length === 0, 'after that it is not asked about again', r.asked);

// Some Hangul in a mostly English text, and the model gives it back unchanged.
const mixed = 'OpenChat client for desktop users 한국어';
r = run({ 'c/mix': mixed }, [['T', 'OpenChat', mixed]], { 'c/mix': { s: mixed, t: mixed } });
ok(r.asked.length === 1, 'L02: kept by the old rule: asked about once more');
r = run({ 'c/mix': mixed }, [['T', 'OpenChat', mixed]], r.cache, { cats: r.cats });
ok(r.asked.length === 0 && r.ko['c/mix'] === mixed, 'L02: the same answer again is final: not asked every run', r.asked);
r = run({ 'c/names': 'React · Vue' }, [['T', 'React', 'React, Vue']]);
ok(r.ko['c/names'] === 'React · Vue' && r.left === 0, 'only names: kept as it is');
r = run({ 'c/two': 'One short line' }, [['T', 'short line', '짧은 한 줄입니다.\n\n지어낸 두 번째 문단입니다.']]);
ok(r.ko['c/two'] === '짧은 한 줄입니다.', 'one paragraph in, one out', r.ko);
r = run({ 'c/long': 'Tiny' }, [['T', 'Tiny', '가'.repeat(200)]]);
ok(r.ko['c/long'] === null, 'far longer than the original: not used');

// Blanks to fill in instead of a translation.
const blank = '이 프로젝트는 [Project Name]입니다. [Link]를 참조하십시오.';
r = run({ 'p/one': 'Best practices for agents' }, [['T', 'square brackets', '에이전트를 위한 모범 사례예요.'], ['T', 'practices', blank]]);
ok(r.ko['p/one'] === '에이전트를 위한 모범 사례예요.' && r.asked.length === 2, 'blanks to fill in: asked once more, the good answer is used', r.ko);
r = run({ 'p/one': 'Best practices for agents' }, [['T', 'practices', blank]]);
ok(r.ko['p/one'] === null && r.cache['p/one'].f === 1, 'blanks again: not shown, counts as one try', [r.ko, r.cache]);
r = run({ 'p/old': 'Best practices for agents', 'p/two': 'Tools', 'p/src': 'Uses [3,null,4] as fallback', 'p/note': 'Lists [NOTE: closed]' }, [['T', 'practices', '모범 사례예요.'], ['T', 'Tools', '도구예요.']],
  { 'p/old': { s: 'Best practices for agents', t: blank }, 'p/two': { s: 'Tools', t: '도구입니다.\n\n지어낸 문단입니다.' }, 'p/src': { s: 'Uses [3,null,4] as fallback', t: '[3,null,4]를 씁니다.' }, 'p/note': { s: 'Lists [NOTE: closed]', t: '목록 [참고: 닫힘]' } });
ok(r.ko['p/old'] === '모범 사례예요.' && r.ko['p/two'] === '도구예요.' && r.asked.length === 2, 'kept from before with blanks or made-up paragraphs: translated again', [r.ko, r.asked]);
ok(r.ko['p/src'] === '[3,null,4]를 씁니다.' && r.ko['p/note'] === '목록 [참고: 닫힘]', 'brackets that the source has are left alone', r.ko);
r = run({ 'z/a': '现代任务管理器', 'z/b': '支持简中' }, [['T', '任务管理器', '현대 任务管理器는 좋아요.'], ['T', '简中', '한국어(간체/번체)를 지원해요.']]);
ok(r.ko['z/a'] === '현대 작업 관리자는 좋아요.' && r.ko['z/b'] === '중국어(간체/번체)를 지원해요.', 'Chinese words left as they were, and Chinese called Korean, are put right', r.ko);

const intro = '이 소프트웨어 프로젝트는 다음과 같습니다.';
r = run({ 'p/intro': 'Eyes for your agent' }, [['T', 'square brackets', '에이전트에게 눈을 달아 줘요.'], ['T', 'Eyes', intro + '\n\n[Project Name]입니다.']], { 'p/intro': { s: 'Eyes for your agent', t: intro } });
ok(r.ko['p/intro'] === '에이전트에게 눈을 달아 줘요.' && r.asked.length === 2, 'only an opening line: not a translation, also when kept from before', [r.ko, r.asked]);
r = run({ 'p/more': 'Agent memory' }, [['T', 'memory', '에이전트 메모리예요.\n\n[link to project]']]);
ok(r.ko['p/more'] === '에이전트 메모리예요.' && r.asked.length === 1, 'a good first paragraph is kept, the made-up rest is cut', [r.ko, r.asked]);

// Words the model gets wrong, put right only when the original has the English word.
r = run({ 't/red': 'Autonomous agent for Red Team', 't/h': 'An agent harness', 't/cc': 'Use Claude Code and Codex', 't/bee': 'Honey shop software', 't/cloud': 'Write cloud code fast' },
  [['T', 'Red Team', '적팀을 위한 자율 에이전트입니다.'], ['T', 'agent harness', '에이전트 하우징을 제공합니다.'], ['T', 'Claude Code', '클라우드 코드, 코덱스를 씁니다.'], ['T', 'Honey', '허니 가게 프로그램입니다.'], ['T', 'cloud code', '클라우드 코드를 빠르게 씁니다.']]);
ok(r.ko['t/red'] === '레드팀을 위한 자율 에이전트입니다.', 'red team: 레드팀, not 적팀', r.ko);
ok(r.ko['t/h'] === '에이전트 실행 도구를 제공합니다.', 'harness: 실행 도구, with the right ending', r.ko);
ok(r.ko['t/cc'] === 'Claude Code, Codex를 씁니다.', 'product names in their own letters', r.ko);
ok(r.ko['t/bee'] === '허니 가게 프로그램입니다.' && r.ko['t/cloud'] === '클라우드 코드를 빠르게 씁니다.', 'the same Korean words elsewhere are left alone', r.ko);
r = run({ 't/pot': 'A honeypot test harness', 't/both': 'Claude Code and cloud code' }, [['T', 'honeypot', '허니팟 테스트 하네스'], ['T', 'cloud code', '클로드 코드와 클라우드 코드']]);
ok(r.ko['t/pot'] === '허니팟 테스트 실행 도구' && r.ko['t/both'] === 'Claude Code와 클라우드 코드', 'a honeypot and cloud code keep their own words', r.ko);
r = run({ 't/twice': 'Studio with Claude Code', 't/org': 'Red team and organized teams' }, [['T', 'Studio', '클라우드 코드(Claude Code)로 만든 스튜디오입니다.'], ['T', 'organized', '적팀과 조직적 팀입니다.']]);
ok(r.ko['t/twice'] === 'Claude Code로 만든 스튜디오입니다.' && r.ko['t/org'] === '레드팀과 조직적 팀입니다.', 'no name twice in a row; not inside another word', r.ko);
r = run({ 't/red': 'Agent for Red Team' }, [], { 't/red': { s: 'Agent for Red Team', t: '적팀용 에이전트입니다.' } });
ok(r.ko['t/red'] === '레드팀용 에이전트입니다.' && r.asked.length === 0, 'ones translated before are put right without asking the model again', r.ko);

// The model server is broken: stop early, start no run after run.
const lots = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`d/${i}`, `Broken text ${i}`]));
r = run(lots, [['T', 'Broken', null], ['L', 'Broken', null]]);
ok(r.asked.length === 5 && r.left === 0 && !Object.values(r.ko).some(Boolean), 'server broken: stops after 5, nothing left to start for', [r.asked.length, r.left]);
ok(!Object.values(r.cache).some((c) => c.f), 'and no try is counted against a description', r.cache);

// Categories.
const web = Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`e/w${i}`, `Site ${i}`]));
r = run({ ...web, 'e/g': 'Chess board' }, [['L', 'Chess', 'game']]);
ok(r.cat['e/w0'] === '웹' && r.cat['e/g'] === '기타', 'a field with 3 or more has its own group, a single one goes to 기타', r.cat);
// A tool called a game with no word about games in it is asked about once more.
const odd = { 'g/tool': 'Theme gallery for an editor', 'g/real': 'Emulator for Nintendo', 'g/stay': 'Funny little board' };
r = run({ ...web, ...odd }, [['L', 'not a game', 'web'], ['L', 'gallery', 'game'], ['L', 'Nintendo', 'game']]);
ok(r.cat['g/tool'] === '웹' && r.cat['g/real'] === '기타', 'an odd game is asked about again, a real one stays a game', [r.cat, r.asked]);
r = run({ ...web, ...odd }, [['L', 'gallery', 'game'], ['L', 'Nintendo', 'game']]);
ok(r.cat['g/tool'] === '기타', 'still called a game: no field, 기타', r.cat);
// The same for photos and videos.
r = run({ ...web, 'm/driver': 'Kernel driver for graphics cards', 'm/edit': 'A photo editor' }, [['L', 'not about photos', 'web'], ['L', 'Kernel driver', 'graphics processing'], ['L', 'photo editor', 'image processing']]);
ok(r.cat['m/driver'] === '웹' && r.cats.labels['m/edit'].k === 'image processing', 'a driver called graphics is asked about again, a photo editor is not', [r.cat, r.cats.labels]);
r = run({ 'm/1': 'Music player', 'm/2': 'Voice changer', 'm/3': 'Whole songs' }, [['L', 'Music', 'music application'], ['L', 'Voice', 'audio processing'], ['L', 'songs', 'audio processing']]);
ok(Object.values(r.cat).every((c) => c === '사진·영상·음악'), 'music and sound belong with photos and videos, and the name says so', r.cat);
r = run({ 'm/cut': 'The open-source CapCut alternative' }, [['L', 'CapCut', 'video editing']], null, { cats: { labels: { 'm/cut': { s: 'The open-source CapCut alternative', k: 'unclear', v: 2 } }, groups: {} } });
ok(r.cats.labels['m/cut'].k === 'video editing', 'left without a field though its words are about videos: asked again', r.cats.labels);
r = run({ 'f/now': 'Here now' }, [], { 'f/old': { s: 'x', t: '옛 글', u: '2026-11-01' }, 'f/recent': { s: 'x', t: '요즘 글', u: '2026-12-10' } });
ok(!r.cache['f/old'] && !!r.cache['f/recent'], 'forgotten 30 days after leaving the lists, not before', Object.keys(r.cache));
console.log(bad ? `${bad} FAILED` : 'all passed'); process.exit(bad ? 1 : 0);

// Fake translation model for translate.test.mjs: answers.json holds [text in the
// question, answer] pairs; an answer of null means the server fails. Questions are noted.
import { readFileSync, appendFileSync } from 'node:fs';
const answers = JSON.parse(readFileSync('answers.json', 'utf8'));
globalThis.fetch = async (url, opt) => {
  if (!String(url).startsWith('http://127.0.0.1:11434/')) throw new Error('not the model: ' + url);
  const q = JSON.parse(opt.body).messages[0].content;
  const kind = q.startsWith('Translate this software project') ? 'T' : q.startsWith('Read this') ? 'L' : 'G';
  appendFileSync('asked.txt', `${kind} ${q.split('\n').pop()}\n`);
  const hit = answers.find(([k, text]) => k === kind && q.includes(text));
  if (hit && hit[2] === null) return new Response('broken', { status: 500 });
  return new Response(JSON.stringify({ message: { content: hit ? hit[2] : kind === 'L' ? 'web' : '번역한 글이에요.' } }));
};

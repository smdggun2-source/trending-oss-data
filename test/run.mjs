// npm test: every test file in its own process. No test reaches GitHub (fake answers only).
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = dirname(fileURLToPath(import.meta.url));
const files = readdirSync(HERE).filter((f) => f.endsWith('.test.mjs')).sort();
let failed = 0;
for (const f of files) {
  const r = spawnSync(process.execPath, [join(HERE, f)], { encoding: 'utf8', timeout: 300000 });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  const pass = (out.match(/^PASS /gm) || []).length, fail = (out.match(/^FAIL /gm) || []).length;
  const ok = r.status === 0 && fail === 0 && pass > 0;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${f.padEnd(28)} ${pass} passed${fail ? `, ${fail} failed` : ''}`);
  if (!ok) { failed++; console.log(out.split('\n').filter((l) => !l.startsWith('PASS ')).map((l) => '     ' + l).join('\n')); }
}
console.log(failed ? `\n${failed} of ${files.length} test files failed` : `\nall ${files.length} test files passed`);
process.exit(failed ? 1 : 0);

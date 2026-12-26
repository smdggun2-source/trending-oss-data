// H10: a published file that exists but cannot be downloaded is never replaced
// (put_asset stops); a file not there yet is simply uploaded. Fake "gh" only.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
globalThis.fetch = async (u) => { throw new Error(`internet blocked in tests: ${u}`); };
let bad = 0; const ok = (c, m, x = '') => { console.log((c ? 'PASS ' : 'FAIL ') + m + (c ? '' : '  ' + x)); if (!c) bad++; };
const out = spawnSync('bash', [fileURLToPath(new URL('./assets-cases.sh', import.meta.url))], { encoding: 'utf8' }).stdout || '';
const line = (c) => out.split('\n').find((l) => l.startsWith(`CASE ${c} ->`)) || '';
ok(/-> ok \| upload data-prev\.json\.gz upload data\.json\.gz/.test(line('has-file')), 'file there and read: a copy kept first, then replaced', line('has-file'));
ok(/-> stopped \| $/.test(line('has-file,download-fail').trimEnd() + ' '), 'H10: file there but download failed -> stopped, nothing uploaded', line('has-file,download-fail'));
ok(/-> stopped \| $/.test(line('view-fail').trimEnd() + ' '), 'H10: release could not be read -> stopped, nothing uploaded', line('view-fail'));
ok(/-> ok \| upload data\.json\.gz/.test(line('new-file')) && !/prev/.test(line('new-file')), 'file not there yet -> uploaded (first run)', line('new-file'));
ok(/-> ok now \| *$/.test(line('read-gone-2')), 'a file being replaced by its own workflow: looked at again, the new one is read', line('read-gone-2'));
ok(/-> ok older \| *$/.test(line('read-gone-99')), 'it stays away: the copy is read, and nothing is put back over it', line('read-gone-99'));
console.log(bad ? `${bad} FAILED` : 'all passed');
process.exit(bad ? 1 : 0);

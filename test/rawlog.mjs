// Unreadable punch lines are skipped (never a 500 that would block the device); the files raw log keeps templates but not empty polls.
//   node test/rawlog.mjs        (files backend: it reads data/raw.jsonl and data/punches.jsonl directly)
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, cpSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { redactTemplates, splitAttlogLine } from '../storage/common.js';

const ROOT = resolve(import.meta.dirname, '..');
const PORT = 19000 + Math.floor(Math.random() * 1000), API = PORT + 1, BASE = `http://127.0.0.1:${PORT}`, PASS = 'test-password-123456';
const SN = 'TBS2262800817';
let fails = 0, child, work;
const ok = (c, m) => { console.log(`  ${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) fails++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const post = (table, body) => fetch(`${BASE}/iclock/cdata.aspx?SN=${SN}&table=${table}`, { method: 'POST', body });
const raw = () => (existsSync(join(work, 'data', 'raw.jsonl')) ? readFileSync(join(work, 'data', 'raw.jsonl'), 'utf8') : '');
const punches = () => (existsSync(join(work, 'data', 'punches.jsonl')) ? readFileSync(join(work, 'data', 'punches.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse) : []);
async function start(env = {}) {
  work = mkdtempSync(join(tmpdir(), 'essl-raw-'));
  cpSync(join(ROOT, 'config.json'), join(work, 'config.json'));
  child = spawn('node', [join(ROOT, 'server.js')], { cwd: work, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, STORAGE: 'files', PORT: String(PORT), API_PORT: String(API), API_PASSWORD: PASS, DATA_DIR: join(work, 'data'), ...env } });
  let out = ''; child.stdout.on('data', d => out += d); child.stderr.on('data', d => out += d);
  for (let i = 0; i < 60; i++) { try { if ((await fetch(`${BASE}/iclock/ping`)).ok) return () => out; } catch {} await sleep(250); }
  throw new Error('receiver did not start:\n' + out);
}
const stop = async () => { child?.kill('SIGTERM'); await sleep(300); rmSync(work, { recursive: true, force: true }); };

console.log('line check');
ok(splitAttlogLine('1\t2026-11-27 10:00:00\t255\t15\t0\t0\t\t') !== null, 'a real device line is read');
ok(splitAttlogLine('garbage line') === null && splitAttlogLine('5\t\t255\t15') === null && splitAttlogLine('5\t2026-13-01 10:00:00\t255') === null, 'no time, an empty time or an impossible date: not a punch');
ok(redactTemplates('FP PIN=5\tFID=0\tSize=4\tValid=1\tTMP=QUJDRA==') === 'FP PIN=5\tFID=0\tSize=4\tValid=1\tTMP=<redacted>', 'database backends\' logs redact older fingerprint lines (TMP=) too');

let log = await start();
console.log('an unreadable line does not block the device');
const r = await post('ATTLOG', 'garbage line\n7\t2026-11-27 10:00:00\t255\t15\t0\t0\t\n7\t\t255\t15\n');
ok(r.status === 200 && (await r.text()).startsWith('OK'), 'answered 200 OK, so the device moves on instead of re-sending forever');
ok(punches().filter(p => p.pin === '7').length === 1, 'the good punch in the same upload is stored');
ok(/SKIPPED unreadable ATTLOG line/.test(log()), 'the skipped lines are logged');
ok(raw().includes('garbage line'), 'the unreadable line is still in the raw log');

console.log('raw log');
await post('BIODATA', 'BIODATA Pin=9\tNo=0\tIndex=0\tValid=1\tDuress=0\tType=9\tMajorVer=36\tMinorVer=1\tFormat=0\tTmp=U0VDUkVURkFDRQ==\n');
await post('OPERLOG', 'FP PIN=9\tFID=1\tSize=4\tValid=1\tTMP=U0VDUkVURklOR0VS\n');
ok(raw().includes('U0VDUkVURkFDRQ') && raw().includes('U0VDUkVURklOR0VS'), 'files backend: the raw log keeps face and fingerprint templates whole');
ok(readFileSync(join(work, 'data', 'templates.json'), 'utf8').includes('U0VDUkVURkFDRQ'), '... and the template is stored as usual');
const before = raw().split('\n').filter(Boolean).length;
await fetch(`${BASE}/iclock/getrequest.aspx?SN=${SN}`);
ok(raw().split('\n').filter(Boolean).length === before, 'an empty command poll is not written to the raw log');
const h = await (await fetch(`http://127.0.0.1:${API}/api/health`, { headers: { Authorization: `Bearer ${PASS}` } })).json();
ok(h.deviceUtcOffset === '+05:30', '/api/health reports the device time zone');
await stop();

log = await start({ RAW_LOG_POLLS: '1' });
await fetch(`${BASE}/iclock/getrequest.aspx?SN=${SN}`);
ok(raw().includes('getrequest'), 'RAW_LOG_POLLS=1 writes the polls');
await stop();

console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); process.exit(fails ? 1 : 0);

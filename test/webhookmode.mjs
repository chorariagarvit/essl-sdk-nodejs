// WEBHOOK=yes: webhook-only mode. No database, no files: everything goes to the HRMS through the webhook.
//   node test/webhookmode.mjs        (independent of STORAGE: the mode ignores it)
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, cpSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { verify } from '../webhook.js';

const ROOT = resolve(import.meta.dirname, '..');
const IN = 'TBS2262800817', OUT = 'TBS2262800809', SECRET = 'webhook-secret-0123456789abcdef', PASS = 'test-password-0123456789-abcdef';
let fails = 0, base = 26000 + Math.floor(Math.random() * 400);
const ok = (c, m) => { console.log(`  ${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) fails++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 12000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(150); } return null; };

// the stand-in HRMS
const seen = []; let failFirst = 0; const mockPort = base++;
const mock = http.createServer((req, rsp) => { const c = []; req.on('data', d => c.push(d)); req.on('end', () => {
  const body = Buffer.concat(c).toString(); let status = 200; if (failFirst > 0) { failFirst--; status = 500; }
  let json = null; try { json = JSON.parse(body); } catch {} seen.push({ json, body, status, headers: req.headers, goodSig: verify(SECRET, req.headers['x-essl-signature'], body) });
  rsp.writeHead(status); rsp.end('ok'); }); }).listen(mockPort, '127.0.0.1');
const of = t => seen.filter(s => s.json?.type === t);

const DATA = mkdtempSync(join(tmpdir(), 'essl-wm-data-'));           // must stay EMPTY: nothing may be stored
async function boot(env = {}) {
  const work = mkdtempSync(join(tmpdir(), 'essl-wm-')); cpSync(join(ROOT, 'config.json'), join(work, 'config.json'));
  const PORT = base++, API = base++ + 300;
  const child = spawn('node', [join(ROOT, 'server.js')], { cwd: work, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, WEBHOOK: 'yes', STORAGE: 'postgres', DATABASE_URL: 'postgres://nobody:nothing@127.0.0.1:1/nowhere', DATA_DIR: DATA,   // a database that cannot be reached, on purpose
      PORT: String(PORT), API_PORT: String(API), API_PASSWORD: PASS, API_HOST: '127.0.0.1', DIRECTION_REFRESH_SECONDS: '1',
      WEBHOOK_URL: `http://127.0.0.1:${mockPort}/hook`, WEBHOOK_SECRET: SECRET, WEBHOOK_POLL_SECONDS: '0.3', WEBHOOK_BACKOFF_SECONDS: '1,1,1', ...env } });
  let out = ''; child.stdout.on('data', d => out += d); child.stderr.on('data', d => out += d);
  const exited = new Promise(res => child.on('exit', code => res(code)));
  const up = async () => { for (let i = 0; i < 40; i++) { try { if ((await fetch(`http://127.0.0.1:${API}/api/devices`)).status === 401) return true; } catch {} if (child.exitCode != null) return false; await sleep(250); } return false; };
  const dev = (p, sn) => fetch(`http://127.0.0.1:${PORT}/iclock/${p}${p.includes('?') ? '&' : '?'}SN=${sn}`).then(r => r.text());
  const post = (sn, table, body) => fetch(`http://127.0.0.1:${PORT}/iclock/cdata.aspx?SN=${sn}&table=${table}`, { method: 'POST', body });
  const result = (sn, id, code) => fetch(`http://127.0.0.1:${PORT}/iclock/devicecmd.aspx?SN=${sn}`, { method: 'POST', body: `ID=${id}&Return=${code}&CMD=DATA\n` });
  const api = async (method, path, body) => { const r = await fetch(`http://127.0.0.1:${API}${path}`, { method, headers: { Authorization: `Bearer ${PASS}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }); const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {} return { status: r.status, json, text }; };
  return { PORT, up, exited, dev, post, result, api, log: () => out, stop: async () => { child.kill('SIGTERM'); await sleep(400); rmSync(work, { recursive: true, force: true }); } };
}
const USER = (pin, name, card = '') => `USER PIN=${pin}\tName=${name}\tPri=0\tPasswd=\tCard=${card}\tGrp=1\tTZ=0000000100000000\tVerify=-1\tViceCard=\tExpires=0\tStartDatetime=0\tEndDatetime=0\n`;
const BIO = (pin, tmp) => `BIODATA Pin=${pin}\tNo=0\tIndex=0\tValid=1\tDuress=0\tType=9\tMajorVer=36\tMinorVer=1\tFormat=0\tTmp=${tmp}\n`;
const att = (pin, time) => `${pin}\t${time}\t255\t15\t0\t0\t0\t0\t0\t0\t\n`;
const cmds = t => t.split('\n').filter(l => /^C:\d+:/.test(l));
const cli = (args, env = {}) => spawnSync('node', args, { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 20000 });

console.log('\n=== webhook-only mode (WEBHOOK=yes) ===\n\nstarting up');
let bad = await boot({ WEBHOOK_URL: '' });
ok(!(await bad.up()) && (await bad.exited) === 1 && /WEBHOOK=yes needs a working webhook/.test(bad.log()), 'WEBHOOK=yes without a webhook URL refuses to start, and says why');
bad = await boot({ WEBHOOK_SECRET: 'short' });
ok(!(await bad.up()) && (await bad.exited) === 1, '... also with a short secret');
bad = await boot({ WEBHOOK: 'banana' });
ok(!(await bad.up()) && (await bad.exited) === 1 && /WEBHOOK must be yes or no/.test(bad.log()), 'WEBHOOK=banana is refused: it must be yes or no');

let r = await boot();
ok(await r.up(), 'it starts although STORAGE=postgres points at a database that does not exist (no database is touched)');
ok(/webhook-only mode: no database/.test(r.log()) && /STORAGE=postgres is ignored/.test(r.log()), 'the log says so');
ok((await (await fetch(`http://127.0.0.1:${r.PORT}/health`)).text()) === '{"status":"ok"}', '/health is ok');
const h = await r.api('GET', '/api/health');
ok(h.json.storage.backend === 'memory' && /webhook-only/.test(h.json.mode), '/api/health reports the memory backend and the mode');

console.log('\nwarm-up: the receiver rebuilds what a restart forgot');
const warmPoll = cmds(await r.dev('getrequest.aspx', IN));
ok(['DATA QUERY USERINFO', 'DATA QUERY BIODATA Type=9', 'DATA QUERY BIODATA Type=1'].every(c => warmPoll.some(l => l.endsWith(':' + c))), 'a device that connects is asked once for its users, faces and fingerprints');
for (const l of warmPoll) await r.result(IN, /^C:(\d+)/.exec(l)[1], 0);
await r.post(IN, 'OPERLOG', USER(1, 'One') + USER(2, 'Two', '5544332')); await r.post(IN, 'BIODATA', BIO(1, 'RkFDRTE=')); await sleep(1200);
ok(of('user.created').length === 0 && of('biometric.enrolled').length === 0, 'the re-load sends no user or face events (they are not new)');
const users = await r.api('GET', '/api/users');
ok(users.json.users.map(u => u.pin).join() === '1,2', 'the users are held in memory and the API lists them');
ok(cmds(await r.dev('getrequest.aspx', IN)).length === 0, 'the warm-up is not repeated');

console.log('\npunches go to the HRMS and nowhere else');
await r.post(IN, 'ATTLOG', att(1, '2026-11-27 10:00:00'));
const p1 = await until(() => of('punch.created')[0]);
ok(p1?.goodSig && p1.json.data.punch.employeePin === '1' && p1.json.data.punch.direction === 'IN' && p1.json.data.punch.timeUtc === '2026-11-27T04:30:00Z', 'a counted punch arrives at the HRMS, signed');
await r.post(IN, 'ATTLOG', att(1, '2026-11-27 10:00:20')); await r.post(IN, 'ATTLOG', att(1, '2026-11-27 10:00:00')); await sleep(1500);
ok(of('punch.created').length === 1, 'a repeat within 60 s and an exact resend are still filtered (the duplicate memory is in the process)');
ok(readdirSync(DATA).length === 0, 'nothing was written to the data folder');

console.log('\nthe relay and the API still work, from memory');
const outPoll = cmds(await r.dev('getrequest.aspx', OUT)).concat(cmds(await r.dev('getrequest.aspx', OUT)));
await r.post(IN, 'OPERLOG', USER(1, 'One')); await r.post(IN, 'BIODATA', BIO(1, 'RkFDRTE=')); await sleep(500);
const relayed = outPoll.concat(cmds(await r.dev('getrequest.aspx', OUT)));          // the copy is queued when the device first connects, or when the user is uploaded
ok(relayed.some(l => /DATA UPDATE USERINFO PIN=1\t/.test(l)) && relayed.some(l => /DATA UPDATE BIODATA Pin=1\t/.test(l)), 'a user and face are copied to the other device');
const add = await r.api('POST', '/api/users', { pin: '9', name: 'Api Person', devices: [IN], reference: 'req-9' });
const polled = cmds(await r.dev('getrequest.aspx', IN));
const id = /^C:(\d+):DATA UPDATE USERINFO PIN=9/.exec(polled.find(l => /PIN=9\t/.test(l)) ?? '')?.[1];
ok(add.status === 202 && !!id, 'an API add is queued in memory and the device collects it');
await r.result(IN, id, 0);
const cc = await until(() => of('command.completed').find(e => e.json.data.command.reference === 'req-9'));
ok(cc?.goodSig && cc.json.data.command.status === 'done', 'its result reaches the HRMS as command.completed with your reference');
const sy = await (async () => { const stop = { v: false }; (async () => { while (!stop.v) { for (const l of cmds(await r.dev('getrequest.aspx', IN).catch(() => ''))) { const [, i, c] = /^C:(\d+):(.*)$/.exec(l); if (c === 'DATA QUERY USERINFO') await r.post(IN, 'OPERLOG', USER(1, 'One') + USER(2, 'Two')); else if (c === 'DATA QUERY BIODATA Type=9') await r.post(IN, 'BIODATA', BIO(1, 'RkFDRTE=')); await r.result(IN, i, 0); } await sleep(200); } })(); const x = await r.api('POST', `/api/devices/${IN}/sync`, { types: [9] }); stop.v = true; return x; })();
ok(sy.status === 200 && sy.json.complete && sy.json.summary.faces === 1, 'the sync call works too');

console.log('\ndelivery without a database');
failFirst = 2; const n0 = of('punch.created').length;
await r.post(IN, 'ATTLOG', att(2, '2026-11-27 11:00:00'));
await until(() => of('punch.created').filter(e => e.json.data.punch.employeePin === '2').length >= 3, 15000);
const mine = of('punch.created').filter(e => e.json.data.punch.employeePin === '2');
ok(mine.map(e => e.status).join() === '500,500,200' && new Set(mine.map(e => e.json.id)).size === 1, 'an event is retried from memory until the HRMS accepts it (500, 500, then 200)');
ok(readdirSync(DATA).length === 0, 'still nothing on disk');

console.log('\nthe command-line tools have nothing to work on');
const t = cli(['set-device.js', '--list'], { WEBHOOK: 'yes' });
ok(t.status === 1 && /WEBHOOK=yes keeps no data/.test(t.stderr), 'set-device.js says to use the API instead and exits');
ok(cli(['migrate.js', '--dry'], { WEBHOOK: 'yes', STORAGE: 'postgres' }).status === 1, 'migrate.js refuses');

console.log('\na restart forgets everything, by design');
await r.stop();
r = await boot();
await r.up();
const after = await r.api('GET', '/api/users');
ok(after.json.users.length === 0 && of('punch.created').length >= 3, 'the new process knows no users; the punches already sent are safe at the HRMS');
ok(cmds(await r.dev('getrequest.aspx', IN)).some(l => /DATA QUERY USERINFO/.test(l)), 'and it asks the device for its users again');
await r.stop();

console.log('\nWEBHOOK=no is the default');
const d = cli(['-e', "import('./storage/common.js').then(m=>{console.log(m.webhookMode(undefined), m.webhookMode('no'), m.webhookMode('NO'), m.webhookMode('yes'), m.webhookMode('Yes'), m.webhookMode('true'))})"], {});
ok(d.stdout.trim() === 'false false false true true true', 'unset, no and NO are off; yes, Yes and true are on');
mock.close(); rmSync(DATA, { recursive: true, force: true });
console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);

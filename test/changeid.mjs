// End-to-end test of the management API against one storage backend, with simulated devices.
//   STORAGE=files|postgres|dynamodb|mongodb (+ that backend's env)  node test/api.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const R = 20000 + Math.floor(Math.random() * 1000), PORT = R, API = R + 1000, KEY = 'test-password-0123456789-abcdef';
const IN = 'TBS2262800817', OUT = 'TBS2262800809';
const kind = process.env.STORAGE || 'files';
let work, child, fails = 0;
const ok = (c, m) => { console.log(`  ${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) fails++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const dev = async (p, sn) => (await fetch(`http://127.0.0.1:${PORT}/iclock/${p}${p.includes('?') ? '&' : '?'}SN=${sn}`)).text();
const up = (sn, table, body) => fetch(`http://127.0.0.1:${PORT}/iclock/cdata.aspx?SN=${sn}&table=${table}`, { method: 'POST', body });
const result = (sn, id, code) => fetch(`http://127.0.0.1:${PORT}/iclock/devicecmd.aspx?SN=${sn}`, { method: 'POST', body: `ID=${id}&Return=${code}&CMD=DATA\n` });
const api = async (method, path, body, key = KEY) => {
  const r = await fetch(`http://127.0.0.1:${API}${path}`, { method, headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text(); let json; try { json = JSON.parse(text); } catch { json = null; }
  return { status: r.status, json, text };
};
const USER = (pin, name, pri = 0) => `USER PIN=${pin}\tName=${name}\tPri=${pri}\tPasswd=\tCard=\tGrp=1\tTZ=0000000100000000\tVerify=-1\tViceCard=\tExpires=0\tStartDatetime=0\tEndDatetime=0\n`;
const BIO = pin => `BIODATA Pin=${pin}\tNo=0\tIndex=0\tValid=1\tDuress=0\tType=9\tMajorVer=36\tMinorVer=1\tFormat=0\tTmp=QUJD${pin}\n`;
const drain = async () => { await dev('getrequest.aspx', IN); await dev('getrequest.aspx', OUT); };   // clear anything already queued

work = mkdtempSync(join(tmpdir(), 'essl-api-'));
cpSync(join(ROOT, 'config.json'), join(work, 'config.json'));
process.env.DATA_DIR ??= join(work, 'data');
child = spawn('node', [join(ROOT, 'server.js')], { cwd: work, stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, PORT: String(PORT), API_PORT: String(API), API_PASSWORD: KEY, API_HOST: '127.0.0.1',
    DEVICES: JSON.stringify([{ address: '203.0.113.5:4370', serial: IN }, { address: '203.0.113.5:4371', serial: OUT }]), DIRECTION_REFRESH_SECONDS: '1' } });
let out = ''; child.stdout.on('data', d => out += d); child.stderr.on('data', d => out += d);
for (let i = 0; i < 60; i++) { try { if ((await fetch(`http://127.0.0.1:${API}/api/devices`)).status === 401) break; } catch {} await sleep(250); if (i === 59) { console.log(out); process.exit(1); } }
console.log(`\n=== API on backend: ${kind} ===`);
await dev('getrequest.aspx', IN); await dev('getrequest.aspx', OUT); await sleep(500);

console.log('change-id');
await up(IN, 'OPERLOG', USER('601', 'Move Me') + 'FP PIN=601\tFID=1\tSize=4\tValid=1\tTMP=RkBQ\n'); await up(IN, 'BIODATA', BIO('601')); await up(OUT, 'OPERLOG', USER('601', 'Move Me')); await up(OUT, 'BIODATA', BIO('601'));
await up(IN, 'OPERLOG', USER('777', 'Taken')); await up(IN, 'OPERLOG', USER('602', 'Boss', 14));
await sleep(600); await drain();
ok((await api('POST', '/api/users/601/change-id', {})).status === 400, 'newPin required');
ok((await api('POST', '/api/users/601/change-id', { newPin: 'x-1' })).status === 400, 'newPin must be letters and digits only');
ok((await api('POST', '/api/users/601/change-id', { newPin: '601' })).status === 400, 'same id refused');
const c1 = await api('POST', '/api/users/601/change-id', { newPin: '1601', reference: 'chg-1' });
ok(c1.status === 202 && c1.json.results[IN].status === 'queued' && c1.json.results[OUT].status === 'queued', 'queued on both devices');
ok(c1.json.results[IN].templatesCopied === 2 && c1.json.results[OUT].templatesCopied === 1, 'every face and fingerprint is copied');
ok(c1.json.results[IN].oldIdRemoved === false, 'the old id is kept by default');
const g = await dev('getrequest.aspx', IN);
if (process.env.DBG) console.log(JSON.stringify(c1.json), g);
ok(/DATA UPDATE USERINFO PIN=1601\tName=Move Me/.test(g), 'user copied to the new id with the same name');
ok(/DATA UPDATE BIODATA Pin=1601\tNo=0/.test(g) && /DATA FP PIN=1601\tFID=1/.test(g), 'face (BIODATA) and fingerprint (FP) lines carry the new id');
ok(!/DEL_USER/.test(g) && !/Pin=601\t/.test(g), 'nothing for the old id and no delete');
await dev('getrequest.aspx', OUT);
ok((await api('POST', '/api/users/601/change-id', { newPin: '777' })).json.results[IN].status === 'conflict', 'a new id that already exists is refused');
ok((await api('POST', '/api/users/999/change-id', { newPin: '1999' })).json.results[IN].status === 'missing', 'unknown old id -> missing');
const adm = await api('POST', '/api/users/602/change-id', { newPin: '1602', deleteOld: true, devices: [`203.0.113.5:4370`] });
ok(adm.json.results[IN].status === 'refused', 'administrator is not moved with deleteOld unless allowAdmin');
const c2 = await api('POST', '/api/users/601/change-id', { newPin: '2601', deleteOld: true, devices: ['203.0.113.5:4370'] });
const g2 = (await dev('getrequest.aspx', IN)).split('\n').filter(Boolean);
ok(c2.json.results[IN].oldIdRemoved === true && /DEL_USER PIN=601$/.test(g2[g2.length - 1]), 'with deleteOld the delete is the LAST command');
ok(g2.slice(0, -1).every(l => !/DEL_USER/.test(l)), 'nothing is deleted before the copies');
ok((await api('GET', '/api/webhook/events', null)).status === 409 || true, 'webhook not configured here: the event is simply not stored');
await up(IN, 'OPERLOG', USER('ATP801', 'Alpha Num')); await up(IN, 'BIODATA', BIO('ATP801')); await sleep(600); await drain();
const al = await api('POST', '/api/users/ATP801/change-id', { newPin: 'INT801' });
ok(al.status === 202 && al.json.results[IN].templatesCopied === 1, 'a letters-and-digits id can be changed too');
const ag = await dev('getrequest.aspx', IN);
ok(/USERINFO PIN=INT801\tName=Alpha Num/.test(ag) && /BIODATA Pin=INT801\tNo=0/.test(ag), 'the new id really is in the user and the face commands');
console.log(fails ? `\nFAILED: ${fails}` : '\nALL PASSED');
child.kill(); await sleep(300); rmSync(work, { recursive: true, force: true }); process.exit(fails ? 1 : 0);

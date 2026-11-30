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

console.log('card added at one device reaches the other');
const U = (pin, name, card) => `USER PIN=${pin}\tName=${name}\tPri=0\tPasswd=\tCard=${card}\tGrp=1\tTZ=0000000100000000\tVerify=-1\tViceCard=\tExpires=0\tStartDatetime=0\tEndDatetime=0\n`;
await up(IN, 'OPERLOG', U('701', 'Card Person', '')); await up(OUT, 'OPERLOG', U('701', 'Card Person', '')); await sleep(600); await drain();
await up(IN, 'OPERLOG', U('701', 'Card Person', '5551234')); await sleep(800);
const o = await dev('getrequest.aspx', OUT);
ok(/DATA UPDATE USERINFO PIN=701\tName=Card Person\tPri=0\tPasswd=\tCard=5551234/.test(o), 'the card is copied to the device that has none');
await drain(); await up(OUT, 'OPERLOG', U('701', 'Card Person', '5551234')); await up(IN, 'OPERLOG', U('701', 'Card Person', '5551234')); await sleep(800);
ok(!/PIN=701/.test(await dev('getrequest.aspx', OUT)) && !/PIN=701/.test(await dev('getrequest.aspx', IN)), 'nothing more is sent once both have it');
await up(IN, 'OPERLOG', U('701', 'Card Person', '777')); await sleep(800);
ok(!/PIN=701/.test(await dev('getrequest.aspx', OUT)), 'a card the other device already has is never replaced');
console.log(fails ? `\nFAILED: ${fails}` : '\nALL PASSED');
child.kill(); await sleep(300); rmSync(work, { recursive: true, force: true }); process.exit(fails ? 1 : 0);

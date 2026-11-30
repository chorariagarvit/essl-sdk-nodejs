// Fingerprints: the older "FP" line format (and the newer BIODATA type 1), copied between devices, returned by sync, triggered by enrollment codes.
//   STORAGE=files|postgres|mysql|dynamodb|mongodb (+ that backend's env)  node test/fingerprint.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const IN = 'TBS2262800817', OUT = 'TBS2262800809', PASS = 'test-password-0123456789-abcdef';
const kind = process.env.STORAGE || 'files';
let fails = 0, base = 25000 + Math.floor(Math.random() * 400);
const ok = (c, m) => { console.log(`  ${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) fails++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
process.env.DATA_DIR ??= join(tmpdir(), 'essl-fp-data-' + process.pid);

async function boot(env = {}) {
  const work = mkdtempSync(join(tmpdir(), 'essl-fp-')); cpSync(join(ROOT, 'config.json'), join(work, 'config.json'));
  const PORT = base++, API = base++ + 300;
  const child = spawn('node', [join(ROOT, 'server.js')], { cwd: work, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(PORT), API_PORT: String(API), API_PASSWORD: PASS, API_HOST: '127.0.0.1', DIRECTION_REFRESH_SECONDS: '1', ...env } });
  let out = ''; child.stdout.on('data', d => out += d); child.stderr.on('data', d => out += d);
  for (let i = 0; ; i++) { try { if ((await fetch(`http://127.0.0.1:${API}/api/devices`)).status === 401) break; } catch {} await sleep(250); if (i > 60) { console.log(out); process.exit(1); } }
  const dev = (p, sn) => fetch(`http://127.0.0.1:${PORT}/iclock/${p}${p.includes('?') ? '&' : '?'}SN=${sn}`).then(r => r.text());
  const post = (sn, table, body) => fetch(`http://127.0.0.1:${PORT}/iclock/cdata.aspx?SN=${sn}&table=${table}`, { method: 'POST', body });
  const result = (sn, id, code) => fetch(`http://127.0.0.1:${PORT}/iclock/devicecmd.aspx?SN=${sn}`, { method: 'POST', body: `ID=${id}&Return=${code}&CMD=DATA\n` });
  const api = async (method, path, body) => {
    const r = await fetch(`http://127.0.0.1:${API}${path}`, { method, headers: { Authorization: `Bearer ${PASS}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {} return { status: r.status, json, text };
  };
  return { dev, post, result, api, log: () => out, stop: async () => { child.kill('SIGTERM'); await sleep(500); rmSync(work, { recursive: true, force: true }); } };
}
const USER = (pin, name) => `USER PIN=${pin}\tName=${name}\tPri=0\tPasswd=\tCard=\tGrp=1\tTZ=0000000100000000\tVerify=-1\tViceCard=\tExpires=0\tStartDatetime=0\tEndDatetime=0\n`;
const FP = (pin, fid, tmp, valid = 1) => `FP PIN=${pin}\tFID=${fid}\tSize=${tmp.length}\tValid=${valid}\tTMP=${tmp}\n`;
const lines = text => text.split('\n').filter(l => /^C:\d+:/.test(l));

console.log(`\n=== fingerprints on backend: ${kind} ===`);
let r = await boot();
await r.dev('getrequest.aspx', IN); await r.dev('getrequest.aspx', OUT); await sleep(400);

console.log('handshake');
ok(/TransFlag=TransData AttLog OpLog\b/.test(await r.dev('cdata.aspx?options=all', IN)), 'default TransFlag is unchanged');

console.log('older format: FP lines are read and copied to the other device');
await r.post(IN, 'OPERLOG', USER(61, 'Finger User') + FP(61, 0, 'RklOR0VSX0Ew') + FP(61, 1, 'RklOR0VSX0Ix'));
const outCmds = lines(await r.dev('getrequest.aspx', OUT));
const fpCmds = outCmds.filter(c => /:DATA FP PIN=61\t/.test(c));
ok(fpCmds.length === 2, 'OUT is sent one "DATA FP" command per finger (2)');
ok(fpCmds.some(c => /FID=0\tSize=\d+\tValid=1\tTMP=RklOR0VSX0Ew$/.test(c)) && fpCmds.some(c => /FID=1\t.*TMP=RklOR0VSX0Ix$/.test(c)), 'each carries its finger id, size, valid flag and template as the device sent them');
ok(outCmds.some(c => /DATA UPDATE USERINFO PIN=61\tName=Finger User/.test(c)), 'and the user itself');
ok(lines(await r.dev('getrequest.aspx', IN)).length === 0, 'nothing is sent back to the device it came from');
await r.post(IN, 'OPERLOG', FP('abc', 0, 'WA==') + FP(62, 0, '') + FP(62, 99, 'WA==') + FP(62, 'x', 'WA==')); await sleep(500);
ok(lines(await r.dev('getrequest.aspx', OUT)).filter(c => /DATA FP/.test(c)).length === 0, 'malformed FP lines (bad PIN, no template, bad finger id) are ignored');

console.log('sync returns fingerprints from an older device, and from a newer one');
let stop = false;
(async () => { while (!stop) {                                                   // a pretend device that answers the fingerprint query in the old format, and one user in the new format
  for (const c of lines(await r.dev('getrequest.aspx', IN).catch(() => ''))) {
    const [, id, cmd] = /^C:(\d+):(.*)$/.exec(c); let code = 0;
    if (cmd === 'DATA QUERY USERINFO') await r.post(IN, 'OPERLOG', USER(61, 'Finger User') + USER(63, 'New Style'));
    else if (cmd === 'DATA QUERY BIODATA Type=1') {
      await r.post(IN, 'OPERLOG', FP(61, 0, 'RklOR0VSX0Ew') + FP(61, 1, 'RklOR0VSX0Ix'));
      await r.post(IN, 'BIODATA', `BIODATA Pin=63\tNo=3\tIndex=0\tValid=1\tDuress=0\tType=1\tMajorVer=10\tMinorVer=0\tFormat=0\tTmp=TkVXRklOR0VS\n`);
    } else code = 0;
    await r.result(IN, id, code);
  } await sleep(200); } })();
const s = await r.api('POST', `/api/devices/${IN}/sync`, { types: [1] });
stop = true;
ok(s.status === 200 && s.json.complete, 'sync of type 1 (fingerprint) completes');
const fps = s.json.templates.filter(t => t.typeName === 'fingerprint');
ok(fps.length === 3 && s.json.summary.fingerprints === 3 && s.json.summary.faces === 0, 'three fingerprints: two old-format fingers of user 61 and one new-format finger of user 63');
const old0 = fps.find(t => t.key === '61:1:0:0'), neu = fps.find(t => t.key === '63:1:3:0');
ok(old0?.wireFormat === 'fp' && old0.data === 'RklOR0VSX0Ew' && old0.valid === true && old0.version === null, 'old format: key pin:1:finger:0, data from TMP, wireFormat fp');
ok(neu?.wireFormat === 'biodata' && neu.data === 'TkVXRklOR0VS' && neu.version === '10.0', 'new format: key pin:1:finger:index, data from Tmp, version 10.0');
ok(s.json.users.find(u => u.pin === '61').templates.map(t => t.key).sort().join() === '61:1:0:0,61:1:1:0', 'each user lists their fingers');

console.log('enrolling a fingerprint at the device makes the receiver ask for fingerprints');
await r.dev('getrequest.aspx', IN);
await r.post(IN, 'OPERLOG', 'OPLOG 6\t0\t2026-11-27 12:00:00\t64\t0\t0\t0\n'); await sleep(300);
let q = lines(await r.dev('getrequest.aspx', IN));
ok(q.some(c => /DATA QUERY BIODATA Type=1$/.test(c)) && q.some(c => /DATA QUERY USERINFO PIN=64$/.test(c)) && !q.some(c => /Type=9/.test(c)), 'operation code 6 (enroll a fingerprint) -> asks for fingerprints (type 1) and that user');
for (const c of q) await r.result(IN, /^C:(\d+)/.exec(c)[1], 0);
await r.post(IN, 'OPERLOG', 'OPLOG 114\t0\t2026-11-27 12:01:00\t65\t0\t0\t0\n'); await sleep(300);
q = lines(await r.dev('getrequest.aspx', IN));
ok(q.some(c => /Type=9$/.test(c)) && !q.some(c => /Type=1$/.test(c)), 'operation code 114 (face) still asks for faces only');
await r.stop();

console.log('overrides');
r = await boot({ FP_COMMAND_PREFIX: 'DATA UPDATE FINGERTMP', HANDSHAKE_TRANSFLAG: 'TransData AttLog OpLog EnrollUser ChgUser EnrollFP ChgFP' });
await r.dev('getrequest.aspx', IN); await r.dev('getrequest.aspx', OUT); await sleep(400);
ok(/TransFlag=TransData AttLog OpLog EnrollUser ChgUser EnrollFP ChgFP\b/.test(await r.dev('cdata.aspx?options=all', IN)), 'HANDSHAKE_TRANSFLAG changes what devices are told to upload');
await r.post(IN, 'OPERLOG', USER(71, 'Other Firmware') + FP(71, 0, 'RklOR0VSX1ox'));
ok(lines(await r.dev('getrequest.aspx', OUT)).some(c => /:DATA UPDATE FINGERTMP PIN=71\tFID=0/.test(c)), 'FP_COMMAND_PREFIX changes the command used to put a fingerprint on a device');
await r.stop();

if (kind === 'files') rmSync(process.env.DATA_DIR, { recursive: true, force: true });
console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);

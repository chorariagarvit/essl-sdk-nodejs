// End-to-end test of the receiver against one storage backend, using simulated device traffic.
//   STORAGE=files|postgres|dynamodb (+ that backend's env)  node test/e2e.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const PORT = 18000 + Math.floor(Math.random() * 1000), BASE = `http://127.0.0.1:${PORT}`;
const IN = 'TBS2262800817', OUT = 'TBS2262800809', NEW = 'TBSNEWDEVICE01', ROGUE = 'TBSROGUE00001';
const kind = process.env.STORAGE || 'files';
let work, child, storage, fails = 0;
const ok = (c, m) => { console.log(`  ${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) fails++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const get = async (p, sn) => (await fetch(`${BASE}/iclock/${p}${p.includes('?') ? '&' : '?'}SN=${sn}`)).text();
const post = async (sn, table, body) => (await fetch(`${BASE}/iclock/cdata.aspx?SN=${sn}&table=${table}`, { method: 'POST', body })).text();
const result = (sn, id, code) => fetch(`${BASE}/iclock/devicecmd.aspx?SN=${sn}`, { method: 'POST', body: `ID=${id}&Return=${code}&CMD=DATA\n` });
// The files backend keeps an in-memory index per process, so read through a fresh instance; database backends are shared as-is.
const countNear = async (sn, pin) => { const s = kind === 'files' ? await createStorage() : storage; return (await s.punchTimesNear(sn, pin, 0, 2.2e14)).length; };
const USER = (pin, name) => `USER PIN=${pin}\tName=${name}\tPri=0\tPasswd=\tCard=\tGrp=1\tTZ=0000000100000000\tVerify=-1\tViceCard=\tExpires=0\tStartDatetime=0\tEndDatetime=0\n`;
const BIO = pin => `BIODATA Pin=${pin}\tNo=0\tIndex=0\tValid=1\tDuress=0\tType=9\tMajorVer=36\tMinorVer=1\tFormat=0\tTmp=QUJD${pin}\n`;
const att = (pin, time, v = 15) => `${pin}\t${time}\t255\t${v}\t0\t0\t0\t0\t0\t0\t\n`;

async function start(env = {}) {
  work = mkdtempSync(join(tmpdir(), 'essl-e2e-'));
  cpSync(join(ROOT, 'config.json'), join(work, 'config.json'));
  child = spawn('node', [join(ROOT, 'server.js')], { cwd: work, env: { ...process.env, PORT: String(PORT), DATA_DIR: join(work, 'data'), DIRECTION_REFRESH_SECONDS: '1', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; child.stdout.on('data', d => out += d); child.stderr.on('data', d => out += d);
  for (let i = 0; i < 60; i++) { try { if ((await fetch(`${BASE}/iclock/ping`)).ok) return () => out; } catch {} await sleep(250); }
  throw new Error('receiver did not start:\n' + out);
}
const stop = async () => { child?.kill('SIGTERM'); await sleep(300); };

process.env.DATA_DIR ??= join(tmpdir(), 'essl-e2e-data-' + process.pid);
const { createStorage } = await import('../storage/index.js');   // after DATA_DIR is set (the files backend reads it at import)
storage = await createStorage();
console.log(`\n=== backend: ${storage.name} ===`);
const logs = await start({ DATA_DIR: process.env.DATA_DIR });

console.log('handshake');
ok((await get('cdata.aspx?options=all', IN)).includes('Realtime=1'), 'handshake returns device options');

console.log('punches + 60 s duplicate window');
await post(IN, 'ATTLOG', att(1, '2026-11-27 10:00:00'));
await post(IN, 'ATTLOG', att(1, '2026-11-27 10:00:01'));          // +1 s    -> duplicate
await post(IN, 'ATTLOG', att(1, '2026-11-27 10:00:59'));          // +59 s   -> duplicate
await post(IN, 'ATTLOG', att(1, '2026-11-27 10:01:00'));          // +60 s   -> accepted (boundary)
await post(IN, 'ATTLOG', att(1, '2026-11-27 10:00:00'));          // exact resend -> ignored
ok(await countNear(IN, '1') === 2, 'IN device: 2 counted (10:00:00 and 10:01:00), 3 rejected');
await post(OUT, 'ATTLOG', att(1, '2026-11-27 10:01:01'));
ok(await countNear(OUT, '1') === 1, 'same user one second later on the OTHER device is counted');
await post(IN, 'ATTLOG', att(2, '2026-11-27 10:00:00') + att(2, '2026-11-27 09:59:30'));   // backlog out of order: later one first
ok(await countNear(IN, '2') === 1, 'out-of-order backlog is judged in time order (1 of 2 counted)');

console.log('relay: user + face enrolled on IN reaches OUT only');
await post(IN, 'OPERLOG', USER(71, 'InUser')); await post(IN, 'BIODATA', BIO(71));
const outCmds = await get('getrequest.aspx', OUT);
ok(/DATA UPDATE USERINFO PIN=71\tName=InUser/.test(outCmds), 'OUT gets the user');
ok(/DATA UPDATE BIODATA Pin=71\t/.test(outCmds), 'OUT gets the face template');
ok((await get('getrequest.aspx', IN)).trim() === 'OK', 'IN gets nothing back (no ping-pong)');
ok((await get('getrequest.aspx', OUT)).trim() === 'OK', 'commands are delivered once');

console.log('command results');
const id = Number(/C:(\d+):DATA UPDATE USERINFO/.exec(outCmds)[1]);
ok(await storage.enqueue(OUT, 'X', 'k:same', 'manual') != null, 'a keyed command can be queued');
ok(await storage.enqueue(OUT, 'X', 'k:same', 'manual') === null, 'the same key is refused while still in flight');
const kid = Number(/C:(\d+):X/.exec(await get('getrequest.aspx', OUT))[1]);
ok(await storage.enqueue(OUT, 'X', 'k:same', 'manual') === null, '... also while sent but not yet reported');
await result(OUT, kid, 0); await result(OUT, id, -1004);
await sleep(300);
ok(await storage.enqueue(OUT, 'X', 'k:same', 'manual') != null, 'once the device reports a result the key can be queued again');

console.log('enrollment shows up only in the operation log');
await post(IN, 'OPERLOG', 'OPLOG 114\t0\t2026-11-27 12:32:37\t9\t0\t0\t0\n');
const inCmds = await get('getrequest.aspx', IN);
ok(/DATA QUERY USERINFO PIN=9/.test(inCmds) && /DATA QUERY BIODATA Type=9/.test(inCmds), 'IN is asked to upload (read-only queries)');
ok(!/DATA QUERY/.test(await get('getrequest.aspx', OUT)), 'OUT is not asked to upload');

console.log('a new device is added later');
await storage.setDevice(NEW, { direction: 'IN', name: 'Gate 2' });
await sleep(2500);                                                   // receiver refreshes directions every second in this test
const seed = await get('getrequest.aspx', NEW);
ok(/DATA UPDATE USERINFO PIN=71/.test(seed) && /DATA UPDATE BIODATA Pin=71/.test(seed), 'new registered device is seeded with existing users and faces');
await post(NEW, 'ATTLOG', att(1, '2026-11-27 11:00:00'));
const dev = (await storage.listDevices())[NEW];
ok(dev?.direction === 'IN' && dev?.name === 'Gate 2', 'new device has its direction and name');
ok(await countNear(NEW, '1') === 1, 'new device punches are stored');

console.log('unknown (unregistered) device');
await get('getrequest.aspx', ROGUE);
ok((await storage.listDevices())[ROGUE] != null, 'unregistered device is still recorded, so you can see its serial (REGISTERED_ONLY is off)');
await stop();
const strict = await start({ REGISTERED_ONLY: '1', DATA_DIR: process.env.DATA_DIR });
const before = await countNear(ROGUE, '5');
await post(ROGUE, 'ATTLOG', att(5, '2026-11-27 11:30:00'));
ok(await countNear(ROGUE, '5') === before, 'REGISTERED_ONLY=1: an unregistered device\'s punches are ignored');
ok((await get('getrequest.aspx', ROGUE)).trim() === 'OK', 'REGISTERED_ONLY=1: it is sent no commands');
ok(strict().includes('IGNORED unregistered device'), 'REGISTERED_ONLY=1: the ignore is logged');

await stop(); await storage.close();
if (kind === 'files') rmSync(process.env.DATA_DIR, { recursive: true, force: true });
rmSync(work, { recursive: true, force: true });
console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);

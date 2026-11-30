// How the API names devices: ip:port from the DEVICES env var, the "devices is required" rule, and the optional public-IP check.
//   STORAGE=files|... node test/addresses.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const IN = 'TBS2262800817', OUT = 'TBS2262800809', THIRD = 'TBSTHIRD0001', LOCAL = 'TBSLOCAL0001', KEY = 'test-password-0123456789-abcdef';
const kind = process.env.STORAGE || 'files';
let fails = 0, base = 21000 + Math.floor(Math.random() * 500);
const ok = (c, m) => { console.log(`  ${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) fails++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ADDR = { IN: '203.0.113.5:4370', OUT: '203.0.113.5:4371' };
process.env.DATA_DIR ??= join(tmpdir(), 'essl-addr-data-' + process.pid);
const { createStorage } = await import('../storage/index.js');

async function boot(env) {
  const work = mkdtempSync(join(tmpdir(), 'essl-addr-')); cpSync(join(ROOT, 'config.json'), join(work, 'config.json'));
  const PORT = base++, API = base++ + 500;
  const child = spawn('node', [join(ROOT, 'server.js')], { cwd: work, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(PORT), API_PORT: String(API), API_PASSWORD: KEY, API_HOST: '127.0.0.1', DIRECTION_REFRESH_SECONDS: '1', ...env } });
  let out = ''; child.stdout.on('data', d => out += d); child.stderr.on('data', d => out += d);
  for (let i = 0; ; i++) { try { if ((await fetch(`http://127.0.0.1:${API}/api/devices`)).status === 401) break; } catch {} await sleep(250); if (i > 60) { console.log(out); process.exit(1); } }
  const dev = (p, sn, headers = {}) => fetch(`http://127.0.0.1:${PORT}/iclock/${p}${p.includes('?') ? '&' : '?'}SN=${sn}`, { headers }).then(r => r.text());
  const post = (sn, table, body, headers = {}) => fetch(`http://127.0.0.1:${PORT}/iclock/cdata.aspx?SN=${sn}&table=${table}`, { method: 'POST', body, headers }).then(r => r.text());
  const api = async (method, path, body) => {
    const r = await fetch(`http://127.0.0.1:${API}${path}`, { method, headers: { Authorization: `Bearer ${KEY}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {} return { status: r.status, json, text };
  };
  return { dev, post, api, log: () => out, stop: async () => { child.kill('SIGTERM'); await sleep(400); rmSync(work, { recursive: true, force: true }); } };
}
const punches = async (sn, pin) => { const s = await createStorage(); const n = (await s.punchTimesNear(sn, pin, 0, 2.2e14)).length; await s.close(); return n; };
const att = (pin, time) => `${pin}\t${time}\t255\t15\t0\t0\t0\t0\t0\t0\t\n`;

console.log(`\n=== addressing on backend: ${kind} ===\n\nDEVICES not set`);
let r = await boot({ TRUST_PROXY: '1' });
await r.dev('getrequest.aspx', IN, { 'X-Forwarded-For': '203.0.113.5' }); await r.dev('getrequest.aspx', OUT, { 'X-Forwarded-For': '203.0.113.5' });
await r.dev('getrequest.aspx', THIRD, { 'X-Forwarded-For': '198.51.100.7' });
await r.dev('getrequest.aspx', LOCAL, { 'X-Forwarded-For': '192.168.1.50' }); await sleep(600);
let x = await r.api('POST', '/api/users', { pin: '601', name: 'No Devices' });
ok(x.status === 400 && /required/.test(x.json.error), 'no "devices" and no DEVICES env -> 400, devices is required');
x = await r.api('DELETE', '/api/users/601?force=1');
ok(x.status === 400 && /required/.test(x.json.error), '... also for delete');
x = await r.api('POST', '/api/templates/download', {});
ok(x.status === 400, '... and for template download');
x = await r.api('POST', '/api/users', { pin: '601', name: 'Shared IP', devices: ['203.0.113.5:4370'] });
ok(x.status === 409 && /several devices/.test(x.json.error), 'an ip:port on an IP shared by two devices -> 409 (cannot tell them apart without DEVICES)');
x = await r.api('POST', '/api/users', { pin: '601', name: 'Alone', devices: ['198.51.100.7:4370'] });
ok(x.status === 202 && x.json.results[THIRD]?.status === 'queued', 'an ip:port whose IP only one device uses resolves to that device');
x = await r.api('POST', '/api/users', { pin: '604', name: 'No Port', devices: ['198.51.100.7'] });
ok(x.status === 400 && /public IP/.test(x.json.error) && /port is required/.test(x.json.error), 'a PUBLIC ip without a port in a call -> 400, the port is required');
x = await r.api('POST', '/api/users', { pin: '605', name: 'Local', devices: ['192.168.1.50'] });
ok(x.status === 202 && x.json.results[LOCAL]?.status === 'queued', 'a LOCAL ip needs no port in a call');
x = await r.api('POST', '/api/users', { pin: '601', name: 'Nowhere', devices: ['192.0.2.50:4370'] });
ok(x.status === 400 && /unknown device address/.test(x.json.error), 'an unknown ip:port -> 400');
x = await r.api('POST', '/api/users', { pin: '602', name: 'By serial', devices: [IN] });
ok(x.status === 202 && x.json.results[IN].status === 'queued', 'a serial number is still accepted');
x = await r.api('POST', '/api/users', { pin: '603', devices: ['not an address'] });
ok(x.status === 400, 'text that is neither ip:port nor a serial -> 400');
x = await r.api('GET', `/api/devices/${encodeURIComponent('203.0.113.5:4370')}/templates`);
ok(x.status === 409, 'path form: a shared ip:port is refused the same way');
await r.stop();

console.log('\nDEVICES set (two devices behind one public IP, different ports)');
const DEVICES = JSON.stringify([{ address: ADDR.IN, serial: IN, name: 'Gate IN', direction: 'IN' }, { address: ADDR.OUT, serial: OUT, name: 'Gate OUT', direction: 'OUT' }, { address: '192.168.1.20', serial: LOCAL, name: 'Warehouse' }]);
r = await boot({ DEVICES, TRUST_PROXY: '1' });
await r.dev('getrequest.aspx', IN, { 'X-Forwarded-For': '203.0.113.5' }); await r.dev('getrequest.aspx', OUT, { 'X-Forwarded-For': '203.0.113.5' }); await sleep(600);
x = await r.api('GET', '/api/devices');
const gi = x.json.devices.find(d => d.serial === IN);
ok(gi?.address === ADDR.IN && gi.name === 'Gate IN' && gi.direction === 'IN', 'device list shows each device\'s address, name and direction from DEVICES');
x = await r.api('POST', '/api/users', { pin: '611', name: 'Default Both' });
ok(x.status === 202 && x.json.results[IN] && x.json.results[OUT] && x.json.results[LOCAL], 'no "devices" -> defaults to every device in DEVICES (public and local)');
await r.dev('getrequest.aspx', IN, { 'X-Forwarded-For': '203.0.113.5' }); await r.dev('getrequest.aspx', OUT, { 'X-Forwarded-For': '203.0.113.5' });
x = await r.api('POST', '/api/users', { pin: '612', name: 'Only Exit', devices: [ADDR.OUT] });
ok(x.status === 202 && Object.keys(x.json.results).join() === OUT, 'devices:[ip:port] reaches only that one (same IP, other port)');
x = await r.api('POST', '/api/users', { pin: '614', name: 'Warehouse', devices: ['192.168.1.20'] });
ok(x.status === 202 && Object.keys(x.json.results).join() === LOCAL, 'a local DEVICES entry written without a port: called by the bare ip');
x = await r.api('POST', '/api/users', { pin: '615', name: 'Warehouse', devices: ['192.168.1.20:4370'] });
ok(x.status === 202 && Object.keys(x.json.results).join() === LOCAL, '... and also when the call adds a port');
x = await r.api('POST', '/api/users', { pin: '616', name: 'Bare Public', devices: ['203.0.113.5'] });
ok(x.status === 400 && /port is required/.test(x.json.error), 'a bare PUBLIC ip in a call is refused even when DEVICES lists that IP with ports');
x = await r.api('POST', '/api/users', { pin: '613', name: 'Bad Port', devices: ['203.0.113.5:4999'] });
ok(x.status === 409, 'an unlisted port on a shared IP is not guessed -> 409');
x = await r.api('DELETE', `/api/users/611?force=1&devices=${encodeURIComponent(ADDR.IN)}`);
ok(x.status === 202 && Object.keys(x.json.results).join() === IN, 'delete with ?devices=ip:port reaches only that device');
x = await r.api('POST', `/api/devices/${encodeURIComponent(ADDR.IN)}/templates/download`, {});
ok(x.status === 202 && x.json.queued[0].sn === IN, 'path form: /api/devices/{ip:port}/templates/download');
await r.stop();

console.log('\nDEVICES + ENFORCE_DEVICE_IP=1 (a serial must connect from its listed public IP)');
r = await boot({ DEVICES, TRUST_PROXY: '1', ENFORCE_DEVICE_IP: '1' });
await r.post(IN, 'ATTLOG', att(7, '2026-11-27 10:00:00'), { 'X-Forwarded-For': '203.0.113.5' });
await r.post(IN, 'ATTLOG', att(8, '2026-11-27 10:00:00'), { 'X-Forwarded-For': '192.0.2.99' });          // right serial, wrong public IP
await sleep(500);
ok(await punches(IN, '7') === 1, 'from the listed IP: the punch is stored');
ok(await punches(IN, '8') === 0, 'from another IP: the punch is ignored');
ok(/IGNORED .* from 192\.0\.2\.99/.test(r.log()), '... and the ignore is logged');
ok((await r.dev('getrequest.aspx', IN, { 'X-Forwarded-For': '192.0.2.99' })).trim() === 'OK', '... and no commands are handed to it');
await r.stop();

console.log('\nbad DEVICES refuses to start (public ip with no port)');
{
  const work = mkdtempSync(join(tmpdir(), 'essl-addr-')); cpSync(join(ROOT, 'config.json'), join(work, 'config.json'));
  const c = spawn('node', [join(ROOT, 'server.js')], { cwd: work, env: { ...process.env, PORT: String(base++), DEVICES: '[{"address":"203.0.113.5","serial":"TBS2262800817"}]' } });
  let o = ''; c.stdout.on('data', d => o += d); c.stderr.on('data', d => o += d);
  const code = await new Promise(res => { c.on('exit', res); setTimeout(() => { c.kill(); res('still running'); }, 6000); });
  ok(code !== 'still running' && code !== 0 && /public IP, so it needs a port/.test(o), 'a public IP without a port in DEVICES stops the receiver with a clear message');
  rmSync(work, { recursive: true, force: true });
}
if (kind === 'files') rmSync(process.env.DATA_DIR, { recursive: true, force: true });
console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);

// Unanswered commands: handed out again after COMMAND_TIMEOUT_SECONDS, failed after COMMAND_MAX_ATTEMPTS, and their "in flight" lock released.
//   STORAGE=files|postgres|mysql|mongodb|dynamodb (+ that backend's env)  node test/resend.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
let fails = 0;
const ok = (c, m) => { console.log(`  ${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) fails++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const kind = process.env.STORAGE || 'files';
process.env.DATA_DIR ??= mkdtempSync(join(tmpdir(), 'essl-resend-'));
const { createStorage } = await import('../storage/index.js');
const s = await createStorage();
console.log(`\n=== backend: ${s.name} ===`);
const SN = `TBSRS${Date.now().toString(36).toUpperCase()}`, KEY = `api:add:${SN}`;
const opts = { timeoutSeconds: 1, maxAttempts: 3 };
const has = (r, id) => r.requeued.includes(id) ? 'requeued' : r.failed.includes(id) ? 'failed' : 'none';

console.log('storage: re-send, then give up');
const id = await s.enqueue(SN, 'DATA UPDATE USERINFO PIN=77\tName=Late', KEY, 'api');
ok((await s.claimPending(SN, 50)).some(c => c.id === id), 'the device is handed the command');
ok(has(await s.requeueStale(SN, opts), id) === 'none', 'not touched before the timeout');
await sleep(1300);
ok(has(await s.requeueStale(SN, opts), id) === 'requeued', 'no answer after the timeout: back in line');
let c = await s.getCommand(SN, id);
ok(c.status === 'pending' && c.unanswered === 1, `pending again, 1 unanswered delivery (${c.status}, ${c.unanswered})`);
ok(await s.enqueue(SN, 'DATA UPDATE USERINFO PIN=77\tName=Late', KEY, 'api') == null, 'while it is back in line the same action is still "already queued"');
ok((await s.claimPending(SN, 50)).some(x => x.id === id), 'handed out again (same command id)');
await sleep(1300); ok(has(await s.requeueStale(SN, opts), id) === 'requeued', 'second unanswered delivery: back in line');
await s.claimPending(SN, 50); await sleep(1300);
ok(has(await s.requeueStale(SN, opts), id) === 'failed', 'third unanswered delivery: given up');
c = await s.getCommand(SN, id);
ok(c.status === 'failed' && c.returnCode == null && c.unanswered === 3, `failed, no return code, 3 unanswered (${c.status}, ${c.returnCode}, ${c.unanswered})`);
ok((await s.claimPending(SN, 50)).every(x => x.id !== id), 'a failed command is not handed out any more');
const id2 = await s.enqueue(SN, 'DATA UPDATE USERINFO PIN=77\tName=Late', KEY, 'api');
ok(id2 != null && id2 !== id, 'its lock is released: the same action can be queued again');

console.log('storage: a late answer');
ok(await s.reportResult(SN, id, 0) === true && (await s.getCommand(SN, id)).status === 'done', 'an answer that arrives after giving up still records the truth (done)');
ok(await s.enqueue(SN, 'DATA UPDATE USERINFO PIN=77\tName=Late', KEY, 'api') == null, '... and does not release the lock of the newer command with the same key');

console.log('storage: answered commands are left alone');
const id3 = await s.enqueue(SN, 'DATA QUERY USERINFO', null, 'api');
await s.claimPending(SN, 50); await s.reportResult(SN, id3, 0); await sleep(1300);
const r3 = await s.requeueStale(SN, opts);
ok(has(r3, id3) === 'none' && (await s.getCommand(SN, id3)).status === 'done', 'a command the device answered is never re-sent');
await s.close();

console.log('receiver: re-sends over the wire, then gives up');
const work = mkdtempSync(join(tmpdir(), 'essl-resend-srv-'));
cpSync(join(ROOT, 'config.json'), join(work, 'config.json'));
const PORT = 20000 + Math.floor(Math.random() * 1000), API = PORT + 1, BASE = `http://127.0.0.1:${PORT}`, PASS = 'resend-test-password-1';
const child = spawn('node', [join(ROOT, 'server.js')], { cwd: work, stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, PORT: String(PORT), API_PORT: String(API), API_PASSWORD: PASS, REGISTERED_ONLY: '0', RELAY: 'off', COMMAND_TIMEOUT_SECONDS: '1', COMMAND_MAX_ATTEMPTS: '2' } });
let log = ''; child.stdout.on('data', d => log += d); child.stderr.on('data', d => log += d);
for (let i = 0; i < 60; i++) { try { if ((await fetch(`${BASE}/iclock/ping`)).ok) break; } catch {} await sleep(250); }
const DEV = `TBSRW${Date.now().toString(36).toUpperCase()}`;
const poll = async () => (await fetch(`${BASE}/iclock/getrequest.aspx?SN=${DEV}`)).text();
const api = async (m, p, body) => (await fetch(`http://127.0.0.1:${API}${p}`, { method: m, headers: { Authorization: `Bearer ${PASS}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) })).json();
await poll();                                                             // the device is now known
const add = await api('POST', '/api/users', { pin: '501', name: 'Resend', devices: [DEV] });
const cid = add.results?.[DEV]?.commandId;
ok(cid != null, 'API call queued a command');
ok((await poll()).includes(`C:${cid}:`), 'first poll: the device gets it (and never answers)');
await sleep(1300);
ok((await poll()).includes(`C:${cid}:`) && /RESEND .* C:\d+/.test(log), 'after the timeout the same command is handed out again, and logged');
await sleep(1300);
ok((await poll()).trim() === 'OK', 'after the last attempt it is not handed out again');
const st = await api('GET', `/api/commands/${DEV}/${cid}`);
ok(st.status === 'failed' && st.returnCode == null && st.unanswered === 2 && st.error === 'no answer from the device', `status call: failed, "no answer from the device" (${JSON.stringify(st)})`);
ok(/GAVE UP .* C:\d+/.test(log), 'giving up is logged');
const again = await api('POST', '/api/users', { pin: '501', name: 'Resend', devices: [DEV] });
ok(again.results?.[DEV]?.status === 'queued', 'the HRMS can simply call again: queued, not "already-queued"');
const h = await api('GET', '/api/health');
ok(h.commandTimeoutSeconds === 1 && h.commandMaxAttempts === 2, '/api/health shows the settings');
child.kill('SIGTERM'); await sleep(300);
rmSync(work, { recursive: true, force: true });
if (kind === 'files') rmSync(process.env.DATA_DIR, { recursive: true, force: true });
console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); process.exit(fails ? 1 : 0);

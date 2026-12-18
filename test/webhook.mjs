// Webhooks end to end: a stand-in HRMS receives the events; checks signing, retries, the dead list, references and restarts.
//   STORAGE=files|postgres|dynamodb|mongodb (+ that backend's env)  node test/webhook.mjs
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { verify, sign } from '../webhook.js';

const ROOT = resolve(import.meta.dirname, '..');
const IN = 'TBS2262800817', OUT = 'TBS2262800809', SECRET = 'webhook-secret-0123456789abcdef', PASS = 'test-password-0123456789-abcdef';
const kind = process.env.STORAGE || 'files';
let fails = 0, base = 22000 + Math.floor(Math.random() * 400);
const ok = (c, m) => { console.log(`  ${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) fails++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 12000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(150); } return null; };
process.env.DATA_DIR ??= join(tmpdir(), 'essl-wh-data-' + process.pid);

// ---- the stand-in HRMS ----
const seen = [];                                   // every delivery attempt it received
let behaviour = 'ok', failFirst = 0, mock = null, mockPort = base++;
const startMock = () => new Promise(res => {
  mock = http.createServer((req, rsp) => {
    const chunks = []; req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8'); let status = 200;
      if (failFirst > 0) { failFirst--; status = 500; } else if (behaviour === 'always500') status = 500;
      let json = null; try { json = JSON.parse(body); } catch {}
      seen.push({ body, json, headers: req.headers, status, goodSig: verify(SECRET, req.headers['x-essl-signature'], body) });
      rsp.writeHead(status); rsp.end(status === 200 ? 'ok' : 'nope');
    });
  }).listen(mockPort, '127.0.0.1', res);
});
const stopMock = () => new Promise(res => mock.close(res));
const of = type => seen.filter(s => s.json?.type === type);

// ---- the receiver ----
async function boot(env = {}) {
  const work = mkdtempSync(join(tmpdir(), 'essl-wh-')); cpSync(join(ROOT, 'config.json'), join(work, 'config.json'));
  const PORT = base++, API = base++ + 300;
  const child = spawn('node', [join(ROOT, 'server.js')], { cwd: work, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(PORT), API_PORT: String(API), API_PASSWORD: PASS, API_HOST: '127.0.0.1',
      WEBHOOK_URL: `http://127.0.0.1:${mockPort}/hook`, WEBHOOK_SECRET: SECRET, WEBHOOK_POLL_SECONDS: '0.3', WEBHOOK_BACKOFF_SECONDS: '1,1,1,1',
      WEBHOOK_MAX_ATTEMPTS: '4', DIRECTION_REFRESH_SECONDS: '1', REGISTERED_ONLY: '0', ...env } });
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
const att = (pin, time) => `${pin}\t${time}\t255\t15\t0\t0\t0\t0\t0\t0\t\n`;
const cmdId = (text, re) => Number(new RegExp(`C:(\\d+):${re}`).exec(text)?.[1]);

console.log(`\n=== webhooks on backend: ${kind} ===`);
await startMock();
let r = await boot();
await r.dev('getrequest.aspx', IN); await r.dev('getrequest.aspx', OUT); await sleep(400);

console.log('signature helper');
const body0 = '{"a":1}', t0 = Math.floor(Date.now() / 1000), h0 = `t=${t0},v1=${sign(SECRET, t0, body0)}`;
ok(verify(SECRET, h0, body0), 'a correct signature verifies');
ok(!verify(SECRET, h0, '{"a":2}'), 'a changed body does not');
ok(!verify('another-secret-0123456789', h0, body0), 'a different secret does not');
ok(!verify(SECRET, `t=${t0 - 3600},v1=${sign(SECRET, t0 - 3600, body0)}`, body0), 'an old timestamp (replay) does not');
ok(!verify(SECRET, 'garbage', body0), 'a malformed header does not');

console.log('punch.created');
await r.post(IN, 'ATTLOG', att(31, '2026-11-27 10:00:00'));
const pe = await until(() => of('punch.created')[0]);
ok(!!pe, 'a counted punch reaches the HRMS');
ok(pe?.goodSig === true && pe.headers['x-essl-event'] === 'punch.created' && pe.headers['x-essl-event-id'] === pe.json.id, 'it is signed and carries the event headers');
const pd = pe?.json?.data;
ok(pd?.punch.employeePin === '31' && pd.punch.direction === 'IN' && pd.punch.state === 'Check-In' && pd.punch.verify === 'face' && pd.device.serial === IN, 'payload: pin, direction, state, method, device');
ok(pd?.punch.time === '2026-11-27 10:00:00' && pd.punch.timeUtc === '2026-11-27T04:30:00Z', 'time is given in IST and in UTC');
const before = of('punch.created').length;
await r.post(IN, 'ATTLOG', att(31, '2026-11-27 10:00:20'));                 // within 60 s: not counted
await sleep(1500);
ok(of('punch.created').length === before, 'a duplicate punch (60 s rule) sends nothing');

console.log('command.completed (only for commands from the API)');
const add = await r.api('POST', '/api/users', { pin: '641', name: 'Hook Test', devices: [IN], reference: 'hrms-req-001' });
ok(add.status === 202, 'API accepts a call with a reference');
const polled = await r.dev('getrequest.aspx', IN);
await r.result(IN, cmdId(polled, 'DATA UPDATE USERINFO PIN=641'), 0);
const ce = await until(() => of('command.completed').find(e => e.json.data.command.reference === 'hrms-req-001'));
ok(ce && ce.goodSig && ce.json.data.command.status === 'done' && ce.json.data.command.returnCode === 0 && ce.json.data.device.serial === IN, 'success: status done, return code 0, device, and YOUR reference');
ok(ce?.json.data.command.type === 'DATA UPDATE USERINFO' && !/Passwd|Card=/.test(ce.body), 'the command type is named, the command text (which can hold a password) is not sent');
const add2 = await r.api('POST', '/api/users', { pin: '642', name: 'Hook Fail', devices: [IN], reference: 'hrms-req-002' });
const polled2 = await r.dev('getrequest.aspx', IN);
await r.result(IN, cmdId(polled2, 'DATA UPDATE USERINFO PIN=642'), -1004);
const cf = await until(() => of('command.completed').find(e => e.json.data.command.reference === 'hrms-req-002'));
ok(cf && cf.json.data.command.status === 'failed' && cf.json.data.command.returnCode === -1004, 'refusal: status failed, return code -1004');
const st = await r.api('GET', `/api/commands/${IN}/${add.json.results[IN].commandId}`);
ok(st.json.reference === 'hrms-req-001' && st.json.status === 'done', 'the status call also returns the reference');
ok((await r.api('POST', '/api/users', { pin: '643', devices: [IN], reference: 'x'.repeat(65) })).status === 400, 'a reference over 64 characters -> 400');
const nCmd = of('command.completed').length;
const USER = (pin, name) => `USER PIN=${pin}\tName=${name}\tPri=0\tPasswd=\tCard=\tGrp=1\tTZ=0000000100000000\tVerify=-1\tViceCard=\tExpires=0\tStartDatetime=0\tEndDatetime=0\n`;
await r.post(IN, 'OPERLOG', USER(777, 'Relay Test'));                        // the relay queues a command for the other device
const relayPoll = await r.dev('getrequest.aspx', OUT);
await r.result(OUT, cmdId(relayPoll, 'DATA UPDATE USERINFO PIN=777'), 0);
await sleep(1500);
ok(of('command.completed').length === nCmd, 'the relay\'s own commands are not reported');

console.log('changes made at the device itself');
const UX = (pin, name, pri = 0, pw = '', card = '') => `USER PIN=${pin}\tName=${name}\tPri=${pri}\tPasswd=${pw}\tCard=${card}\tGrp=1\tTZ=0000000100000000\tVerify=-1\tViceCard=\tExpires=0\tStartDatetime=0\tEndDatetime=0\n`;
const BX = (pin, tmp) => `BIODATA Pin=${pin}\tNo=0\tIndex=0\tValid=1\tDuress=0\tType=9\tMajorVer=36\tMinorVer=1\tFormat=0\tTmp=${tmp}\n`;
const mineUser = (type, pin, dev = IN) => of(type).filter(e => (e.json.data.user?.pin ?? e.json.data.pin) === pin && e.json.data.device.serial === dev);
await r.post(IN, 'OPERLOG', UX(801, 'Direct Add', 0, 'SECRET99'));
const uc = await until(() => mineUser('user.created', '801')[0]);
ok(!!uc && uc.goodSig && uc.json.data.user.name === 'Direct Add' && uc.json.data.user.privilege === 0 && uc.json.data.user.isAdmin === false && uc.json.data.firstSeenAnywhere === true, 'a user enrolled at the device -> user.created (device, name, privilege, first seen anywhere)');
ok(!/SECRET99|Passwd|raw/i.test(uc?.body ?? 'x'), 'the device password is not in the event');
await r.post(IN, 'OPERLOG', UX(801, 'Direct Add', 0, 'SECRET99')); await sleep(1500);
ok(mineUser('user.created', '801').length === 1 && of('user.updated').filter(e => e.json.data.user.pin === '801').length === 0, 'the same upload again sends nothing');
await r.post(IN, 'OPERLOG', UX(801, 'Renamed Person', 0, 'SECRET99'));
const uu = await until(() => mineUser('user.updated', '801')[0]);
ok(uu?.json.data.changes.name.from === 'Direct Add' && uu.json.data.changes.name.to === 'Renamed Person', 'a rename -> user.updated with what changed');
await r.post(IN, 'OPERLOG', UX(801, 'Renamed Person', 14, 'SECRET99', '12345'));
const uu2 = await until(() => mineUser('user.updated', '801')[1]);
ok(uu2?.json.data.changes.privilege.to === 14 && uu2.json.data.user.isAdmin === true && uu2.json.data.changes.card.cardSet.to === true, 'a change to administrator and a card -> user.updated');
ok(!/12345/.test(uu2?.body ?? '12345'), 'the card number itself is not in the event');
await r.post(OUT, 'OPERLOG', UX(801, 'Renamed Person', 14, 'SECRET99', '12345'));
const uo = await until(() => mineUser('user.created', '801', OUT)[0]);
ok(uo?.json.data.firstSeenAnywhere === false, 'the same user appearing on a second device -> user.created with firstSeenAnywhere false');

await r.post(IN, 'BIODATA', BX(801, 'RkFDRV9B'));
const be = await until(() => of('biometric.enrolled').find(e => e.json.data.pin === '801' && e.json.data.device.serial === IN));
ok(be?.goodSig && be.json.data.template.typeName === 'face' && be.json.data.replaced === false && be.json.data.firstSeenAnywhere === true && be.json.data.template.version === '36.1', 'a new face -> biometric.enrolled (type, version, replaced false, first seen anywhere)');
ok(!/RkFDRV9B/.test(be?.body ?? 'RkFDRV9B'), 'the template data is not in the event');
const nBio = of('biometric.enrolled').length;
await r.post(IN, 'BIODATA', BX(801, 'RkFDRV9B')); await sleep(1500);
ok(of('biometric.enrolled').length === nBio, 'the same face again sends nothing');
await r.post(IN, 'BIODATA', BX(801, 'RkFDRV9C'));
const be2 = await until(() => of('biometric.enrolled').find(e => e.json.data.pin === '801' && e.json.data.replaced === true));
ok(!!be2, 'a different face for the same person -> biometric.enrolled with replaced true (re-enrolled)');
await r.post(OUT, 'BIODATA', BX(801, 'RkFDRV9B'));
const be3 = await until(() => of('biometric.enrolled').find(e => e.json.data.pin === '801' && e.json.data.device.serial === OUT));
ok(be3?.json.data.firstSeenAnywhere === false, 'the face on a second device has firstSeenAnywhere false');

await r.post(IN, 'OPERLOG', 'FP PIN=801\tFID=0\tSize=20\tValid=1\tTMP=RlBfQUFB\n');
const fe = await until(() => of('biometric.enrolled').find(e => e.json.data.pin === '801' && e.json.data.template.typeName === 'fingerprint'));
ok(fe?.goodSig && fe.json.data.template.type === 1 && fe.json.data.template.wireFormat === 'fp' && fe.json.data.template.version === null && fe.json.data.replaced === false, 'an older-format fingerprint (FP line) -> biometric.enrolled, typeName fingerprint');
ok(!/RlBfQUFB/.test(fe?.body ?? 'RlBfQUFB'), '... without the template data');
const nFp = of('biometric.enrolled').length;
await r.post(IN, 'OPERLOG', 'FP PIN=801\tFID=0\tSize=20\tValid=1\tTMP=RlBfQUFB\n'); await sleep(1500);
ok(of('biometric.enrolled').length === nFp, 'the same fingerprint again sends nothing');
await r.post(IN, 'OPERLOG', 'FP PIN=801\tFID=0\tSize=20\tValid=1\tTMP=RlBfQkJC\n');
ok(!!(await until(() => of('biometric.enrolled').find(e => e.json.data.pin === '801' && e.json.data.template.typeName === 'fingerprint' && e.json.data.replaced === true))), 'a different template for the same finger -> replaced true');

const BASE = 'TBSBASELINE01', nAll = of('user.created').length;
await r.post(BASE, 'OPERLOG', UX(811, 'Existing A') + UX(812, 'Existing B') + UX(813, 'Existing C')); await sleep(1500);
ok(of('user.created').length === nAll && /baseline load from TBSBASELINE01/.test(r.log()), 'a device\'s first upload of several users is a baseline load: no events (and the log says so)');
await r.post(BASE, 'OPERLOG', UX(814, 'New Hire'));
ok(!!(await until(() => mineUser('user.created', '814', BASE)[0])), '... but the next user enrolled on that device is announced');

await r.post(IN, 'OPERLOG', 'OPLOG 9\t0\t2026-11-27 14:00:00\t801\t0\t0\t0\n');
const ud = await until(() => of('user.deleted').find(e => e.json.data.pin === '801' && e.json.data.device.serial === IN));
ok(ud?.goodSig && ud.json.data.deletedAt === '2026-11-27 14:00:00' && ud.json.data.deletedAtUtc === '2026-11-27T08:30:00Z' && ud.json.data.viaApi === false, 'a user deleted at the device -> user.deleted with its time (IST and UTC), viaApi false');
await r.post(IN, 'OPERLOG', UX(802, 'Api Gone')); await sleep(600);
await r.api('DELETE', `/api/users/802?devices=${IN}`);
await r.post(IN, 'OPERLOG', 'OPLOG 9\t0\t2026-11-27 14:05:00\t802\t0\t0\t0\n');
const ud2 = await until(() => of('user.deleted').find(e => e.json.data.pin === '802'));
ok(ud2?.json.data.viaApi === true, 'a delete you ordered through the API is marked viaApi true');
const nDel = of('user.deleted').length;
await r.post(IN, 'OPERLOG', 'OPLOG 9\t0\tnot-a-time\t803\t0\t0\t0\nOPLOG 9\t0\t2026-11-27 14:06:00\t0\t0\t0\t0\n'); await sleep(1500);
ok(of('user.deleted').length === nDel, 'malformed delete lines (bad time, PIN 0) are ignored');

console.log('retries and the dead list');
failFirst = 2; const nP = of('punch.created').length;
await r.post(IN, 'ATTLOG', att(32, '2026-11-27 11:00:00'));
const retried = await until(() => of('punch.created').slice(nP).filter(e => e.json.data.punch.employeePin === '32').length >= 3 && seen.at(-1).status === 200);
const mine = of('punch.created').filter(e => e.json.data.punch.employeePin === '32');
ok(!!retried && mine.map(e => e.status).join() === '500,500,200', 'two failures, then success on the third try');
ok(mine.map(e => e.headers['x-essl-delivery-attempt']).join() === '1,2,3' && new Set(mine.map(e => e.json.id)).size === 1, 'same event id every time, attempt counter 1, 2, 3');
behaviour = 'always500';
await r.post(IN, 'ATTLOG', att(33, '2026-11-27 12:00:00'));
const dead = await until(async () => (await r.api('GET', '/api/webhook/events?status=dead')).json.events.find(e => e.type === 'punch.created'), 15000);
ok(!!dead && dead.attempts === 4 && /HTTP 500/.test(dead.lastError), 'after the maximum attempts it is moved to the dead list with the reason');
const tries = of('punch.created').filter(e => e.json.data.punch.employeePin === '33').length;
behaviour = 'ok'; await sleep(2500);
ok(tries === 4 && of('punch.created').filter(e => e.json.data.punch.employeePin === '33').length === 4, 'a dead event is not retried again');
ok((await r.api('GET', '/api/webhook/events?status=bogus')).status === 400, 'listing with a bad status -> 400');

console.log('test event');
const te = await r.api('POST', '/api/webhook/test');
ok(te.status === 202 && !!te.json.eventId, 'POST /api/webhook/test queues an event');
const got = await until(() => of('webhook.test').find(e => e.json.id === te.json.eventId));
ok(got?.goodSig === true, 'and the HRMS receives it, signed');

console.log('restart in the middle of an outage');
await stopMock(); mock = null;
await r.post(IN, 'ATTLOG', att(34, '2026-11-27 13:00:00')); await sleep(800);
await r.stop();                                                              // receiver goes down with the event undelivered
await startMock();
r = await boot({ WEBHOOK_MAX_ATTEMPTS: '20' });
const revived = await until(() => of('punch.created').find(e => e.json.data.punch.employeePin === '34'), 15000);
ok(!!revived && revived.goodSig, 'an event waiting when the receiver restarted is still delivered');
await r.stop();

console.log('only the events you choose');
let before2 = seen.length;
r = await boot({ WEBHOOK_EVENTS: 'punch.created' });
await r.dev('getrequest.aspx', IN); await sleep(400);
const a3 = await r.api('POST', '/api/users', { pin: '651', name: 'Only Punches', devices: [IN], reference: 'hrms-req-003' });
await r.result(IN, cmdId(await r.dev('getrequest.aspx', IN), 'DATA UPDATE USERINFO PIN=651'), 0);
await r.post(IN, 'ATTLOG', att(35, '2026-11-27 14:00:00'));
await until(() => of('punch.created').find(e => e.json.data.punch.employeePin === '35'));
await sleep(800);
await r.post(IN, 'OPERLOG', 'USER PIN=899\tName=Quiet\tPri=0\tPasswd=\tCard=\tGrp=1\tTZ=0000000100000000\tVerify=-1\tViceCard=\tExpires=0\tStartDatetime=0\tEndDatetime=0\n'); await sleep(1200);
ok(!of('command.completed').some(e => e.json.data.command.reference === 'hrms-req-003') && !of('user.created').some(e => e.json.data.user.pin === '899'), 'WEBHOOK_EVENTS=punch.created: command results and user events are not sent');
await r.stop();

console.log('card numbers in events (only when switched on)');
const CARDU = (pin, name, card) => `USER PIN=${pin}\tName=${name}\tPri=0\tPasswd=\tCard=${card}\tGrp=1\tTZ=0000000100000000\tVerify=-1\tViceCard=\tExpires=0\tStartDatetime=0\tEndDatetime=0\n`;
r = await boot({ WEBHOOK_INCLUDE_CARD: '1' });
await r.dev('getrequest.aspx', IN); await sleep(300);
await r.post(IN, 'OPERLOG', CARDU(851, 'Card Person', '4455667'));
const cu = await until(() => of('user.created').find(e => e.json.data.user.pin === '851'));
ok(cu?.json.data.user.card === '4455667' && cu.json.data.user.cardSet === true, 'WEBHOOK_INCLUDE_CARD=1: user.created carries the card number');
await r.post(IN, 'OPERLOG', CARDU(851, 'Card Person', '9988776'));
const cu2 = await until(() => of('user.updated').find(e => e.json.data.user.pin === '851'));
ok(cu2?.json.data.changes.card.from === '4455667' && cu2.json.data.changes.card.to === '9988776' && cu2.json.data.changes.card.cardSet.to === true, '... and user.updated shows the old and new number');
await r.stop();
r = await boot();
await r.dev('getrequest.aspx', IN); await sleep(300);
await r.post(IN, 'OPERLOG', CARDU(852, 'No Card Shown', '3322110'));
const cu3 = await until(() => of('user.created').find(e => e.json.data.user.pin === '852'));
ok(cu3?.json.data.user.cardSet === true && !('card' in cu3.json.data.user) && !/3322110/.test(cu3.body), 'without the setting: cardSet only, the number is not in the event');
await r.stop();

console.log('switched off, or misconfigured');
r = await boot({ WEBHOOK_URL: '' }); await sleep(300);
const off = await r.api('POST', '/api/webhook/test');
ok(off.status === 409 && /not enabled/.test(off.json.error), 'no WEBHOOK_URL: the webhook is off and the helper calls say so');
await r.stop();
r = await boot({ WEBHOOK_SECRET: 'short' }); await sleep(300);
ok((await r.api('POST', '/api/webhook/test')).status === 409 && /WEBHOOK NOT ENABLED/.test(r.log()), 'a short WEBHOOK_SECRET keeps it off and logs why');
await r.stop();

if (mock) await stopMock();
if (kind === 'files') rmSync(process.env.DATA_DIR, { recursive: true, force: true });
console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);

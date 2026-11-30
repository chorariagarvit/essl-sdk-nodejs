// Device sync (users + biodata returned to the API caller) and the two caps (commands per poll, upload size).
//   STORAGE=files|postgres|mysql|dynamodb|mongodb (+ that backend's env)  node test/sync.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const IN = 'TBS2262800817', OUT = 'TBS2262800809', PASS = 'test-password-0123456789-abcdef';
const kind = process.env.STORAGE || 'files';
let fails = 0, base = 24000 + Math.floor(Math.random() * 400);
const ok = (c, m) => { console.log(`  ${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) fails++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
process.env.DATA_DIR ??= join(tmpdir(), 'essl-sync-data-' + process.pid);

async function boot(env = {}) {
  const work = mkdtempSync(join(tmpdir(), 'essl-sync-')); cpSync(join(ROOT, 'config.json'), join(work, 'config.json'));
  const PORT = base++, API = base++ + 300;
  const child = spawn('node', [join(ROOT, 'server.js')], { cwd: work, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(PORT), API_PORT: String(API), API_PASSWORD: PASS, API_HOST: '127.0.0.1', DIRECTION_REFRESH_SECONDS: '1', ...env } });
  let out = ''; child.stdout.on('data', d => out += d); child.stderr.on('data', d => out += d);
  for (let i = 0; ; i++) { try { if ((await fetch(`http://127.0.0.1:${API}/api/devices`)).status === 401) break; } catch {} await sleep(250); if (i > 60) { console.log(out); process.exit(1); } }
  const dev = (p, sn) => fetch(`http://127.0.0.1:${PORT}/iclock/${p}${p.includes('?') ? '&' : '?'}SN=${sn}`).then(r => r.text());
  const post = (sn, table, body) => fetch(`http://127.0.0.1:${PORT}/iclock/cdata.aspx?SN=${sn}&table=${table}`, { method: 'POST', body });
  const result = (sn, id, code) => fetch(`http://127.0.0.1:${PORT}/iclock/devicecmd.aspx?SN=${sn}`, { method: 'POST', body: `ID=${id}&Return=${code}&CMD=DATA\n` });
  const api = async (method, path, body, auth = true) => {
    const r = await fetch(`http://127.0.0.1:${API}${path}`, { method, headers: { ...(auth ? { Authorization: `Bearer ${PASS}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {} return { status: r.status, json, text };
  };
  return { PORT, dev, post, result, api, log: () => out, stop: async () => { child.kill('SIGTERM'); await sleep(500); rmSync(work, { recursive: true, force: true }); } };
}
const USER = (pin, name, pri = 0, pw = '', card = '') => `USER PIN=${pin}\tName=${name}\tPri=${pri}\tPasswd=${pw}\tCard=${card}\tGrp=1\tTZ=0000000100000000\tVerify=-1\tViceCard=\tExpires=0\tStartDatetime=0\tEndDatetime=0\n`;
const BIO = (pin, type, tmp) => `BIODATA Pin=${pin}\tNo=0\tIndex=0\tValid=1\tDuress=0\tType=${type}\tMajorVer=36\tMinorVer=1\tFormat=0\tTmp=${tmp}\n`;

// A pretend device: polls, answers queries with uploads, reports results.
function pretendDevice(r, sn, { users, faces, fingers = [], refuseFingers = false, silent = false }) {
  let stopped = false;
  (async () => {
    while (!stopped) {
      if (!silent) {
        const text = await r.dev('getrequest.aspx', sn).catch(() => '');
        for (const line of text.split('\n').filter(l => /^C:\d+:/.test(l))) {
          const [, id, cmd] = /^C:(\d+):(.*)$/.exec(line); let code = 0;
          if (cmd === 'DATA QUERY USERINFO') await r.post(sn, 'OPERLOG', users.map(u => USER(...u)).join(''));
          else if (cmd === 'DATA QUERY BIODATA Type=9') await r.post(sn, 'BIODATA', faces.map(f => BIO(f[0], 9, f[1])).join(''));
          else if (cmd === 'DATA QUERY BIODATA Type=1') { if (refuseFingers) code = -1004; else await r.post(sn, 'BIODATA', fingers.map(f => BIO(f[0], 1, f[1])).join('')); }
          await r.result(sn, id, code);
        }
      }
      await sleep(200);
    }
  })();
  return { stop: () => { stopped = true; } };
}

console.log(`\n=== sync + limits on backend: ${kind} ===`);
let r = await boot();
await r.dev('getrequest.aspx', IN); await r.dev('getrequest.aspx', OUT); await sleep(400);

console.log('validation');
ok((await r.api('POST', `/api/devices/${IN}/sync`, {}, false)).status === 401, 'sync needs the password');
ok((await r.api('POST', `/api/devices/${IN}/sync`, { wait: 0 })).status === 400, 'wait of 0 -> 400');
ok((await r.api('POST', `/api/devices/${IN}/sync`, { wait: 500 })).status === 400, 'wait over 120 -> 400');
ok((await r.api('POST', `/api/devices/${IN}/sync`, { types: ['x'] })).status === 400, 'bad types -> 400');
ok((await r.api('POST', `/api/devices/${IN}/sync`, { reference: 'x'.repeat(70) })).status === 400, 'bad reference -> 400');
ok((await r.api('POST', '/api/devices/TBSNOSUCHDEV1/sync', {})).status === 400, 'unknown device -> 400');

console.log('a user that was seen long ago and is no longer on the device');
await r.post(IN, 'OPERLOG', USER(9, 'Gone Since', 0));
await r.post(IN, 'BIODATA', BIO(9, 9, 'T0xHREZBQ0U='));
await sleep(1500);                                                            // older than the sync's half-second window
const stored0 = await r.api('GET', `/api/devices/${IN}/biodata`);
ok(stored0.json.users.some(u => u.pin === '9'), 'it is in the stored copy');

console.log('sync: users + faces + fingerprints');
const dv = pretendDevice(r, IN, { users: [[1, 'Asha Rao', 0, '', '5551234'], [2, 'Bo Singh', 0], [3, 'Admin One', 14, 'SECRET123']], faces: [[1, 'RkFDRTE='], [3, 'RkFDRTM=']], fingers: [[2, 'RklOR0VSMg==']] });
const t0 = Date.now();
const s1 = await r.api('POST', `/api/devices/${IN}/sync`, { types: [9, 1], reference: 'sync-001' });
dv.stop();
ok(s1.status === 200 && s1.json.complete === true, `200 and complete (${Date.now() - t0} ms)`);
ok(s1.json.commands.length === 3 && s1.json.commands.every(c => c.status === 'done' && c.returnCode === 0), 'three commands, all done: users, face, fingerprint');
ok(s1.json.users.map(u => u.pin).join() === '1,2,3', 'the users are exactly what the device returned (the old user 9 is not in it)');
const admin = s1.json.users.find(u => u.pin === '3');
ok(admin?.isAdmin === true && admin.privilege === 14 && admin.name === 'Admin One', 'the administrator is flagged');
ok(!/SECRET123|Passwd|raw/i.test(s1.text), 'no password or raw line anywhere in the response');
ok(s1.json.users.find(u => u.pin === '1').cardSet === true && !/5551234/.test(s1.text) && !('card' in s1.json.users[0]), 'a card shows as cardSet only; the number is not in the response by default');
const faces = s1.json.templates.filter(t => t.typeName === 'face'), fps = s1.json.templates.filter(t => t.typeName === 'fingerprint');
ok(faces.length === 2 && fps.length === 1 && s1.json.summary.faces === 2 && s1.json.summary.fingerprints === 1, 'two faces and one fingerprint, with a summary');
ok(faces.find(t => t.pin === '1')?.data === 'RkFDRTE=' && fps[0].data === 'RklOR0VSMg==' && faces[0].version === '36.1' && typeof faces[0].hash === 'string', 'each template carries its data, version and hash');
ok(s1.json.users.find(u => u.pin === '1').templates.map(t => t.typeName).join() === 'face' && s1.json.users.find(u => u.pin === '2').templates.map(t => t.typeName).join() === 'fingerprint', 'each user lists their templates');
const cs = await r.api('GET', `/api/commands/${IN}/${s1.json.commands[0].id}`);
ok(cs.json.reference === 'sync-001', 'the reference was attached to the commands');
const stored1 = await r.api('GET', `/api/devices/${IN}/biodata`);
ok(stored1.json.users.some(u => u.pin === '9') && stored1.json.stored === true, 'the stored copy still has user 9 (it is only a copy), while the sync did not');
ok(!/FACE|RkFDRTE/.test(stored1.text) && stored1.json.templates.every(t => !('data' in t)), 'the stored copy omits template data unless asked');
ok((await r.api('GET', `/api/devices/${IN}/biodata?includeData=1`)).json.templates.some(t => t.data === 'RkFDRTE='), '... and includes it with ?includeData=1');

console.log('metadata only, and a refused part');
await sleep(900);                                                             // the previous sync's entries are now outside this one's window
const dv2 = pretendDevice(r, IN, { users: [[1, 'Asha Rao', 0, '', '5551234']], faces: [[1, 'RkFDRTE=']], refuseFingers: true });
const s2 = await r.api('POST', `/api/devices/${IN}/sync`, { types: [9, 1], includeData: false, includeCard: true });
dv2.stop();
ok(s2.status === 200 && s2.json.complete && s2.json.templates.every(t => !('data' in t)) && s2.json.templates.length === 1, 'includeData:false returns metadata only');
ok(s2.json.warnings?.some(w => /refused.*-1004/.test(w)) && s2.json.commands.some(c => c.status === 'failed' && c.returnCode === -1004), 'a device that refuses the fingerprint query is reported as a warning, the rest still returned');

ok(s2.json.users[0].card === '5551234', 'includeCard:true adds the card number to the synced users');
ok((await r.api('GET', `/api/devices/${IN}/biodata?includeCard=1`)).json.users.find(u => u.pin === '1')?.card === '5551234' && !/5551234/.test((await r.api('GET', `/api/devices/${IN}/biodata`)).text), 'the stored copy shows the number only with ?includeCard=1');

console.log('two syncs at once');
await sleep(900);
const dv3 = pretendDevice(r, IN, { users: [[1, 'Asha Rao', 0], [2, 'Bo Singh', 0]], faces: [[1, 'RkFDRTE=']] });
const [c1, c2] = await Promise.all([r.api('POST', `/api/devices/${IN}/sync`, {}), r.api('POST', `/api/devices/${IN}/sync`, {})]);
dv3.stop();
ok(c1.status === 200 && c2.status === 200 && c1.json.users.length === 2 && c2.json.users.length === 2, 'both calls get a full answer (their commands do not collide)');

console.log('device that does not answer');
const t1 = Date.now();
const s3 = await r.api('POST', `/api/devices/${OUT}/sync`, { wait: 2 });
ok(s3.status === 202 && s3.json.complete === false && Date.now() - t1 < 6000 && s3.json.commands.every(c => c.status === 'pending'), 'times out after "wait" with 202 and the queued commands');
ok(/not finished in 2 s/.test(s3.json.warnings[0]) && /biodata/.test(s3.json.warnings[0]), 'and says how to get the result later');
await r.stop();

console.log('limits');
r = await boot({ COMMANDS_PER_POLL: '3', MAX_BODY_MB: '1' });
await r.dev('getrequest.aspx', IN); await sleep(300);
for (let i = 1; i <= 7; i++) await r.api('POST', '/api/users', { pin: String(700 + i), name: `Bulk ${i}`, devices: [IN] });
const polls = []; for (let i = 0; i < 4; i++) polls.push((await r.dev('getrequest.aspx', IN)).split('\n').filter(l => /^C:/.test(l)).length);
ok(polls.join() === '3,3,1,0', `7 queued commands are handed out 3 per poll (COMMANDS_PER_POLL=3): ${polls.join(',')}`);
const big = await fetch(`http://127.0.0.1:${r.PORT}/iclock/cdata.aspx?SN=${IN}&table=ATTLOG`, { method: 'POST', body: 'x'.repeat(1.5 * 1024 * 1024) }).then(x => x.status).catch(() => 'closed');
ok(big === 413 || big === 'closed', `an upload over the cap is refused (${big})`);
ok((await r.dev('iclock/ping'.replace('iclock/', ''), IN).catch(() => '')).trim() === 'OK' || (await (await fetch(`http://127.0.0.1:${r.PORT}/iclock/ping`)).text()).trim() === 'OK', 'the receiver is still serving afterwards');
ok(/REJECTED: POST .* is over/.test(r.log()), 'and the rejection is logged');
const small = await fetch(`http://127.0.0.1:${r.PORT}/iclock/cdata.aspx?SN=${IN}&table=ATTLOG`, { method: 'POST', body: '1\t2026-11-27 10:00:00\t255\t15\t0\t0\t0\t0\t0\t0\t\n'.repeat(100) });
ok(small.status === 200, 'a normal upload is still accepted');
await r.stop();

if (kind === 'files') rmSync(process.env.DATA_DIR, { recursive: true, force: true });
console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);

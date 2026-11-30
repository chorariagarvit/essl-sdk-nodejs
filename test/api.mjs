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

console.log('access control');
ok((await api('GET', '/api/devices', null, null)).status === 401, 'no password -> 401');
ok((await api('GET', '/api/devices', null, 'wrong-password-wrong-password')).status === 401, 'wrong password -> 401');
const basic = await fetch(`http://127.0.0.1:${API}/api/devices`, { headers: { Authorization: 'Basic ' + Buffer.from('anyone:' + KEY).toString('base64') } });
ok(basic.status === 200, 'HTTP Basic auth with the same password works (user name ignored)');
const basicBad = await fetch(`http://127.0.0.1:${API}/api/devices`, { headers: { Authorization: 'Basic ' + Buffer.from('anyone:nope').toString('base64') } });
ok(basicBad.status === 401, 'HTTP Basic with a wrong password -> 401');
const dv = await api('GET', '/api/devices');
ok(dv.status === 200 && dv.json.devices.length >= 2, 'the right password lists the devices');
const onDevicePort = await (await fetch(`http://127.0.0.1:${PORT}/api/users`)).text();
ok(onDevicePort.trim() === 'OK', 'the API is NOT reachable on the device port');

console.log('add user (only where missing)');
ok((await api('POST', '/api/users', { pin: 'abc', name: 'x' })).status === 400, 'bad pin -> 400');
ok((await api('POST', '/api/users', { pin: '501', name: 'a'.repeat(18) })).status === 400, 'name over 17 characters -> 400');
ok((await api('POST', '/api/users', { pin: '501', name: 'a=b' })).status === 400, 'name with "=" -> 400');
ok((await api('POST', '/api/users', { pin: '501', devices: ['NOSUCHDEVICE'] })).status === 400, 'unknown device -> 400');
await drain();
const add = await api('POST', '/api/users', { pin: '501', name: 'Api User', card: '12345' });
ok(add.status === 202 && add.json.results[IN].status === 'queued' && add.json.results[OUT].status === 'queued', 'queued for both devices');
const inCmd = await dev('getrequest.aspx', IN), outCmd = await dev('getrequest.aspx', OUT);
ok(/DATA UPDATE USERINFO PIN=501\tName=Api User\tPri=0\tPasswd=\tCard=12345/.test(inCmd) && /PIN=501/.test(outCmd), 'both devices receive the add command');
ok((await api('POST', '/api/users', { pin: '501', name: 'Api User' })).json.results[IN].status === 'already-queued', 'repeat while the first is still in flight is not queued twice');
await result(IN, add.json.results[IN].commandId, 0); await result(OUT, add.json.results[OUT].commandId, 0);        // real devices report a result
await up(IN, 'OPERLOG', USER(501, 'Api User')); await up(OUT, 'OPERLOG', USER(501, 'Api User'));       // the devices now report the user
await sleep(300); await drain();
const again = await api('POST', '/api/users', { pin: '501', name: 'Other Name' });
ok(again.status === 200 && again.json.results[IN].status === 'exists' && again.json.results[OUT].status === 'exists', 'add again -> "exists" on both, nothing queued');
ok((await dev('getrequest.aspx', IN)).trim() === 'OK', '... and the device got no command');

console.log('update user');
const upd = await api('PUT', '/api/users/501', { name: 'New Name' });
ok(upd.status === 202 && upd.json.results[IN].status === 'queued', 'update queued where the user exists');
const updCmd = await dev('getrequest.aspx', IN);
ok(/PIN=501\tName=New Name\tPri=0\tPasswd=\tCard=\tGrp=1/.test(updCmd), 'the update keeps the other fields (privilege, group, ...)');
ok((await api('PUT', '/api/users/501', { name: 'Api User' }, KEY)).status !== 400, 'update accepted');
ok((await api('PUT', '/api/users/777', { name: 'Nobody' })).json.results[IN].status === 'missing', 'update of a missing user -> "missing" (not created)');
ok((await api('PUT', '/api/users/777', { name: 'Nobody', upsert: true })).json.results[IN].status === 'added', '... unless upsert=true');
ok((await api('PUT', '/api/users/501', {})).status === 400, 'update with nothing to change -> 400');
await drain();

console.log('read users (no secrets)');
const one = await api('GET', '/api/users/501');
ok(one.status === 200 && one.json.devices[IN] && !/Passwd|raw|Tmp/i.test(one.text), 'user view lists devices and contains no password / raw line');
ok((await api('GET', '/api/users/424242')).status === 404, 'unknown user -> 404');

console.log('card numbers (only on request)');
await up(IN, 'OPERLOG', 'USER PIN=520\tName=Card Holder\tPri=0\tPasswd=\tCard=7788991\tGrp=1\tTZ=0000000100000000\tVerify=-1\tViceCard=\tExpires=0\tStartDatetime=0\tEndDatetime=0\n'); await sleep(400);
const cd = await api('GET', '/api/users/520');
ok(cd.json.devices[IN].cardSet === true && !('card' in cd.json.devices[IN]) && !/7788991/.test(cd.text), 'by default only "cardSet" is shown, never the number');
const cc = await api('GET', '/api/users/520?includeCard=1');
ok(cc.json.devices[IN].card === '7788991', '?includeCard=1 adds the card number');
ok((await api('GET', '/api/users?includeCard=1')).json.users.find(u => u.pin === '520')?.devices[IN].card === '7788991' && !/7788991/.test((await api('GET', '/api/users')).text), 'the same on the list: number only with includeCard');
ok((await api('GET', '/api/users/501?includeCard=1')).json.devices[IN].card === null, 'a user without a card shows card: null when asked');

console.log('delete user');
await up(IN, 'OPERLOG', USER(900, 'Boss', 14));
ok((await api('DELETE', '/api/users/900')).json.results[IN].status === 'refused', 'deleting an administrator is refused by default');
ok((await api('DELETE', '/api/users/900?devices=' + IN + '&allowAdmin=1')).json.results[IN].status === 'queued', '... allowed with allowAdmin=1');
await drain();
const del = await api('DELETE', '/api/users/501');
ok(del.status === 202 && del.json.results[IN].status === 'queued' && del.json.results[OUT].status === 'queued', 'delete queued on both devices');
ok(/DATA DEL_USER PIN=501/.test(await dev('getrequest.aspx', IN)) && /DATA DEL_USER PIN=501/.test(await dev('getrequest.aspx', OUT)), 'both devices receive DEL_USER');
await up(IN, 'OPERLOG', USER(501, 'Api User')); await sleep(300);                                          // a device that has not yet processed the delete uploads the user again
ok((await dev('getrequest.aspx', OUT)).trim() === 'OK', 'a still-present copy is NOT relayed back to the other device');
ok((await api('GET', '/api/users/501')).status === 404, 'and it is not stored again');
ok((await api('DELETE', '/api/users/501')).status === 404, 'delete of an unknown user -> 404');
ok((await api('POST', '/api/users', { pin: '501', name: 'Back Again' })).status === 202, 'adding the user again is allowed (marker cleared)');
await drain();

console.log('templates');
await up(IN, 'BIODATA', BIO(777)); await sleep(300); await drain();
const tl = await api('GET', `/api/devices/${IN}/templates`);
ok(tl.status === 200 && tl.json.templates.some(t => t.pin === '777' && t.type === 9) && !/QUJD/.test(tl.text), 'template list shows metadata only');
const one2 = await api('GET', `/api/devices/${IN}/templates/${encodeURIComponent('777:9:0:0')}`);
ok(one2.status === 200 && /QUJD777/.test(one2.json.template), 'a single template can be fetched with its data');
const dl = await api('POST', `/api/devices/${IN}/templates/download`, {});
const dlPoll = await dev('getrequest.aspx', IN);
if (process.env.DEBUG_API) console.log('   DEBUG download:', dl.status, JSON.stringify(dl.json), '| device polled:', JSON.stringify(dlPoll.replace(/\t/g, ' ').slice(0, 200)));
ok(dl.status === 202 && dl.json.queued[0].status === 'queued' && /DATA QUERY BIODATA Type=9/.test(dlPoll), 'download (face) queues a device upload');
const dlfp = await api('POST', `/api/devices/${OUT}/templates/download`, { types: [1, 9] });
const outQ = await dev('getrequest.aspx', OUT);
ok(/Type=1/.test(outQ) && /Type=9/.test(outQ), 'download with fingerprint + face types queues both');
ok((await api('POST', `/api/devices/${IN}/templates/download`, { types: ['x'] })).status === 400, 'bad type -> 400');
ok((await api('POST', '/api/templates/download', {})).status === 202, 'download from all registered devices');
await drain();

console.log('naming devices (for a frontend)');
const NEWDEV = 'TBSNEWDEV0001';
await dev('getrequest.aspx', NEWDEV); await sleep(400);
let un = await api('GET', '/api/devices?unassigned=1');
const nd = un.json.devices.find(d => d.serial === NEWDEV);
ok(un.status === 200 && nd && nd.assigned === false && nd.registered === false && nd.name === null && nd.direction === null, 'a device that just connected is listed as unassigned');
ok(un.json.devices.every(d => d.assigned === false), '?unassigned=1 lists only unassigned devices');
ok(['serial', 'name', 'direction', 'assigned', 'registered', 'address', 'model', 'firmware', 'users', 'ip', 'lastSeen'].every(k => k in nd), 'each device carries serial, name, direction, assigned, registered, address, model, firmware, users, ip, lastSeen');
ok((await api('PUT', `/api/devices/${NEWDEV}`, {})).status === 400, 'naming with nothing to set -> 400');
ok((await api('PUT', `/api/devices/${NEWDEV}`, { name: '   ' })).status === 400, 'a blank name -> 400');
ok((await api('PUT', `/api/devices/${NEWDEV}`, { name: 'x'.repeat(61) })).status === 400, 'a name over 60 characters -> 400');
ok((await api('PUT', `/api/devices/${NEWDEV}`, { direction: 'SIDEWAYS' })).status === 400, 'a direction other than IN / OUT -> 400');
ok((await api('PUT', '/api/devices/192.0.2.77:4370', { name: 'Ghost' })).status === 400, 'an address nobody has connected from -> 400');
const named = await api('PUT', `/api/devices/${NEWDEV}`, { name: 'Back Door', direction: 'OUT' });
ok(named.status === 200 && named.json.assigned === true && named.json.registered === true && named.json.existed === true, 'naming a device assigns it and registers it at once');
const after = (await api('GET', '/api/devices')).json.devices.find(d => d.serial === NEWDEV);
ok(after.name === 'Back Door' && after.direction === 'OUT' && after.registered === true && after.assigned === true, 'the list shows the new name and direction');
ok(!(await api('GET', '/api/devices?unassigned=1')).json.devices.some(d => d.serial === NEWDEV), 'it no longer appears under unassigned');
const spare = await api('PUT', '/api/devices/TBSNEVERSEEN01', { name: 'Spare', direction: 'IN' });
ok(spare.status === 200 && spare.json.existed === false && spare.json.assigned === true, 'a serial that has not connected yet can be set up in advance');
ok((await api('GET', '/api/devices')).json.devices.some(d => d.serial === 'TBSNEVERSEEN01' && d.name === 'Spare'), '... and it is listed');
const rename = await api('PUT', `/api/devices/${NEWDEV}`, { name: 'Back Door (new)' });
ok(rename.status === 200 && rename.json.direction === 'OUT' && rename.json.name === 'Back Door (new)', 'renaming keeps the direction');
const unauth = await fetch(`http://127.0.0.1:${API}/api/devices/${NEWDEV}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Hacked' }) });
ok(unauth.status === 401 && (await api('GET', '/api/devices')).json.devices.find(d => d.serial === NEWDEV).name === 'Back Door (new)', 'naming without the password is refused and changes nothing');

console.log('command status');
const c = await api('POST', '/api/users', { pin: '502', name: 'Status Test', devices: [IN] });
const id = c.json.results[IN].commandId;
ok((await api('GET', `/api/commands/${IN}/${id}`)).json.status === 'pending', 'status is "pending" before the device polls');
await dev('getrequest.aspx', IN); ok((await api('GET', `/api/commands/${IN}/${id}`)).json.status === 'sent', '"sent" after the device polls');
await result(IN, id, 0); await sleep(300);
const fin = (await api('GET', `/api/commands/${IN}/${id}`)).json;
ok(fin.status === 'done' && fin.returnCode === 0 && !('command' in fin), '"done" with return code 0, and the command text is not exposed');
ok((await api('GET', `/api/commands/${IN}/99999999`)).status === 404, 'unknown command -> 404');

child.kill('SIGTERM'); await sleep(400);
rmSync(work, { recursive: true, force: true });
console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
if (fails) console.log(out.split('\n').filter(l => /ERROR|FAILED|Error/.test(l)).slice(0, 6).join('\n'));
process.exit(fails ? 1 : 0);

// eSSL/ZKTeco push (ADMS) receiver. Node 18+.
// Devices call: GET /iclock/cdata (handshake), POST /iclock/cdata?table=ATTLOG|OPERLOG|BIODATA,
// GET /iclock/getrequest (command poll), POST /iclock/devicecmd (command results).
// Storage is pluggable (STORAGE=files|dynamodb|postgres): see storage/.
import http from 'node:http';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { judge, toMs } from './dedupe.js';
import { createStorage } from './storage/index.js';
import { loadDeviceMap, ipOf } from './devices-env.js';
import { createWebhook } from './webhook.js';
import { toUtcIso, parseTemplateLine, webhookMode, splitAttlogLine } from './storage/common.js';
import { DEVICE_UTC_OFFSET } from './device-time.js';

let WEBHOOK_MODE;
try { WEBHOOK_MODE = webhookMode(); } catch (e) { console.error(e.message); process.exit(1); }       // WEBHOOK=yes: webhook-only, no database
const PORT = Number(process.env.PORT || 8081);
// Limits (measured on the real devices, see docs/deployment.md): a device answered 60 commands from one poll; the eSSL web software hands over 20 users per poll.
// Older fingerprint devices (no BIODATA): the command that puts a fingerprint on a device. The eSSL web software sends "DATA FP PIN=...".
// UNVERIFIED on hardware: if a device answers -1004 to it, set FP_COMMAND_PREFIX to what that firmware expects.
const FP_COMMAND_PREFIX = process.env.FP_COMMAND_PREFIX || 'DATA FP';
// What the device is told to upload by itself. Older fingerprint devices only push users and fingerprints when this includes EnrollUser ChgUser EnrollFP ChgFP.
const HANDSHAKE_TRANSFLAG = process.env.HANDSHAKE_TRANSFLAG || 'TransData AttLog OpLog';
const COMMANDS_PER_POLL = Math.max(1, Number(process.env.COMMANDS_PER_POLL || 50));
// A command handed out with no answer within COMMAND_TIMEOUT_SECONDS (power or network lost, reply lost) is handed out again; after
// COMMAND_MAX_ATTEMPTS unanswered deliveries it is marked failed. 0 switches this off (an unanswered command then stays "sent" forever).
const COMMAND_TIMEOUT_SECONDS = Math.max(0, Number(process.env.COMMAND_TIMEOUT_SECONDS ?? 300) || 0);
const COMMAND_MAX_ATTEMPTS = Math.max(1, Math.floor(Number(process.env.COMMAND_MAX_ATTEMPTS ?? 3)) || 3);
const MAX_BODY_BYTES = Math.max(1, Number(process.env.MAX_BODY_MB || 8)) * 1024 * 1024;     // the largest real upload seen was 69 KB
const CONFIG = (() => { try { return JSON.parse(readFileSync('config.json', 'utf8')); } catch { return { directions: {} }; } })();
// Duplicate-punch window (seconds): same user + same device within this window of an accepted punch is not stored as a punch.
const DUP_SECONDS = Number(process.env.DUPLICATE_PUNCH_SECONDS ?? CONFIG.duplicatePunchSeconds ?? 60);
const dirs = new Map(Object.entries(CONFIG.directions || {}));          // serial -> IN | OUT  (a device with a direction is "registered")
const directionOf = sn => dirs.get(sn) ?? 'UNKNOWN';
const deviceMap = loadDeviceMap();                                        // DEVICES env: the devices this deployment manages (ip:port + serial)
const isRegistered = sn => dirs.has(sn) || deviceMap.bySerial.has(sn);
// Optional: refuse a DEVICES serial that connects from any other public IP (see docs/deployment.md before enabling: needs the real client IP)
const ENFORCE_DEVICE_IP = process.env.ENFORCE_DEVICE_IP === '1', TRUST_PROXY = process.env.TRUST_PROXY === '1';
const clientIp = req => ((TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '').replace('::ffff:', '');
// Unregistered devices are ignored (recorded in the raw log so you can see the serial, but not served) once ANY device is registered.
// REGISTERED_ONLY=1 forces that on, REGISTERED_ONLY=0 forces it off. Without it nobody could post punches or poll commands just by knowing a serial.
const REGISTERED_ENV = process.env.REGISTERED_ONLY;
const registeredOnly = () => REGISTERED_ENV === '1' || (REGISTERED_ENV !== '0' && (dirs.size > 0 || deviceMap.list.length > 0));
const storage = await createStorage();

// Directions live with the device record (set with set-device.js); config.json only seeds devices that have none.
async function refreshDirections() {
  for (const [sn, d] of Object.entries(await storage.listDevices())) if (d.direction && d.direction !== 'UNKNOWN') dirs.set(sn, d.direction);
}
await refreshDirections();
{ const known = await storage.listDevices();
  for (const [sn, dir] of Object.entries(CONFIG.directions || {})) if (!known[sn]?.direction || known[sn].direction === 'UNKNOWN') await storage.setDevice(sn, { direction: dir }); }
{ const known = await storage.listDevices();
  for (const d of deviceMap.list) {
    const have = known[d.serial] || {};
    if ((d.direction && !have.direction) || (d.name && !have.name)) await storage.setDevice(d.serial, { direction: have.direction ? undefined : d.direction ?? undefined, name: have.name ? undefined : d.name ?? undefined });
    if (d.direction && !dirs.has(d.serial)) dirs.set(d.serial, d.direction);
  }
  if (deviceMap.list.length) console.log(`DEVICES: ${deviceMap.list.map(d => `${d.address}=${d.serial}`).join(', ')}${ENFORCE_DEVICE_IP ? ' (public IP enforced)' : ''}`); }
setInterval(() => refreshDirections().catch(e => console.error('refresh failed', e.message)), Number(process.env.DIRECTION_REFRESH_SECONDS || 60) * 1000).unref();

// --- webhook (off unless WEBHOOK_URL + WEBHOOK_SECRET are set; see webhook.js and docs/webhooks.md) ---
const hook = createWebhook({ storage });
if (WEBHOOK_MODE && !hook.enabled) {                                  // without a working webhook this mode would silently throw everything away
  console.error('WEBHOOK=yes needs a working webhook: set WEBHOOK_URL (https://...) and WEBHOOK_SECRET (at least 16 characters).');
  process.exit(1);
}
// In webhook-only mode a restart loses what the receiver knew about each device's users and faces, so each device is asked once, when it
// first connects, to upload them again. That upload is a re-load, not new enrolments: no user events for a couple of minutes.
// The quiet period ends as soon as the device has answered all three queries (plus a few seconds for the data to land), not after a fixed 2 minutes,
// so a real enrolment right after a restart is no longer swallowed for long. 2 minutes stays as the upper limit if the device never answers.
const warmed = new Set(), warmUntil = new Map(), warmIds = new Map();     // warmIds: serial -> command ids still unanswered
function warmAnswered(sn, id) {
  const ids = warmIds.get(sn); if (!ids?.delete(String(id)) || ids.size) return;
  warmUntil.set(sn, Math.min(warmUntil.get(sn) ?? 0, Date.now() + 5000));
}
async function warmUp(sn) {
  if (!WEBHOOK_MODE || warmed.has(sn)) return;
  warmed.add(sn); warmUntil.set(sn, Date.now() + 120000);
  const ids = new Set();
  for (const [cmd, key] of [['DATA QUERY USERINFO', 'warm:users'], ['DATA QUERY BIODATA Type=9', 'warm:bio9'], ['DATA QUERY BIODATA Type=1', 'warm:bio1']]) {
    const id = await storage.enqueue(sn, cmd, key, 'relay'); if (id != null) ids.add(String(id));
  }
  warmIds.set(sn, ids);
  console.log(`webhook mode: asked ${sn} to upload its users and biodata (rebuilding what a restart forgot)`);
}
let devCache = { at: 0, list: {} };
async function deviceView(sn) {
  if (Date.now() - devCache.at > 30000) devCache = { at: Date.now(), list: await storage.listDevices() };
  const d = devCache.list[sn] || {}, e = deviceMap.bySerial.get(sn), dir = directionOf(sn);
  return { serial: sn, name: d.name || e?.name || null, direction: dir === 'UNKNOWN' ? null : dir, address: e?.address || null };
}
// Queue an event for the HRMS. Never lets a webhook problem break the device's request.
async function announce(type, build) {
  if (!hook.enabled || !hook.events.includes(type)) return;
  try { const data = await build(); if (data) await hook.emit(type, data); }
  catch (e) { console.error(`webhook: could not queue ${type}: ${e.message}`); }
}

// command.completed: only for commands that came through the API (not the relay's own housekeeping). returnCode null with status
// "failed" means the device never answered (see resendUnanswered).
async function announceCommand(sn, id) {
  await announce('command.completed', async () => {
    const c = await storage.getCommand(sn, id);
    return c && c.source === 'api' ? { device: await deviceView(sn), command: { id: c.id, type: c.type, status: c.status, returnCode: c.returnCode,
      ...(c.status === 'failed' && c.returnCode == null ? { error: 'no answer from the device' } : {}), unanswered: c.unanswered ?? 0,
      reference: c.reference ?? null, queuedAt: c.queuedAt, doneAt: c.doneAt } } : null;
  });
}

// Before a device is handed new work: what it was given earlier and never answered goes back in line (or, after the last attempt, fails).
// Checked when the device polls, at most every 30 s per device: a device that is offline has nothing to re-send to.
const lastResend = new Map(); let resendWarned = 0;
async function resendUnanswered(sn) {
  if (!COMMAND_TIMEOUT_SECONDS || !sn) return;
  if (Date.now() - (lastResend.get(sn) ?? 0) < Math.min(30, COMMAND_TIMEOUT_SECONDS) * 1000) return;
  lastResend.set(sn, Date.now());
  let r;
  try { r = await storage.requeueStale(sn, { timeoutSeconds: COMMAND_TIMEOUT_SECONDS, maxAttempts: COMMAND_MAX_ATTEMPTS }); }
  catch (e) {          // never let this stop the device getting its commands (e.g. a database not yet upgraded with the unanswered column)
    if (Date.now() - resendWarned > 3600000) { resendWarned = Date.now(); console.error(`QUEUE: cannot re-send unanswered commands (${e.message}). PostgreSQL / MySQL: run db/schema/<database>.sql again (or db/005_command_unanswered.sql) to add the unanswered column.`); }
    return;
  }
  if (r.requeued.length) console.warn(`RESEND ${sn}: no answer within ${COMMAND_TIMEOUT_SECONDS}s to ${r.requeued.map(id => `C:${id}`).join(' ')}: handing out again`);
  for (const id of r.failed) {
    console.error(`GAVE UP ${sn}: C:${id} handed out ${COMMAND_MAX_ATTEMPTS} times with no answer: marked failed`);
    warmAnswered(sn, id);
    await announceCommand(sn, id);
  }
}

// Enrollment photos (USERPIC / BIOPHOTO) are never used here, so they are not stored: keep the line, drop the base64 image.
// Templates are passed on whole: the files backend keeps them in data/raw.jsonl (the complete record, next to data/templates.json);
// the database backends log metadata only and redact templates themselves (RAW_LOG_BODY=1).
const redactPhotos = body => body.replace(/^((?:USERPIC|BIOPHOTO)\b[^\n]*?\bContent=)[^\t\n]*/gm, (_, head) => `${head}<redacted>`);
// A command poll with nothing in it is most of the traffic (a device polls every few seconds) and says nothing a device record does not:
// not written to the raw log unless RAW_LOG_POLLS=1.
const RAW_LOG_POLLS = process.env.RAW_LOG_POLLS === '1';

// Throttle device bookkeeping: devices poll every few seconds, a write per poll is wasteful on a database.
const lastTouch = new Map();
async function touchDevice(sn, ip, info) {
  if (!sn) return;
  const prev = lastTouch.get(sn), nowMs = Date.now();
  if (prev && prev.ip === ip && prev.info === info && nowMs - prev.at < 30000) return;
  lastTouch.set(sn, { ip, info, at: nowMs });
  await storage.touchDevice(sn, { ip, info });
}

// The devices do NOT upload a new enrollment by themselves: they only append a line to their operation log
// (OPLOG <code> <admin> <time> <pin> ...). So when that log says a user/face/card changed, ask the device to
// upload what it now holds (read-only queries); recordUpload() then runs the relay on the result.
//   30 enroll user, 36 other user info, 68/69 user photo, 70 name, 71 permissions, 100 RF card, 101 ?, 114 face
const SYNC_OPS = new Set(['30', '36', '68', '69', '70', '71', '100', '101', '114']);
const FINGER_OPS = new Set(['6', '31']);                               // 6 enroll a fingerprint, 31 change a fingerprint's attributes
const QUIET_OPS = new Set(['0', '1', '3', '4', '5', '21', '29', '34']);   // power on/off, alarms, menu, settings, time, unlock, anti-passback: nothing to copy
async function onOpLog(sn, body) {
  for (const line of body.split('\n').map(l => l.trim()).filter(l => l.startsWith('OPLOG'))) {
    const f = line.split('\t'), op = f[0].split(' ')[1], pin = (f[3] || '').trim();
    const finger = FINGER_OPS.has(op);
    if (!SYNC_OPS.has(op) && !finger) { if (!QUIET_OPS.has(op)) console.log(`OPLOG op=${op} pin=${pin} on ${sn}: not acted on (if this was a card or fingerprint change, tell the maintainer the code)`); continue; }
    if (/^[A-Za-z0-9]{1,14}$/.test(pin) && pin !== '0') await storage.enqueue(sn, `DATA QUERY USERINFO PIN=${pin}`, `q:user:${pin}`, 'relay');
    if (await storage.enqueue(sn, `DATA QUERY BIODATA Type=${finger ? 1 : 9}`, finger ? 'q:bio:1' : 'q:bio', 'relay')) console.log(`CHANGE op=${op} pin=${pin} on ${sn}: asking it to upload`);
  }
}

// --- changes made at the device itself, reported to the HRMS (webhook events user.created / user.updated / biometric.enrolled / user.deleted) ---
const TYPE_NAME = { 1: 'fingerprint', 9: 'face' };
// Card numbers are identifiers that can be cloned: only sent when you ask (WEBHOOK_INCLUDE_CARD=1). `cardSet` (yes / no) is always sent.
const WEBHOOK_INCLUDE_CARD = process.env.WEBHOOK_INCLUDE_CARD === '1';
const userView = (u, types) => ({ pin: u.pin, name: u.name || '', privilege: Number(u.pri) || 0, isAdmin: (Number(u.pri) || 0) > 0, cardSet: !!u.card, ...(WEBHOOK_INCLUDE_CARD ? { card: u.card || null } : {}), group: Number(u.grp) || 1,
  templates: [...types].map(t => ({ type: Number(t), typeName: TYPE_NAME[t] ?? `type-${t}` })) });
const typesOf = (bio, pin) => new Set(Object.values(bio).filter(b => b.pin === pin).map(b => b.type));

// users: [{pin,name,pri,card,grp}] and templates: [{key,pin,type,hash,line}] that the device has just uploaded; `before` = everything saved before this upload.
async function announceDeviceChanges(sn, before, users, templates) {
  const mine = before[sn] || { users: {}, bio: {} };
  if ((warmUntil.get(sn) ?? 0) > Date.now()) { console.log(`webhook: ${sn} is re-loading after a restart: no user events for this upload`); return; }
  // The first time a device is seen with several users at once is a baseline load (an existing device being connected), not enrolments: no events.
  if (!Object.keys(mine.users).length && !Object.keys(mine.bio).length && (users.length > 1 || templates.length > 1)) {
    console.log(`webhook: baseline load from ${sn} (${users.length} users, ${templates.length} templates): no user events (use POST /api/devices/{device}/sync to read it)`); return;
  }
  const others = Object.entries(before).filter(([s]) => s !== sn).map(([, d]) => d);
  const device = await deviceView(sn);
  for (const u of users) {
    const old = mine.users[u.pin], types = typesOf(mine.bio, u.pin);
    if (!old) {
      await announce('user.created', async () => ({ device, user: userView(u, types), firstSeenAnywhere: !others.some(d => d.users[u.pin]) }));
    } else {
      const changes = {};
      if ((old.name || '') !== (u.name || '')) changes.name = { from: old.name || '', to: u.name || '' };
      if ((Number(old.pri) || 0) !== (Number(u.pri) || 0)) changes.privilege = { from: Number(old.pri) || 0, to: Number(u.pri) || 0 };
      if ((old.card || '') !== (u.card || '')) changes.card = { cardSet: { from: !!old.card, to: !!u.card }, ...(WEBHOOK_INCLUDE_CARD ? { from: old.card || null, to: u.card || null } : {}) };       // the numbers only with WEBHOOK_INCLUDE_CARD=1
      if ((Number(old.grp) || 1) !== (Number(u.grp) || 1)) changes.group = { from: Number(old.grp) || 1, to: Number(u.grp) || 1 };
      if (Object.keys(changes).length) await announce('user.updated', async () => ({ device, user: userView(u, types), changes }));
    }
  }
  for (const t of templates) {
    const old = mine.bio[t.key];
    if (old && old.hash === t.hash) continue;                                                // the same template again: nothing new
    const p = parseTemplateLine(t.line);
    await announce('biometric.enrolled', async () => ({ device, pin: t.pin,
      template: { key: t.key, type: Number(t.type), typeName: TYPE_NAME[t.type] ?? `type-${t.type}`, hash: t.hash, version: p.version, wireFormat: p.wireFormat },
      replaced: !!old, firstSeenAnywhere: !others.some(d => Object.values(d.bio).some(b => b.pin === t.pin && b.type === t.type)) }));
  }
}

// "Delete a user" (operation code 9) in a device's operation log. The device's own list is the truth, so only the event is sent: the receiver's
// saved copy is left alone (removing it would make the relay put the user straight back from another device).
async function announceDeviceDeletes(sn, body) {
  if (!hook.enabled || !hook.events.includes('user.deleted')) return;
  const gone = await storage.deletedPins();
  for (const line of body.split('\n').map(l => l.trim()).filter(l => l.startsWith('OPLOG 9\t'))) {
    const f = line.split('\t'), pin = (f[3] || '').trim(), at = (f[2] || '').trim();
    if (!/^[A-Za-z0-9]{1,14}$/.test(pin) || pin === '0' || !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(at)) continue;
    await announce('user.deleted', async () => ({ device: await deviceView(sn), pin, deletedAt: at, deletedAtUtc: toUtcIso(at), viaApi: gone.has(pin) }));
  }
}

async function recordUpload(sn, table, body) {
  if (table === 'OPERLOG') await announceDeviceDeletes(sn, body);
  if (table === 'OPERLOG' && process.env.RELAY !== 'off') await onOpLog(sn, body);
  const kv = l => Object.fromEntries(l.split('\t').map(x => { const i = x.indexOf('='); return [x.slice(0, i), x.slice(i + 1)]; }));
  const users = [], templates = [];
  for (const line of body.split('\n').map(l => l.trim()).filter(Boolean)) {
    if (table === 'OPERLOG' && line.startsWith('USER ')) {
      const f = kv(line.slice(5)); users.push({ pin: f.PIN, name: f.Name, pri: f.Pri, card: f.Card, grp: f.Grp, raw: line.slice(5) });
    } else if (table === 'OPERLOG' && line.startsWith('FP ')) {
      // older devices: one line per finger, "FP PIN=5<TAB>FID=0<TAB>Size=..<TAB>Valid=1<TAB>TMP=<base64>". Same key scheme as BIODATA type 1: pin:1:<finger>:0
      const f = kv(line.slice(3));
      if (/^\d{1,24}$/.test(f.PIN || '') && /^\d{1,2}$/.test(f.FID || '') && f.TMP)
        templates.push({ key: `${f.PIN}:1:${f.FID}:0`, pin: f.PIN, type: '1', no: f.FID, index: '0', hash: createHash('sha1').update(f.TMP).digest('hex').slice(0, 10), line });
    } else if (table === 'BIODATA' && line.startsWith('BIODATA ')) {
      const f = kv(line.slice(8));
      templates.push({ key: `${f.Pin}:${f.Type}:${f.No}:${f.Index}`, pin: f.Pin, type: f.Type, no: f.No, index: f.Index,
        hash: createHash('sha1').update(f.Tmp || '').digest('hex').slice(0, 10), line: line.slice(8) });
    }
  }
  const gone = await storage.deletedPins();                      // users just deleted through the API: do not store them again
  const keepU = users.filter(u => !gone.has(u.pin)), keepT = templates.filter(t => !gone.has(t.pin));
  // for the webhook: what was saved before this upload (only read when the webhook wants these events)
  const wantsChanges = hook.enabled && ['user.created', 'user.updated', 'biometric.enrolled'].some(t => hook.events.includes(t));
  const before = wantsChanges && (keepU.length || keepT.length) ? await storage.getInventory() : null;
  if (keepU.length || keepT.length) await storage.saveUpload(sn, { users: keepU, templates: keepT });
  if (before) await announceDeviceChanges(sn, before, keepU, keepT);
  await relay(sn);
}

// --- add-only relay: anything one device has and another lacks is queued for the other. Never overwrites existing templates. ---
const targetsOf = async fromSn => Object.keys(await storage.listDevices()).filter(sn => sn !== fromSn && (!registeredOnly() || isRegistered(sn)));

async function relayPair(inv, fromSn, toSn, gone = new Set()) {
  const from = inv[fromSn], to = inv[toSn] ?? { users: {}, bio: {} };
  if (!from) return;
  for (const [pin, u] of Object.entries(from.users)) {
    if (gone.has(pin)) continue;
    const t = to.users[pin];
    if (!t || (!t.name && u.name)) {                       // missing user, or target has no name yet
      if (await storage.enqueue(toSn, `DATA UPDATE USERINFO ${u.raw}`, `user:${pin}:${u.name}`, 'relay')) console.log(`RELAY user ${pin} ${fromSn} -> ${toSn}`);
    }
    else if (u.card && !t.card && t.raw) {                  // card added on one device: fill the gap on the other (never replaces a card it already has)
      const raw = t.raw.split('\t').map(x => (x.startsWith('Card=') ? `Card=${u.card}` : x)).join('\t');
      if (await storage.enqueue(toSn, `DATA UPDATE USERINFO ${raw}`, `card:${pin}:${u.card}`, 'relay')) console.log(`RELAY card of ${pin} ${fromSn} -> ${toSn}`);
    }
  }
  for (const [key, b] of Object.entries(from.bio)) {
    if (gone.has(b.pin)) continue;
    if (to.bio[key]) continue;                              // target already has one: never overwrite
    if (!to.users[b.pin] && !from.users[b.pin]) continue;
    const line = await storage.getTemplateLine(fromSn, key);
    const cmd = line && (line.startsWith('FP ') ? `${FP_COMMAND_PREFIX} ${line.slice(3)}` : `DATA UPDATE BIODATA ${line}`);
    if (cmd && await storage.enqueue(toSn, cmd, `bio:${key}`, 'relay')) console.log(`RELAY template ${key} ${fromSn} -> ${toSn}`);
  }
}
async function relay(fromSn) {                              // fromSn just uploaded: copy what the others lack
  if (process.env.RELAY === 'off') return;
  const inv = await storage.getInventory(), gone = await storage.deletedPins();
  for (const toSn of await targetsOf(fromSn)) await relayPair(inv, fromSn, toSn, gone);
}
// A device we have not served yet in this run (new, or the receiver restarted): give it what the others already have.
const seeded = new Set();
async function seedDevice(toSn) {
  if (process.env.RELAY === 'off' || seeded.has(toSn)) return;
  seeded.add(toSn);
  const inv = await storage.getInventory(), gone = await storage.deletedPins();
  for (const fromSn of Object.keys(inv).filter(sn => sn !== toSn && (!registeredOnly() || isRegistered(sn)))) await relayPair(inv, fromSn, toSn, gone);
}

// ATTLOG line: PIN \t YYYY-MM-DD HH:MM:SS \t Status \t Verify \t Workcode \t ...
const VERIFY = { 0: 'password', 1: 'fingerprint', 2: 'card', 4: 'card', 15: 'face' }; // 4 = RF card per SDK manual
// SDK attendance status: 0 Check-In, 1 Check-Out. The devices do not send a usable status (255 / 0), so derive it from which device it is.
const STATE = { IN: { stateCode: 0, state: 'Check-In' }, OUT: { stateCode: 1, state: 'Check-Out' } };
// -> the punches, plus the lines that are not punches (logged and skipped; they stay in the raw log).
function parseAttlog(sn, body) {
  const punches = [], skipped = [];
  for (const l of body.split('\n').map(x => x.trim()).filter(Boolean)) {
    const f = splitAttlogLine(l);
    if (!f) { skipped.push(l); continue; }
    punches.push({ sn, direction: directionOf(sn), ...(STATE[directionOf(sn)] ?? {}), pin: f.pin, time: f.time, status: f.status, verify: VERIFY[f.verify] ?? f.verify, workcode: f.workcode });
  }
  return { punches, skipped };
}

// --- health ---
// GET /health : for load balancers. Public, so it says almost nothing: 200 {"status":"ok"} when the storage answers, else 503.
// It is handled before anything else, so health checks never reach the device log or the device list.
// (The container's own check stays on /iclock/ping, which only says the process is alive: a storage outage should not restart it.)
const STARTED_AT = Date.now();
let lastHealthLog = 0;
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`no answer within ${ms} ms`)), ms).unref())]);
async function publicHealth(req, res) {
  let ok = true;
  try { await withTimeout(storage.ping(), 2000); }
  catch (e) { ok = false; if (Date.now() - lastHealthLog > 30000) { lastHealthLog = Date.now(); console.error('HEALTH: storage check failed:', e.message); } }
  const body = JSON.stringify({ status: ok ? 'ok' : 'unavailable' });
  res.writeHead(ok ? 200 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
  res.end(req.method === 'HEAD' ? undefined : body);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const q = Object.fromEntries(url.searchParams);
  const chunks = []; let size = 0, tooBig = false;
  req.on('data', c => {
    size += c.length;
    if (size > MAX_BODY_BYTES) {                                       // the devices send small chunks: this is not a device
      if (!tooBig) { tooBig = true; console.warn(`REJECTED: ${req.method} ${url.pathname} from ${req.socket.remoteAddress} is over ${MAX_BODY_BYTES} bytes`); res.writeHead(413, { Connection: 'close' }); res.end('too large'); req.destroy(); }
    } else chunks.push(c);
  });
  req.on('end', async () => {
    if (tooBig) return;
    const body = Buffer.concat(chunks).toString('utf8');
    const path = url.pathname.toLowerCase().replace(/\.aspx$/, '');
    const send = (text) => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end(text); };
    if ((req.method === 'GET' || req.method === 'HEAD') && /^\/health\/?$/.test(url.pathname)) return publicHealth(req, res);
    try {
      // Raw capture of everything first: lets us see what these firmwares actually send.
      if (RAW_LOG_POLLS || !(path.endsWith('/getrequest') && !body)) await storage.logRaw({ t: new Date().toISOString(), ip: req.socket.remoteAddress, method: req.method, url: req.url, headers: req.headers, body: redactPhotos(body) });
      const ip = clientIp(req), want = deviceMap.bySerial.get(q.SN);
      if (ENFORCE_DEVICE_IP && want && ipOf(want.address) !== ip) {      // right serial, wrong public IP: ignore, record nothing
        console.log(`IGNORED ${q.SN} from ${ip}: DEVICES says ${ipOf(want.address)}`);
        return send('OK');
      }
      await touchDevice(q.SN, ip, q.INFO);
      if (registeredOnly() && q.SN && !isRegistered(q.SN)) {        // unknown device: recorded (so you can see its serial) but not served
        console.log(`IGNORED unregistered device ${q.SN} (register it with set-device.js)`);
        return send('OK');
      }
      if (q.SN && isRegistered(q.SN) && !seeded.has(q.SN)) await seedDevice(q.SN);
      if (q.SN) await warmUp(q.SN);

      if (path.endsWith('/cdata') && req.method === 'GET') {
        // Handshake: tell the device how to behave. Realtime=1 pushes punches immediately.
        return send([`GET OPTION FROM: ${q.SN}`, 'ErrorDelay=30', 'Delay=10', 'TransTimes=00:00;14:05',
          'TransInterval=1', `TransFlag=${HANDSHAKE_TRANSFLAG}`, 'Realtime=1', 'Encrypt=None'].join('\n'));
      }
      if (path.endsWith('/cdata') && req.method === 'POST') {
        const lines = body.split('\n').filter(l => l.trim()).length;
        const table = (q.table || '').toUpperCase();
        if (['OPERLOG', 'BIODATA'].includes(table)) await recordUpload(q.SN, table, body);
        if (table === 'ATTLOG') {
          // oldest first, so a batch of backlog is judged in time order
          const { punches, skipped } = parseAttlog(q.SN, body);
          for (const l of skipped) console.warn(`SKIPPED unreadable ATTLOG line from ${q.SN}: ${JSON.stringify(l.slice(0, 120))}`);
          const batch = punches.sort((a, b) => a.time.localeCompare(b.time));
          const w = DUP_SECONDS * 1000, span = new Map(), near = new Map();           // one storage read per user for the whole upload, not one per punch
          for (const p of batch) { const t = toMs(p), s0 = span.get(p.pin); span.set(p.pin, s0 ? [Math.min(s0[0], t), Math.max(s0[1], t)] : [t, t]); }
          for (const p of batch) {
            const t = toMs(p);
            if (!near.has(p.pin)) { const [lo, hi] = span.get(p.pin); near.set(p.pin, await storage.punchTimesNear(p.sn, p.pin, lo - w, hi + w)); }
            const times = near.get(p.pin);
            const r = judge(p, times, DUP_SECONDS);
            if (r.ok) {
              if (await storage.addPunch(p)) {
                times.push(t);
                console.log('PUNCH', p);
                await announce('punch.created', async () => ({ device: await deviceView(p.sn), punch: {
                  employeePin: p.pin, time: p.time, timeUtc: toUtcIso(p.time), direction: p.direction, state: p.state ?? null, stateCode: p.stateCode ?? null,
                  verify: p.verify, workcode: p.workcode ?? null } }));
              }
            }
            else if (r.reason === 'within-window') { await storage.addDuplicate(p, `within ${DUP_SECONDS}s`); console.log('DUP  ', p.sn.slice(-4), 'pin' + p.pin, p.time); }
            // 'resend' (exact same punch uploaded again) is silently ignored
          }
        }
        return send(`OK: ${lines}`);
      }
      if (path.endsWith('/getrequest')) {
        await resendUnanswered(q.SN);
        const pending = await storage.claimPending(q.SN, COMMANDS_PER_POLL);
        if (!pending.length) return send('OK');
        console.log(`SEND ${q.SN}:`, pending.map(c => `C:${c.id}`).join(' '));
        return send(pending.map(c => `C:${c.id}:${c.cmd}`).join('\n'));
      }
      if (path.endsWith('/devicecmd')) {
        // device reports results, one per line: ID=<id>&Return=<code>&CMD=<name>
        for (const line of body.split('\n').map(l => l.trim()).filter(Boolean)) {
          const r = Object.fromEntries(new URLSearchParams(line));
          const matched = await storage.reportResult(q.SN, r.ID, r.Return);
          warmAnswered(q.SN, r.ID);
          console.log(`RESULT ${q.SN}: ID=${r.ID} Return=${r.Return} ${r.CMD || ''}`);
          if (matched) await announceCommand(q.SN, r.ID);
        }
        return send('OK');
      }
      send('OK');                                   // ping and anything else
    } catch (e) {
      // Storage problem: answer 500 so the device keeps its data and retries (an "OK" would make it discard).
      console.error('REQUEST FAILED', req.method, req.url, e.message);
      res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end('ERROR');
    }
  });
});
server.listen(PORT, '0.0.0.0', () => console.log(`ADMS receiver listening on :${PORT} (storage: ${storage.name}${WEBHOOK_MODE ? ', webhook-only mode: no database' : ''})`));
const { startApi } = await import('./api.js');
hook.start();
const api = startApi({ storage, deviceMap, webhook: hook,
  serverInfo: () => ({ mode: WEBHOOK_MODE ? 'webhook-only (no database)' : 'database', version: JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version, backend: storage.name,
    uptimeSeconds: Math.round((Date.now() - STARTED_AT) / 1000), relay: process.env.RELAY === 'off' ? 'off' : 'on',
    duplicateWindowSeconds: DUP_SECONDS, deviceUtcOffset: DEVICE_UTC_OFFSET, commandTimeoutSeconds: COMMAND_TIMEOUT_SECONDS, commandMaxAttempts: COMMAND_MAX_ATTEMPTS, registeredOnly: registeredOnly(), deviceIpEnforced: ENFORCE_DEVICE_IP }),
  registered: () => [...new Set([...dirs.keys(), ...deviceMap.bySerial.keys()])],
  onDeviceChanged: (sn, { direction }) => { if (direction) dirs.set(sn, direction); } });          // a name/direction set through the API applies at once
const shutdown = () => { hook.stop(); api?.close(); server.close(() => storage.close().finally(() => process.exit(0))); setTimeout(() => process.exit(0), 3000).unref(); };
process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);

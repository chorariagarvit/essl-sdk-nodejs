// Management API: add / update / delete users on the devices, and pull face / fingerprint templates into the database.
//
// OFF unless both are set:   API_PORT=8082   API_PASSWORD=<at least 16 characters>     (API_KEY is accepted as an alias)
// Binds to API_HOST (default 127.0.0.1). It is a SEPARATE listener from the device port, so the devices' public
// endpoint never exposes it. Every call needs the password, as either
//   Authorization: Bearer <password>        or        HTTP Basic (any user name, the password)   e.g. curl -u api:<password>
//
// DEVICES (env, JSON array of {address:"ip:port", serial, name?, direction?}) lists the devices this deployment manages.
// A device is named in a call by its ip:port (or serial). With DEVICES set, "devices" is optional (default: all of them);
// without it, "devices" is required on every call. The port is a label: the devices connect out, so the receiver cannot dial it.
//
// Nothing here talks to a device directly: each call queues commands, the devices pick them up on their next poll
// (a few seconds) and report a result. Poll GET /api/commands/:sn/:id for the outcome.
//
//   GET    /api/devices
//   GET    /api/users[?includeCard=1]       GET /api/users/:pin[?includeCard=1]
//   POST   /api/users                       {pin, name?, card?, devices?}       add where missing
//   PUT    /api/users/:pin                  {name?, card?, devices?, upsert?}   update where present
//   DELETE /api/users/:pin?devices=a,b&force=1&allowAdmin=1
//   POST   /api/users/:pin/change-id         {newPin, deleteOld?, allowAdmin?, devices?}  copy user + faces + fingerprints to a new ID; old punches stay under the old ID
//   POST   /api/devices/:sn/sync                   {types?, includeData?, includeCard?, wait?}  ask the device for ALL its users + biodata and wait for the answer
//   GET    /api/devices/:sn/biodata                stored copy of users + biodata (no waiting; may be older than the device)
//   POST   /api/devices/:sn/templates/download     {types?: [9]}                ask one device to upload templates
//   POST   /api/templates/download                 {types?: [9]}                ... all registered devices
//   GET    /api/devices/:sn/templates               metadata only
//   GET    /api/devices/:sn/templates/:key          includes the template data (sensitive)
//   GET    /api/commands/:sn/:id                    status of a queued command
import http from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { parseAddress, isLocalIp, needsPort, ipOf } from './devices-env.js';
import { parseTemplateLine } from './storage/common.js';

const PIN = /^[A-Za-z0-9]{1,14}$/, CARD = /^\d{1,12}$/, SERIAL = /^[A-Za-z0-9_-]{4,40}$/;
const sha = s => createHash('sha256').update(s).digest();
const userCmd = (pin, name, card) => ['DATA UPDATE USERINFO PIN=' + pin, 'Name=' + name, 'Pri=0', 'Passwd=', 'Card=' + card,
  'Grp=1', 'TZ=0000000100000000', 'Verify=-1', 'ViceCard=', 'Expires=0', 'StartDatetime=0', 'EndDatetime=0'].join('\t');
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

export function startApi({ storage, registered, deviceMap, onDeviceChanged, webhook, serverInfo }) {
  const port = Number(process.env.API_PORT || 0);
  if (!port) return null;
  const password = process.env.API_PASSWORD || process.env.API_KEY || '';
  if (password.length < 16) { console.error('API NOT STARTED: set API_PASSWORD (at least 16 characters)'); return null; }
  const host = process.env.API_HOST || '127.0.0.1';
  const passHash = sha(password);

  const authorised = req => {
    const h = req.headers.authorization || '';
    let given = null;
    const bearer = /^Bearer (.+)$/.exec(h);
    if (bearer) given = bearer[1];
    const basic = /^Basic (.+)$/.exec(h);
    if (basic) { const text = Buffer.from(basic[1], 'base64').toString('utf8'); given = text.slice(text.indexOf(':') + 1); }   // user name is ignored
    return given != null && timingSafeEqual(sha(given), passHash);       // hashes have equal length: constant-time compare
  };
  const readJson = req => new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > 65536) { reject(new HttpError(413, 'body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { if (!n) return resolve({}); try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new HttpError(400, 'body is not valid JSON')); } });
    req.on('error', reject);
  });
  const send = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(JSON.stringify(body));
  };

  // A device is named by its address from the DEVICES env var, or by its serial number:
  //   public IP  -> "ip:port"   (several devices of one organisation share a public IP; the port tells them apart)
  //   local IP   -> "ip" or "ip:port"   (one IP is one device; the port is optional)
  //   1. listed in DEVICES                    -> that device's serial (a local entry written without a port matches with or without one)
  //   2. a serial number                      -> itself (must be known to the receiver or listed in DEVICES)
  //   3. an address NOT in DEVICES            -> only if exactly one known device connects from that IP (the port cannot be
  //                                              checked: the receiver never sees it). Several devices on one IP: 409, add them to DEVICES.
  async function resolveOne(x, known) {
    if (typeof x !== 'string' || !x.trim()) throw new HttpError(400, 'a device must be given as ip:port (or ip for a local address, or a serial number)');
    x = x.trim();
    const p = parseAddress(x);
    if (p) {
      if (needsPort(x)) throw new HttpError(400, `${x} is a public IP, so the port is required: use ${x}:<port>`);
      const m = deviceMap?.byAddress.get(x) || (isLocalIp(p.ip) ? deviceMap?.byAddress.get(p.ip) : null);
      if (m) return m.serial;
      const hits = Object.entries(known).filter(([, d]) => d.ip === p.ip).map(([sn]) => sn);
      if (hits.length === 1) return hits[0];
      if (hits.length > 1) throw new HttpError(409, `${x} is shared by several devices (${hits.join(', ')}): list them in DEVICES with their serials, or pass the serial`);
      throw new HttpError(400, `unknown device address ${x} (not in DEVICES, and no device has connected from that IP)`);
    }
    if (SERIAL.test(x)) {
      if (known[x] || deviceMap?.bySerial.has(x)) return x;
      throw new HttpError(400, `unknown device ${x}`);
    }
    throw new HttpError(400, `"${x}" is neither an address (ip:port, or ip for a local address) nor a serial number`);
  }
  // Which devices a call applies to. DEVICES set  -> "devices" is optional and defaults to all of them.
  //                                  DEVICES unset -> "devices" is REQUIRED on every call.
  async function targets(names) {
    const known = await storage.listDevices();
    if (names != null) {
      if (!Array.isArray(names) || !names.length) throw new HttpError(400, '"devices" must be a non-empty list of ip:port addresses (or serial numbers)');
      return [...new Set(await Promise.all(names.map(n => resolveOne(n, known))))];
    }
    if (deviceMap?.list.length) return deviceMap.list.map(d => d.serial);
    throw new HttpError(400, '"devices" is required: pass the device address (ip:port, or just ip for a local address) because DEVICES is not set in the environment');
  }
  const validName = name => {
    if (name == null) return '';
    if (typeof name !== 'string' || name.length > 17 || /[\t\r\n=]/.test(name)) throw new HttpError(400, '"name" must be text of at most 17 characters, without tabs, line breaks or "="');
    return name;
  };
  const validCard = card => {
    if (card == null || card === '') return '';
    if (!CARD.test(String(card))) throw new HttpError(400, '"card" must be digits only (up to 12)');
    return String(card);
  };
  // The caller's own id for a request. It is stored with the command and returned in the command.completed webhook.
  const refOf = raw => {
    if (raw == null || raw === '') return null;
    if (typeof raw !== 'string' || !/^[\x20-\x7e]{1,64}$/.test(raw)) throw new HttpError(400, '"reference" must be 1 to 64 printable characters');
    return raw;
  };
  const needPin = pin => { if (!PIN.test(pin || '')) throw new HttpError(400, '"pin" must be 1 to 14 letters or digits'); return pin; };

  // What a client may see about users: never the raw line (it can hold a password), never template data.
  const present = (pin, perDevice) => {
    const first = Object.values(perDevice)[0];
    return { pin, name: first?.name || '', devices: perDevice };
  };
  async function userView(pinFilter, includeCard = false) {
    const inv = await storage.getInventory(), byPin = {};
    for (const [sn, d] of Object.entries(inv)) {
      for (const [pin, u] of Object.entries(d.users)) {
        if (pinFilter && pin !== pinFilter) continue;
        const faces = Object.values(d.bio).filter(b => b.pin === pin).map(b => b.type);
        (byPin[pin] ??= {})[sn] = { name: u.name || '', privilege: Number(u.pri) || 0, isAdmin: (Number(u.pri) || 0) > 0, cardSet: !!u.card, ...(includeCard ? { card: u.card || null } : {}), templates: faces };
      }
    }
    return Object.entries(byPin).map(([pin, per]) => present(pin, per));
  }

  // ---- biodata snapshots ------------------------------------------------------------------------------
  const TYPE_NAMES = { 1: 'fingerprint', 9: 'face' };
  const typeName = t => TYPE_NAMES[t] ?? `type-${t}`;
  // Users and templates of one device as the caller sees them. `since` (ISO time) keeps only entries the device reported at or after
  // that moment, i.e. exactly what a sync just got back; without it, everything stored. Passwords and raw lines are never included.
  async function snapshot(sn, { since = null, includeData = false, includeCard = false } = {}) {
    const d = (await storage.getInventory())[sn] || { users: {}, bio: {} };
    const fresh = e => !since || (e.at && e.at >= since);
    const users = Object.entries(d.users).filter(([, u]) => fresh(u)).map(([pin, u]) => ({ pin, name: u.name || '', privilege: Number(u.pri) || 0,
      isAdmin: (Number(u.pri) || 0) > 0, cardSet: !!u.card, ...(includeCard ? { card: u.card || null } : {}), group: Number(u.grp) || 1, templates: [] }));
    const byPin = new Map(users.map(u => [u.pin, u]));
    const templates = [];
    for (const [key, b] of Object.entries(d.bio).filter(([, b]) => fresh(b))) {
      const t = { key, pin: b.pin, type: Number(b.type), typeName: typeName(Number(b.type)), hash: b.hash };
      if (includeData) {
        const p = parseTemplateLine(await storage.getTemplateLine(sn, key));          // understands both device formats
        Object.assign(t, { valid: p.valid, duress: p.duress, version: p.version, format: p.format, wireFormat: p.wireFormat, data: p.data });
      }
      templates.push(t);
      (byPin.get(b.pin) ?? (byPin.set(b.pin, { pin: b.pin, name: '', privilege: 0, isAdmin: false, cardSet: false, group: 1, templates: [], userRecord: false }), users.push(byPin.get(b.pin)), byPin.get(b.pin)))
        .templates.push({ key, type: t.type, typeName: t.typeName });
    }
    users.sort((a, b) => a.pin.localeCompare(b.pin, undefined, { numeric: true }));
    const count = n => templates.filter(t => t.typeName === n).length;
    return { users, templates, summary: { users: users.length, administrators: users.filter(u => u.isAdmin).length, faces: count('face'), fingerprints: count('fingerprint'), templates: templates.length } };
  }
  const parseBool = (v, dflt) => (v == null ? dflt : v === true || v === '1' || v === 'true');

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const seg = url.pathname.replace(/\/+$/, '').split('/').slice(1).map(decodeURIComponent);      // ['api', 'users', '5'] -> ['api','users','5']
    if (seg[0] !== 'api') throw new HttpError(404, 'not found');
    const m = req.method, devices = url.searchParams.get('devices') ?? url.searchParams.get('device');

    // --- devices ---
    // Detailed health for operators and the HRMS (the public /health on the device port says only ok / unavailable).
    // 200 when storage answers (status "ok", or "degraded" with warnings), 503 when it does not.
    if (m === 'GET' && seg[1] === 'health' && seg.length === 2) {
      const t0 = Date.now(); let storageOk = true, storageError = null;
      try { await storage.ping(); } catch (e) { storageOk = false; storageError = String(e.message).slice(0, 200); }
      const out = { status: storageOk ? 'ok' : 'unavailable', time: new Date().toISOString(), ...(serverInfo?.() ?? {}),
        storage: { backend: storage.name, ok: storageOk, latencyMs: Date.now() - t0, ...(storageError ? { error: storageError } : {}) }, warnings: [] };
      if (storageOk) {
        const now = Date.now(), list = await storage.listDevices(), regs = new Set(registered());
        const seen = Object.entries(list).map(([sn, v]) => ({ sn, ageSec: v.lastSeen ? Math.round((now - new Date(v.lastSeen)) / 1000) : null }));
        const silent = seen.filter(d => regs.has(d.sn) && (d.ageSec == null || d.ageSec > 900)).map(d => d.sn);
        out.devices = { known: seen.length, registered: [...regs].length, seenLast5Minutes: seen.filter(d => d.ageSec != null && d.ageSec <= 300).length, silentOver15Minutes: silent };
        if (silent.length) out.warnings.push(`${silent.length} registered device(s) not heard from in 15 minutes: ${silent.join(', ')}`);
        out.webhook = { enabled: !!webhook?.enabled };
        if (webhook?.enabled) {
          const pending = (await webhook.list('pending', 500)).length, dead = (await webhook.list('dead', 500)).length;
          out.webhook = { enabled: true, pending, dead };
          if (dead) out.warnings.push(`${dead} webhook event(s) were given up on (GET /api/webhook/events?status=dead)`);
          if (pending > 100) out.warnings.push(`${pending} webhook events are waiting: the HRMS may be unreachable`);
        }
        if (out.warnings.length) out.status = 'degraded';
      }
      return send(res, storageOk ? 200 : 503, out);
    }

    if (seg[1] === 'devices' && seg.length === 2 && m === 'GET') {
      // Everything the receiver knows about each device, including ones nobody has named yet (assigned: false).
      // ?unassigned=1 lists only those, which is what a frontend needs to show "new devices waiting for a name".
      const list = await storage.listDevices(), regs = new Set(registered());
      const serials = [...new Set([...Object.keys(list), ...(deviceMap?.list.map(d => d.serial) ?? [])])];
      let devices = serials.map(sn => {
        const v = list[sn] || {}, e = deviceMap?.bySerial.get(sn), direction = v.direction || e?.direction || null, name = v.name || e?.name || null;
        return { serial: sn, name, direction, assigned: !!(direction && name), registered: regs.has(sn), address: e?.address || null,
                 model: v.model || null, firmware: v.firmware || null, users: v.userCount ?? null, ip: v.ip || null, lastSeen: v.lastSeen || null };
      });
      if (url.searchParams.get('unassigned') === '1') devices = devices.filter(d => !d.assigned);
      return send(res, 200, { devices });
    }
    // Name a device / set its direction. The serial may not have connected yet (pre-register); an address must resolve to a known device.
    if (seg[1] === 'devices' && seg.length === 3 && m === 'PUT') {
      const body = await readJson(req), known = await storage.listDevices();
      const sn = SERIAL.test(seg[2]) && !parseAddress(seg[2]) ? seg[2] : await resolveOne(seg[2], known);
      if (body.name == null && body.direction == null) throw new HttpError(400, 'give "name" and/or "direction"');
      if (body.name != null && (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 60 || /[\u0000-\u001f]/.test(body.name))) throw new HttpError(400, '"name" must be text of 1 to 60 characters');
      if (body.direction != null && !['IN', 'OUT'].includes(body.direction)) throw new HttpError(400, '"direction" must be "IN" or "OUT"');
      await storage.setDevice(sn, { direction: body.direction ?? undefined, name: body.name?.trim() });
      onDeviceChanged?.(sn, { direction: body.direction });                       // takes effect now, no waiting for the periodic refresh
      const v = (await storage.listDevices())[sn] || {};
      return send(res, 200, { serial: sn, name: v.name || null, direction: v.direction || null, registered: registered().includes(sn) || !!v.direction, assigned: !!(v.name && v.direction), existed: !!known[sn] });
    }

    // --- users ---
    if (seg[1] === 'users') {
      if (m === 'GET' && seg.length === 2) return send(res, 200, { users: await userView(null, parseBool(url.searchParams.get('includeCard'), false)) });
      if (m === 'GET' && seg.length === 3) {
        const u = await userView(needPin(seg[2]), parseBool(url.searchParams.get('includeCard'), false));
        return u.length ? send(res, 200, u[0]) : send(res, 404, { error: 'user not found on any device' });
      }
      if (m === 'POST' && seg.length === 2) {                                    // add where missing
        const body = await readJson(req), pin = needPin(String(body.pin ?? '')), name = validName(body.name), card = validCard(body.card), ref = refOf(body.reference);
        const inv = await storage.getInventory(), results = {};
        await storage.clearDeleted(pin);
        for (const sn of await targets(body.devices)) {
          if (inv[sn]?.users?.[pin]) { results[sn] = { status: 'exists' }; continue; }       // never overwrites an existing user
          const id = await storage.enqueue(sn, userCmd(pin, name, card), `api:add:${pin}`, 'api', ref);
          results[sn] = id ? { status: 'queued', commandId: id } : { status: 'already-queued' };
        }
        return send(res, Object.values(results).some(r => r.status === 'queued') ? 202 : 200, { pin, results });
      }
      if (m === 'PUT' && seg.length === 3) {                                       // update where present
        const pin = needPin(seg[2]), body = await readJson(req), ref = refOf(body.reference);
        if (body.name == null && body.card == null) throw new HttpError(400, 'give "name" and/or "card" to change');
        const name = body.name == null ? null : validName(body.name), card = body.card == null ? null : validCard(body.card);
        const inv = await storage.getInventory(), results = {};
        for (const sn of await targets(body.devices)) {
          const u = inv[sn]?.users?.[pin];
          if (!u) {
            if (body.upsert === true) { const id = await storage.enqueue(sn, userCmd(pin, name ?? '', card ?? ''), `api:add:${pin}`, 'api', ref); results[sn] = id ? { status: 'added', commandId: id } : { status: 'already-queued' }; }
            else results[sn] = { status: 'missing' };
            continue;
          }
          if (!u.raw) { results[sn] = { status: 'unknown-record', reason: 'the stored copy of this user has no device record yet: run a sync first' }; continue; }
          const f = u.raw.split('\t').map(x => (name != null && x.startsWith('Name=') ? `Name=${name}` : card != null && x.startsWith('Card=') ? `Card=${card}` : x));
          const raw = f.join('\t');
          if (raw === u.raw) { results[sn] = { status: 'unchanged' }; continue; }
          const id = await storage.enqueue(sn, `DATA UPDATE USERINFO ${raw}`, `api:upd:${pin}:${createHash('sha1').update(raw).digest('hex').slice(0, 8)}`, 'api', ref);
          results[sn] = id ? { status: 'queued', commandId: id } : { status: 'already-queued' };
        }
        return send(res, Object.values(results).some(r => r.status === 'queued' || r.status === 'added') ? 202 : 200, { pin, results });
      }
      // Change a user's ID: the device cannot rename an ID, so the user and every face / fingerprint are copied to the new ID.
      // The old ID is removed only with deleteOld=true, and always as the LAST command, so a failed copy never loses the user.
      // Punches already recorded stay under the old ID: nothing in the history is rewritten.
      if (m === 'POST' && seg.length === 4 && seg[3] === 'change-id') {
        const pin = needPin(seg[2]), body = await readJson(req), ref = refOf(body.reference);
        const newPin = needPin(String(body.newPin ?? ''));
        if (newPin === pin) throw new HttpError(400, '"newPin" is the same as the current ID');
        const deleteOld = body.deleteOld === true, allowAdmin = body.allowAdmin === true;
        const inv = await storage.getInventory(), results = {};
        const swap = (s, from, to) => s.replace(new RegExp(`^(FP )?(${from})=[^\\t]+`, 'i'), (_, fp, k) => `${fp || ''}${k}=${to}`);
        let queued = false;
        for (const sn of await targets(body.devices)) {
          const d = inv[sn] || { users: {}, bio: {} }, u = d.users[pin];
          if (!u) { results[sn] = { status: 'missing', reason: 'the old ID is not on this device (run a sync first if it was added at the device)' }; continue; }
          if (d.users[newPin] || Object.values(d.bio).some(b => b.pin === newPin)) { results[sn] = { status: 'conflict', reason: 'the new ID already exists on this device' }; continue; }
          if (deleteOld && Number(u.pri) > 0 && !allowAdmin) { results[sn] = { status: 'refused', reason: 'user is an administrator; repeat with allowAdmin=true to delete the old ID' }; continue; }
          const ids = [], skipped = [];
          const first = await storage.enqueue(sn, `DATA UPDATE USERINFO ${swap(u.raw, 'PIN', newPin)}`, `api:chg:${pin}:${newPin}`, 'api', ref);
          if (first == null) { results[sn] = { status: 'already-queued' }; continue; }
          ids.push(first);
          for (const [key, b] of Object.entries(d.bio)) {
            if (b.pin !== pin) continue;
            const line = await storage.getTemplateLine(sn, key);
            if (!line) { skipped.push(key); continue; }
            const isFp = line.startsWith('FP '), moved = swap(line, isFp ? 'PIN' : 'Pin', newPin);
            const id = await storage.enqueue(sn, isFp ? `${process.env.FP_COMMAND_PREFIX || 'DATA FP'} ${moved.slice(3)}` : `DATA UPDATE BIODATA ${moved}`, `api:chgbio:${key}:${newPin}`, 'api', ref);
            if (id) ids.push(id);
          }
          if (deleteOld) {
            const id = await storage.enqueue(sn, `DATA DEL_USER PIN=${pin}`, `api:del:${pin}`, 'api', ref);
            if (id) { ids.push(id); await storage.deleteUser(sn, pin); }
          }
          queued = true;
          results[sn] = { status: 'queued', commandIds: ids, templatesCopied: ids.length - 1 - (deleteOld ? 1 : 0), ...(skipped.length ? { templatesNotStored: skipped } : {}), oldIdRemoved: deleteOld };
        }
        if (queued) {
          await storage.clearDeleted(newPin);
          if (deleteOld) await storage.markDeleted(pin);
          await webhook?.emit('user.id_changed', { oldPin: pin, newPin, oldIdRemoved: deleteOld, reference: ref, requestedAt: new Date().toISOString(), devices: Object.keys(results).filter(s => results[s].status === 'queued') });
        }
        return send(res, queued ? 202 : 200, { pin, newPin, note: 'old punches stay under the old ID; confirm each command with GET /api/commands/{device}/{id}', results });
      }
      if (m === 'DELETE' && seg.length === 3) {                                    // delete
        const pin = needPin(seg[2]), force = url.searchParams.get('force') === '1', allowAdmin = url.searchParams.get('allowAdmin') === '1', ref = refOf(url.searchParams.get('reference'));
        const inv = await storage.getInventory(), results = {};
        const tg = await targets(devices ? devices.split(',') : undefined);
        if (!force && !tg.some(sn => inv[sn]?.users?.[pin])) throw new HttpError(404, 'user not found on those devices (use force=1 to send the delete anyway)');
        let sent = false;
        for (const sn of tg) {
          const u = inv[sn]?.users?.[pin];
          if (!u && !force) { results[sn] = { status: 'not-present' }; continue; }
          if (u && Number(u.pri) > 0 && !allowAdmin) { results[sn] = { status: 'refused', reason: 'user is an administrator; repeat with allowAdmin=1 to delete' }; continue; }
          const id = await storage.enqueue(sn, `DATA DEL_USER PIN=${pin}`, `api:del:${pin}`, 'api', ref);
          results[sn] = id ? { status: 'queued', commandId: id } : { status: 'already-queued' };
          if (id) { sent = true; await storage.deleteUser(sn, pin); }
        }
        if (sent) await storage.markDeleted(pin);                                   // stops the relay copying the user back meanwhile
        return send(res, sent ? 202 : 200, { pin, results });
      }
    }

    // --- sync: ask a device for everything it holds and wait for the answer ---
    // The device is asked for ALL its users (one command) and its templates of each requested type. It answers on its next poll, a few
    // seconds later, so this call waits (default 30 s, at most 120). If the device is slow or offline you get 202 with what was
    // queued and the status of each command; fetch the result later with GET /api/devices/{device}/biodata.
    if (seg[1] === 'devices' && seg.length === 4 && seg[3] === 'sync' && m === 'POST') {
      const body = await readJson(req), sn = (await targets([seg[2]]))[0], ref = refOf(body.reference);
      const types = body.types == null ? [9] : (Array.isArray(body.types) && body.types.length && body.types.every(x => Number.isInteger(x) && x >= 1 && x <= 30) ? [...new Set(body.types)] : null);
      if (!types) throw new HttpError(400, '"types" must be a list of template type numbers (9 = face, 1 = fingerprint)');
      const wait = body.wait == null ? 30 : Number(body.wait);
      if (!Number.isFinite(wait) || wait < 1 || wait > 120) throw new HttpError(400, '"wait" must be 1 to 120 seconds');
      const includeData = parseBool(body.includeData, true), includeCard = parseBool(body.includeCard, false);
      const since = new Date(Date.now() - 500).toISOString();                   // the receiver's own clock stamps every entry; half a second covers instances whose clocks differ slightly
      const tag = randomUUID(), queued = [];
      for (const [what, cmd] of [['users', 'DATA QUERY USERINFO'], ...types.map(t => [`${typeName(t)} templates`, `DATA QUERY BIODATA Type=${t}`])]) {
        const id = await storage.enqueue(sn, cmd, `sync:${tag}:${what}`, 'api', ref);          // a key of its own: never mistaken for another call's command
        queued.push({ id, what, type: cmd.split(' ').slice(0, 3).join(' ') });
      }
      const list = await storage.listDevices(), seen = list[sn]?.lastSeen ? Math.round((Date.now() - new Date(list[sn].lastSeen)) / 1000) : null;
      const deadline = Date.now() + wait * 1000; let states = [];
      do {
        states = await Promise.all(queued.map(async q => ({ ...q, ...(await storage.getCommand(sn, q.id)) })));
        if (states.every(c => c.status === 'done' || c.status === 'failed')) break;
        await new Promise(r => setTimeout(r, 250));
      } while (Date.now() < deadline);
      const complete = states.every(c => c.status === 'done' || c.status === 'failed');
      if (complete) await new Promise(r => setTimeout(r, 500));                  // the data and the result arrive separately: let the data land
      const failed = states.filter(c => c.status === 'failed');
      const out = { device: { serial: sn, ...(list[sn]?.name ? { name: list[sn].name } : {}), direction: list[sn]?.direction ?? null }, complete, syncedAt: new Date().toISOString(),
        commands: states.map(c => ({ id: c.id, what: c.what, status: c.status, returnCode: c.returnCode ?? null })),
        ...(failed.length ? { warnings: failed.map(c => c.returnCode == null ? `${c.what}: the device never answered, so that part is missing` : `${c.what}: the device refused (return code ${c.returnCode}), so that part is missing`) } : {}),
        ...(complete ? {} : { warnings: [`not finished in ${wait} s${seen == null || seen > 120 ? `: the device was last heard from ${seen == null ? 'never' : seen + ' s ago'}` : ''}. The commands stay queued; read the result later with GET /api/devices/${sn}/biodata`] }) };
      if (complete) Object.assign(out, await snapshot(sn, { since, includeData, includeCard }));
      return send(res, complete ? 200 : 202, out);
    }
    // The receiver's stored copy of what a device has reported, no waiting. May be older than the device itself (see /sync).
    if (seg[1] === 'devices' && seg.length === 4 && seg[3] === 'biodata' && m === 'GET') {
      const sn = (await targets([seg[2]]))[0];
      return send(res, 200, { device: { serial: sn }, stored: true, ...(await snapshot(sn, { includeData: parseBool(url.searchParams.get('includeData'), false), includeCard: parseBool(url.searchParams.get('includeCard'), false) })) });
    }

    // --- templates ---
    const queueTypes = async (sn, types, ref = null) => {
      const out = [];
      for (const t of types) {
        const id = await storage.enqueue(sn, `DATA QUERY BIODATA Type=${t}`, t === 9 ? 'q:bio' : `q:bio:${t}`, 'api', ref);
        out.push(id ? { sn, type: t, status: 'queued', commandId: id } : { sn, type: t, status: 'already-queued' });
      }
      return out;
    };
    const typesOf = body => {
      const t = body.types ?? [9];
      if (!Array.isArray(t) || !t.length || !t.every(x => Number.isInteger(x) && x >= 1 && x <= 30)) throw new HttpError(400, '"types" must be a list of template type numbers (9 = face, 1 = fingerprint)');
      return [...new Set(t)];
    };
    if (m === 'POST' && seg[1] === 'templates' && seg[2] === 'download') {
      const body = await readJson(req), types = typesOf(body), out = [];
      const ref = refOf(body.reference);
      for (const sn of await targets(body.devices)) out.push(...await queueTypes(sn, types, ref));
      return send(res, 202, { note: 'devices upload on their next poll; the templates are stored automatically', queued: out });
    }
    if (m === 'POST' && seg[1] === 'devices' && seg[3] === 'templates' && seg[4] === 'download') {
      const body = await readJson(req);
      const [only] = await targets([seg[2]]);
      return send(res, 202, { note: 'the device uploads on its next poll; the templates are stored automatically', queued: await queueTypes(only, typesOf(body), refOf(body.reference)) });
    }
    if (m === 'GET' && seg[1] === 'devices' && seg[3] === 'templates') {
      const sn = (await targets([seg[2]]))[0];
      const bio = (await storage.getInventory())[sn]?.bio || {};
      if (seg.length === 4) return send(res, 200, { serial: sn, templates: Object.entries(bio).map(([k, v]) => ({ key: k, pin: v.pin, type: Number(v.type), hash: v.hash })) });
      if (seg.length === 5) {
        const k = seg[4];
        if (!bio[k]) return send(res, 404, { error: 'template not found' });
        return send(res, 200, { key: k, pin: bio[k].pin, type: Number(bio[k].type), hash: bio[k].hash, template: await storage.getTemplateLine(sn, k) });
      }
    }

    // --- webhook helpers ---
    if (seg[1] === 'webhook') {
      if (!webhook?.enabled) throw new HttpError(409, 'the webhook is not enabled (set WEBHOOK_URL and WEBHOOK_SECRET)');
      if (m === 'POST' && seg[2] === 'test' && seg.length === 3) {
        const id = await webhook.emit('webhook.test', { message: 'test event from the eSSL receiver', sentAt: new Date().toISOString() });
        return send(res, 202, { eventId: id, note: 'delivered by the background sender within a few seconds' });
      }
      if (m === 'GET' && seg[2] === 'events' && seg.length === 3) {
        const status = url.searchParams.get('status');
        if (status && !['pending', 'dead'].includes(status)) throw new HttpError(400, '"status" must be pending or dead');
        return send(res, 200, { events: await webhook.list(status || undefined, Math.min(Number(url.searchParams.get('limit')) || 50, 200)) });
      }
    }

    // --- command status ---
    if (m === 'GET' && seg[1] === 'commands' && seg.length === 4) {
      if (!/^\d{1,12}$/.test(seg[3])) throw new HttpError(400, 'bad command id');
      const cmd = await storage.getCommand((await targets([seg[2]]))[0], seg[3]);
      return cmd ? send(res, 200, { ...cmd, ...(cmd.status === 'failed' && cmd.returnCode == null ? { error: 'no answer from the device' } : {}) }) : send(res, 404, { error: 'command not found' });
    }
    throw new HttpError(404, 'not found');
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!authorised(req)) { res.setHeader('WWW-Authenticate', 'Basic realm="essl", Bearer'); return send(res, 401, { error: 'missing or wrong password' }); }
      await handle(req, res);
    } catch (e) {
      if (e instanceof HttpError) return send(res, e.status, { error: e.message });
      console.error('API ERROR', req.method, req.url, e.message);
      send(res, 500, { error: 'internal error' });
    }
  });
  server.listen(port, host, () => console.log(`Management API listening on ${host}:${port}`));
  return server;
}

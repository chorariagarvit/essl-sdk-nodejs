// MongoDB backend (works with MongoDB 6+ and Amazon DocumentDB-compatible deployments that support these operations).
// Env: MONGODB_URI (e.g. mongodb://user:pass@host:27017/?replicaSet=rs0), MONGODB_DB (default "essl_attendance").
// Collections: devices, punches, device_users, face_templates, command_queue, counters, deleted_users. Indexes are created on start.
import { parseInfo, VERIFY_CODE, redactTemplates } from './common.js';
import { deviceDate } from '../device-time.js';

export async function createMongoStorage() {
  const { MongoClient } = await import('mongodb');
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is not set');
  const client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 8000 });
  let db, C;
  const dup = e => e?.code === 11000;
  const dev = sn => ({ _id: sn });

  return {
    name: 'mongodb',
    async init() {
      await client.connect();
      db = client.db(process.env.MONGODB_DB || 'essl_attendance');
      C = Object.fromEntries(['devices', 'punches', 'device_users', 'face_templates', 'command_queue', 'counters', 'deleted_users', 'webhook_events'].map(n => [n, db.collection(n)]));
      await C.punches.createIndex({ sn: 1, pin: 1, punched_at: 1 }, { unique: true, name: 'punches_unique' });
      await C.punches.createIndex({ work_date: 1 }, { name: 'by_work_date' });
      await C.device_users.createIndex({ sn: 1, pin: 1 }, { name: 'user_by_device' });
      await C.face_templates.createIndex({ sn: 1, pin: 1 }, { name: 'tpl_by_device' });
      await C.command_queue.createIndex({ sn: 1, id: 1 }, { unique: true, name: 'cmd_id' });
      await C.command_queue.createIndex({ sn: 1, status: 1, id: 1 }, { name: 'poll' });
      // "open_key" exists only while a keyed command is pending/sent: the unique+sparse index is the in-flight dedupe lock.
      await C.command_queue.createIndex({ open_key: 1 }, { unique: true, sparse: true, name: 'in_flight' });
      await C.command_queue.createIndex({ expires_at: 1 }, { expireAfterSeconds: 0, name: 'ttl_finished' });
      await C.deleted_users.createIndex({ expires_at: 1 }, { expireAfterSeconds: 0, name: 'ttl_markers' });
      await C.webhook_events.createIndex({ status: 1, next_attempt_at: 1 }, { name: 'events_due' });
      await C.webhook_events.createIndex({ expires_at: 1 }, { expireAfterSeconds: 0, name: 'ttl_dead_events' });
    },
    async close() { await client.close(); },
    async ping() { await db.command({ ping: 1 }); },

    // Raw bodies carry biometric templates: metadata only (RAW_LOG_BODY=1 adds the body, templates redacted).
    async logRaw(e) {
      const line = { t: e.t, ip: e.ip, method: e.method, url: e.url, bytes: e.body?.length ?? 0 };
      if (process.env.RAW_LOG_BODY === '1') line.body = redactTemplates(e.body);
      console.log('RAW', JSON.stringify(line));
    },

    async touchDevice(sn, { ip, info, direction } = {}) {
      const i = parseInfo(info), set = { last_seen_at: new Date(), updated_at: new Date() };
      if (ip) set.ip = ip;
      if (direction) set.direction = direction;
      for (const [k, v] of [['model', i.model], ['firmware', i.firmware], ['user_count', i.userCount], ['log_count', i.logCount]]) if (v != null) set[k] = v;
      await C.devices.updateOne(dev(sn), { $set: set, $setOnInsert: { created_at: new Date() } }, { upsert: true });
    },
    async setDevice(sn, { direction, name } = {}) {
      const set = { updated_at: new Date() };
      if (direction) set.direction = direction;
      if (name) set.name = name;
      await C.devices.updateOne(dev(sn), { $set: set, $setOnInsert: { created_at: new Date() } }, { upsert: true });
    },
    async listDevices() {
      const out = {};
      for (const d of await C.devices.find().toArray())
        out[d._id] = { ip: d.ip, name: d.name, lastSeen: d.last_seen_at?.toISOString(), direction: d.direction && d.direction !== 'UNKNOWN' ? d.direction : null, model: d.model, firmware: d.firmware, userCount: d.user_count };
      return out;
    },

    async addPunch(p) {
      await C.devices.updateOne(dev(p.sn), { $setOnInsert: { created_at: new Date() } }, { upsert: true });
      try {
        await C.punches.insertOne({
          sn: p.sn, pin: p.pin, punched_at: deviceDate(p.time), time_ist: p.time, work_date: p.time.slice(0, 10),
          direction: p.direction || 'UNKNOWN', state: p.state ?? null, state_code: p.stateCode ?? null, verify_method: p.verify ?? null,
          verify_code: VERIFY_CODE[p.verify] ?? null, device_status: Number.isFinite(Number(p.status)) ? Number(p.status) : null,
          workcode: p.workcode ?? null, received_at: new Date() });
        return true;
      } catch (e) { if (dup(e)) return false; throw e; }
    },
    async punchTimesNear(sn, pin, fromMs, toMs) {
      const rows = await C.punches.find({ sn, pin, punched_at: { $gte: new Date(fromMs), $lte: new Date(toMs) } }, { projection: { punched_at: 1 } }).toArray();
      return rows.map(r => r.punched_at.getTime());
    },
    // Audit only: goes to the application log, not to a collection.
    async addDuplicate(p, reason) { console.log('DUPLICATE', JSON.stringify({ ...p, reason })); },

    async saveUpload(sn, { users = [], templates = [] }) {
      const now = new Date();
      if (users.length) await C.device_users.bulkWrite(users.map(u => ({ updateOne: {
        filter: { _id: `${sn}|${u.pin}` },
        update: { $set: { sn, pin: u.pin, name: u.name || '', pri: String(u.pri ?? '0'), card: u.card || '', grp: String(u.grp ?? '1'), raw: u.raw, updated_at: now } },
        upsert: true } })));
      if (templates.length) await C.face_templates.bulkWrite(templates.map(t => ({ updateOne: {
        filter: { _id: `${sn}|${t.key}` },
        update: { $set: { sn, key: t.key, pin: t.pin, type: String(t.type), hash: t.hash, line: t.line, updated_at: now } },
        upsert: true } })));
    },
    async getInventory() {
      const inv = {}, slot = sn => (inv[sn] ??= { users: {}, bio: {} });
      for (const u of await C.device_users.find().toArray()) slot(u.sn).users[u.pin] = { name: u.name, pri: u.pri, card: u.card, grp: u.grp, raw: u.raw, at: u.updated_at?.toISOString() };
      for (const t of await C.face_templates.find({}, { projection: { line: 0 } }).toArray()) slot(t.sn).bio[t.key] = { pin: t.pin, type: t.type, hash: t.hash, at: t.updated_at?.toISOString() };
      return inv;
    },
    async getTemplateLine(sn, key) { return (await C.face_templates.findOne({ _id: `${sn}|${key}` }))?.line ?? null; },

    async enqueue(sn, cmd, key, source = 'manual', reference = null) {
      await C.devices.updateOne(dev(sn), { $setOnInsert: { created_at: new Date() } }, { upsert: true });
      const { value } = await C.counters.findOneAndUpdate({ _id: 'cmd' }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after', includeResultMetadata: true });
      const id = value.seq;
      const doc = { sn, id, cmd, source, status: 'pending', queued_at: new Date(), ...(reference ? { reference } : {}) };
      if (key) { doc.key = key; doc.open_key = `${sn}|${key}`; }       // omit entirely when there is no key (sparse index)
      try { await C.command_queue.insertOne(doc); return id; } catch (e) { if (dup(e)) return null; throw e; }
    },
    async claimPending(sn, limit = Infinity) {
      const out = [];
      while (out.length < limit) {
        const { value } = await C.command_queue.findOneAndUpdate({ sn, status: 'pending' }, { $set: { status: 'sent', sent_at: new Date() } },
          { sort: { id: 1 }, returnDocument: 'after', includeResultMetadata: true });
        if (!value) break;
        out.push({ id: value.id, cmd: value.cmd });
      }
      return out;
    },
    // A command handed out more than timeoutSeconds ago with no answer (the device lost power or network, or the reply was lost) goes back to
    // pending and is handed out again; after maxAttempts unanswered deliveries it is marked failed with no return code. Either way its
    // "already in flight" lock is released when it fails, so the same action can be queued again. Every command this app sends is safe to run twice.
    // -> { requeued: [ids], failed: [ids] }
    async requeueStale(sn, { timeoutSeconds, maxAttempts }) {
      const out = { requeued: [], failed: [] }, keep = Number(process.env.QUEUE_RETENTION_DAYS || 30) * 86400000;
      const stale = await C.command_queue.find({ sn, status: 'sent', sent_at: { $lt: new Date(Date.now() - timeoutSeconds * 1000) } }, { projection: { id: 1, sent_at: 1, unanswered: 1 } }).toArray();
      for (const c of stale) {
        const fail = (c.unanswered || 0) + 1 >= maxAttempts;
        const update = fail
          ? { $set: { status: 'failed', done_at: new Date(), expires_at: new Date(Date.now() + keep) }, $inc: { unanswered: 1 }, $unset: { open_key: '' } }
          : { $set: { status: 'pending' }, $inc: { unanswered: 1 }, $unset: { sent_at: '' } };
        // only if nobody (another instance, or the device's late answer) changed it since it was read
        const r = await C.command_queue.updateOne({ _id: c._id, status: 'sent', sent_at: c.sent_at }, update);
        if (r.modifiedCount) (fail ? out.failed : out.requeued).push(c.id);
      }
      return out;
    },
    async reportResult(sn, id, returnCode) {
      const code = Number(returnCode), keep = Number(process.env.QUEUE_RETENTION_DAYS || 30) * 86400000;
      const r = await C.command_queue.updateOne({ sn, id: Number(id) }, {
        $set: { status: code === 0 ? 'done' : 'failed', return_code: Number.isFinite(code) ? code : -1, done_at: new Date(), expires_at: new Date(Date.now() + keep) },
        $unset: { open_key: '' } });
      return r.matchedCount === 1;
    },
    async getCommand(sn, id) {
      const c = await C.command_queue.findOne({ sn, id: Number(id) });
      return c && { id: c.id, status: c.status, returnCode: c.return_code ?? null, queuedAt: c.queued_at?.toISOString(), doneAt: c.done_at?.toISOString() ?? null, type: c.cmd.split(' ').slice(0, 3).join(' '), source: c.source ?? null, reference: c.reference ?? null, unanswered: c.unanswered ?? 0 };
    },

    // Deleted-user markers: stop the relay re-adding a user that was just removed (auto-expire).
    async markDeleted(pin, ttlSeconds = 86400) { await C.deleted_users.updateOne({ _id: pin }, { $set: { expires_at: new Date(Date.now() + ttlSeconds * 1000) } }, { upsert: true }); },
    async clearDeleted(pin) { await C.deleted_users.deleteOne({ _id: pin }); },
    async deletedPins() { return new Set((await C.deleted_users.find({ expires_at: { $gt: new Date() } }).toArray()).map(d => d._id)); },
    // Forget a user (and their templates) in the saved inventory of one device.
    async deleteUser(sn, pin) { await C.device_users.deleteOne({ _id: `${sn}|${pin}` }); await C.face_templates.deleteMany({ sn, pin }); },

    // --- webhook outbox ---
    async addEvent(e) { await C.webhook_events.insertOne({ _id: e.id, type: e.type, body: e.body, status: 'pending', attempts: 0, next_attempt_at: new Date(), created_at: e.createdAt }); },
    async claimEvents(limit, leaseSeconds) {
      const out = [];
      while (out.length < limit) {
        const { value } = await C.webhook_events.findOneAndUpdate({ status: 'pending', next_attempt_at: { $lte: new Date() } },
          { $set: { next_attempt_at: new Date(Date.now() + leaseSeconds * 1000) } }, { sort: { created_at: 1 }, returnDocument: 'after', includeResultMetadata: true });
        if (!value) break;
        out.push({ id: value._id, type: value.type, body: value.body, attempts: value.attempts });
      }
      return out;
    },
    async eventDone(id) { await C.webhook_events.deleteOne({ _id: id }); },
    async eventRetry(id, attempts, nextAtMs, error) { await C.webhook_events.updateOne({ _id: id }, { $set: { attempts, next_attempt_at: new Date(nextAtMs), last_error: String(error).slice(0, 500) } }); },
    async eventDead(id, attempts, error) { await C.webhook_events.updateOne({ _id: id }, { $set: { status: 'dead', attempts, last_error: String(error).slice(0, 500), expires_at: new Date(Date.now() + 30 * 86400000) } }); },
    async listEvents(status, limit = 50) {
      const rows = await C.webhook_events.find(status ? { status } : {}).sort({ created_at: 1 }).limit(limit).toArray();
      return rows.map(e => ({ id: e._id, type: e.type, status: e.status, attempts: e.attempts, nextAttemptAt: e.next_attempt_at.toISOString(), lastError: e.last_error ?? null, createdAt: e.created_at }));
    },
  };
}

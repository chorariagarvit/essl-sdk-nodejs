// Memory backend: used when WEBHOOK=yes (webhook-only mode, no database anywhere). Nothing is written to disk or to any database.
// Everything lives in this process and is gone when it stops: the HRMS, which receives the webhook events, is the system of record.
// One process only: a device's commands wait in this process's memory, so every request from a device must reach the same instance.
import { parseInfo, redactTemplates } from './common.js';
import { toMs } from '../dedupe.js';

const MAX_EVENTS = 10000, MAX_COMMANDS = 5000, MAX_PUNCH_KEYS = 200000;

export function createMemoryStorage() {
  const devices = new Map();                 // serial -> { ip, name, direction, info, lastSeen }
  const punchTimes = new Map();              // "serial|pin" -> [epoch ms]   (only for the duplicate check)
  const punchKeys = new Set();               // "serial|pin|time"            (exact resend guard)
  const inventory = new Map();               // serial -> { users: {pin: {...}}, bio: {key: {...}} }
  const lines = new Map();                   // "serial|key" -> template line (what the relay and the sync hand on)
  const commands = [];                       // { id, sn, cmd, key, source, reference, status, ... }
  let nextId = 1;
  const deleted = new Map();                 // pin -> expiry (ms)
  const events = [];                         // webhook outbox
  let droppedWarned = 0;
  const slot = sn => { let d = inventory.get(sn); if (!d) inventory.set(sn, d = { users: {}, bio: {} }); return d; };
  const iso = () => new Date().toISOString();

  return {
    name: 'memory',
    async init() {},
    async close() {},
    async ping() {},

    // Raw bodies carry biometric templates: metadata only (RAW_LOG_BODY=1 adds the body, templates redacted).
    async logRaw(e) {
      const line = { t: e.t, ip: e.ip, method: e.method, url: e.url, bytes: e.body?.length ?? 0 };
      if (process.env.RAW_LOG_BODY === '1') line.body = redactTemplates(e.body);
      console.log('RAW', JSON.stringify(line));
    },

    async touchDevice(sn, { ip, info, direction } = {}) {
      const d = devices.get(sn) ?? {};
      devices.set(sn, { ...d, ip: ip ?? d.ip, lastSeen: iso(), ...(info ? { info } : {}), ...(direction ? { direction } : {}) });
    },
    async setDevice(sn, { direction, name } = {}) {
      const d = devices.get(sn) ?? {};
      devices.set(sn, { ...d, ...(direction ? { direction } : {}), ...(name ? { name } : {}) });
    },
    async listDevices() {
      const out = {};
      for (const [sn, d] of devices) out[sn] = { ...d, ...parseInfo(d.info), direction: d.direction && d.direction !== 'UNKNOWN' ? d.direction : null };
      return out;
    },

    // Only enough is kept to recognise a repeat: the punch itself goes to the HRMS in the webhook.
    async addPunch(p) {
      const id = `${p.sn}|${p.pin}|${p.time}`;
      if (punchKeys.has(id)) return false;
      if (punchKeys.size >= MAX_PUNCH_KEYS) { punchKeys.clear(); punchTimes.clear(); console.warn('memory: punch memory reset (limit reached)'); }
      punchKeys.add(id);
      const k = `${p.sn}|${p.pin}`, list = punchTimes.get(k) ?? [];
      list.push(toMs(p)); if (list.length > 500) list.splice(0, list.length - 500);
      punchTimes.set(k, list);
      return true;
    },
    async punchTimesNear(sn, pin, fromMs, toMsx) { return (punchTimes.get(`${sn}|${pin}`) ?? []).filter(t => t >= fromMs && t <= toMsx); },
    async addDuplicate(p, reason) { console.log('DUPLICATE', JSON.stringify({ ...p, reason })); },

    async saveUpload(sn, { users = [], templates = [] }) {
      const d = slot(sn), at = iso();
      for (const u of users) d.users[u.pin] = { name: u.name, pri: u.pri, card: u.card, grp: u.grp, raw: u.raw, at };
      for (const t of templates) { d.bio[t.key] = { pin: t.pin, type: t.type, hash: t.hash, at }; lines.set(`${sn}|${t.key}`, t.line); }
    },
    async getInventory() { return structuredClone(Object.fromEntries(inventory)); },
    async getTemplateLine(sn, key) { return lines.get(`${sn}|${key}`) ?? null; },

    async enqueue(sn, cmd, key, source = 'manual', reference = null) {
      if (key && commands.some(c => c.sn === sn && c.key === key && (c.status === 'pending' || c.status === 'sent'))) return null;
      const id = nextId++;
      commands.push({ id, sn, cmd, ...(key ? { key } : {}), source, reference, status: 'pending', queuedAt: iso() });
      if (commands.length > MAX_COMMANDS) {                                              // forget the oldest finished ones first
        const i = commands.findIndex(c => c.status === 'done' || c.status === 'failed');
        commands.splice(i >= 0 ? i : 0, 1);
      }
      return id;
    },
    async claimPending(sn, limit = Infinity) {
      const out = commands.filter(c => c.sn === sn && c.status === 'pending').slice(0, limit);
      out.forEach(c => { c.status = 'sent'; c.sentAt = iso(); });
      return out.map(c => ({ id: c.id, cmd: c.cmd }));
    },
    // A command handed out more than timeoutSeconds ago with no answer (the device lost power or network, or the reply was lost) goes back to
    // pending and is handed out again; after maxAttempts unanswered deliveries it is marked failed with no return code. Either way its
    // "already in flight" lock is released when it fails, so the same action can be queued again. Every command this app sends is safe to run twice.
    // -> { requeued: [ids], failed: [ids] }
    async requeueStale(sn, { timeoutSeconds, maxAttempts }) {
      const cutoff = Date.now() - timeoutSeconds * 1000, out = { requeued: [], failed: [] };
      for (const c of commands) {
        if (c.sn !== sn || c.status !== 'sent' || !c.sentAt || Date.parse(c.sentAt) >= cutoff) continue;
        c.unanswered = (c.unanswered || 0) + 1;
        if (c.unanswered >= maxAttempts) { c.status = 'failed'; c.doneAt = iso(); out.failed.push(c.id); }
        else { c.status = 'pending'; delete c.sentAt; out.requeued.push(c.id); }
      }
      return out;
    },
    async reportResult(sn, id, returnCode) {
      const c = commands.find(x => x.sn === sn && String(x.id) === String(id));
      if (!c) return false;
      c.status = String(returnCode) === '0' ? 'done' : 'failed'; c.return = String(returnCode); c.doneAt = iso();
      return true;
    },
    async getCommand(sn, id) {
      const c = commands.find(x => x.sn === sn && String(x.id) === String(id));
      return c && { id: c.id, status: c.status, returnCode: c.return != null ? Number(c.return) : null, queuedAt: c.queuedAt, doneAt: c.doneAt ?? null,
        type: c.cmd.split(' ').slice(0, 3).join(' '), source: c.source ?? null, reference: c.reference ?? null, unanswered: c.unanswered ?? 0 };
    },

    async markDeleted(pin, ttlSeconds = 86400) { deleted.set(pin, Date.now() + ttlSeconds * 1000); },
    async clearDeleted(pin) { deleted.delete(pin); },
    async deletedPins() { const now = Date.now(); return new Set([...deleted].filter(([, t]) => t > now).map(([p]) => p)); },
    async deleteUser(sn, pin) {
      const d = inventory.get(sn); if (!d) return;
      delete d.users[pin];
      for (const k of Object.keys(d.bio)) if (k.startsWith(`${pin}:`)) { delete d.bio[k]; lines.delete(`${sn}|${k}`); }
    },

    // --- webhook outbox (in memory: events not yet delivered are lost if the process stops) ---
    async addEvent(e) {
      events.push({ id: e.id, type: e.type, body: e.body, createdAt: e.createdAt, status: 'pending', attempts: 0, nextAttemptAt: Date.now() });
      if (events.length > MAX_EVENTS) {
        events.splice(0, events.length - MAX_EVENTS);
        if (Date.now() - droppedWarned > 60000) { droppedWarned = Date.now(); console.error(`WEBHOOK: more than ${MAX_EVENTS} events are waiting (is the HRMS reachable?): the oldest were dropped`); }
      }
    },
    async claimEvents(limit, leaseSeconds) {
      const now = Date.now();
      const due = events.filter(e => e.status === 'pending' && e.nextAttemptAt <= now).slice(0, limit);
      due.forEach(e => { e.nextAttemptAt = now + leaseSeconds * 1000; });
      return due.map(e => ({ id: e.id, type: e.type, body: e.body, attempts: e.attempts }));
    },
    async eventDone(id) { const i = events.findIndex(e => e.id === id); if (i >= 0) events.splice(i, 1); },
    async eventRetry(id, attempts, nextAtMs, error) { const e = events.find(x => x.id === id); if (e) Object.assign(e, { attempts, nextAttemptAt: nextAtMs, lastError: error }); },
    async eventDead(id, attempts, error) { const e = events.find(x => x.id === id); if (e) Object.assign(e, { status: 'dead', attempts, lastError: error }); },
    async listEvents(status, limit = 50) {
      return events.filter(e => !status || e.status === status).slice(0, limit)
        .map(e => ({ id: e.id, type: e.type, status: e.status, attempts: e.attempts, nextAttemptAt: new Date(e.nextAttemptAt).toISOString(), lastError: e.lastError ?? null, createdAt: e.createdAt }));
    },
  };
}

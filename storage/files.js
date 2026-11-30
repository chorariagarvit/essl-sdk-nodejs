// Files backend: JSON / JSONL under ./data (the original storage). Single process only.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { toMs } from '../dedupe.js';
import { parseInfo } from './common.js';

const DIR = process.env.DATA_DIR || 'data';
const F = n => `${DIR}/${n}`;
const loadJson = (f, d) => { try { return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : d; } catch { return d; } };
const saveJson = (f, v) => { mkdirSync(DIR, { recursive: true, mode: 0o700 }); writeFileSync(f, JSON.stringify(v, null, 2), { mode: 0o600 }); };
const appendLine = (f, o) => { mkdirSync(DIR, { recursive: true, mode: 0o700 }); appendFileSync(f, JSON.stringify(o) + '\n', { mode: 0o600 }); };
const readLines = f => { try { return readFileSync(f, 'utf8').split('\n').filter(Boolean).map(JSON.parse); } catch { return []; } };

export function createFilesStorage() {
  let times = new Map();            // "sn|pin" -> epoch ms of stored punches (for the duplicate check)
  let keys = new Set();             // "sn|pin|time" -> exact resend guard
  const k = (sn, pin) => `${sn}|${pin}`;

  return {
    name: 'files',
    async init() {
      mkdirSync(DIR, { recursive: true, mode: 0o700 });
      times = new Map(); keys = new Set();
      for (const p of readLines(F('punches.jsonl'))) {
        (times.get(k(p.sn, p.pin)) ?? times.set(k(p.sn, p.pin), []).get(k(p.sn, p.pin))).push(toMs(p));
        keys.add(`${p.sn}|${p.pin}|${p.time}`);
      }
    },
    async close() {},
    // Cheap "can I still store things?" check for the health endpoints: the data folder must be writable.
    // Creating (and deleting) a new file fails on a full disk, a read-only mount or a folder we cannot write to,
    // which rewriting an existing file would not.
    async ping() { mkdirSync(DIR, { recursive: true, mode: 0o700 }); const f = F(`.health-${process.pid}`); writeFileSync(f, String(Date.now()), { mode: 0o600 }); unlinkSync(f); },

    async logRaw(entry) { try { appendLine(F('raw.jsonl'), entry); } catch (e) { console.error('raw log failed:', e.message); } },

    async touchDevice(sn, { ip, info, direction } = {}) {
      const d = loadJson(F('devices.json'), {});
      d[sn] = { ...d[sn], ip, lastSeen: new Date().toISOString(), ...(info ? { info } : {}), ...(direction ? { direction } : {}) };
      saveJson(F('devices.json'), d);
    },
    async setDevice(sn, { direction, name } = {}) {
      const d = loadJson(F('devices.json'), {});
      d[sn] = { ...d[sn], ...(direction ? { direction } : {}), ...(name ? { name } : {}) };
      saveJson(F('devices.json'), d);
    },
    async listDevices() {
      const d = loadJson(F('devices.json'), {});
      for (const v of Object.values(d)) Object.assign(v, parseInfo(v.info));          // adds model, firmware, userCount, logCount
      return d;
    },

    async addPunch(p) {
      const id = `${p.sn}|${p.pin}|${p.time}`;
      if (keys.has(id)) return false;
      keys.add(id);
      (times.get(k(p.sn, p.pin)) ?? times.set(k(p.sn, p.pin), []).get(k(p.sn, p.pin))).push(toMs(p));
      appendLine(F('punches.jsonl'), p);
      return true;
    },
    async punchTimesNear(sn, pin, fromMs, toMsx) { return (times.get(k(sn, pin)) ?? []).filter(t => t >= fromMs && t <= toMsx); },
    async addDuplicate(p, reason) { appendLine(F('punches-duplicates.jsonl'), { ...p, reason }); },

    // users: [{pin, name, pri, card, grp, raw}]   templates: [{key, pin, type, no, index, hash, line}]
    async saveUpload(sn, { users = [], templates = [] }) {
      const inv = loadJson(F('inventory.json'), {}), tpl = loadJson(F('templates.json'), {});
      const d = (inv[sn] ??= { users: {}, bio: {} }); tpl[sn] ??= {};
      const at = new Date().toISOString();                           // when the device last reported this entry (used by the sync API)
      for (const u of users) d.users[u.pin] = { name: u.name, pri: u.pri, card: u.card, grp: u.grp, raw: u.raw, at };
      for (const t of templates) { d.bio[t.key] = { pin: t.pin, type: t.type, hash: t.hash, at }; tpl[sn][t.key] = t.line; }
      d.updatedAt = new Date().toISOString();
      saveJson(F('inventory.json'), inv); saveJson(F('templates.json'), tpl);
    },
    async getInventory() { return loadJson(F('inventory.json'), {}); },
    async getTemplateLine(sn, key) { return loadJson(F('templates.json'), {})[sn]?.[key] ?? null; },

    // Returns the new command id, or null if the same `key` is already pending/sent for that device.
    async enqueue(sn, cmd, key, source = 'manual', reference = null) {
      const queue = loadJson(F('queue.json'), {});
      if (key && (queue[sn] || []).some(c => c.key === key && (c.status === 'pending' || c.status === 'sent'))) return null;
      const id = Math.max(0, ...Object.values(queue).flat().map(c => c.id)) + 1;
      (queue[sn] ??= []).push({ id, cmd, ...(key ? { key } : {}), status: 'pending', queuedAt: new Date().toISOString(), source, ...(reference ? { reference } : {}) });
      saveJson(F('queue.json'), queue);
      return id;
    },
    async claimPending(sn, limit = Infinity) {
      const queue = loadJson(F('queue.json'), {});
      const pending = (queue[sn] || []).filter(c => c.status === 'pending').slice(0, limit);
      if (!pending.length) return [];
      pending.forEach(c => { c.status = 'sent'; c.sentAt = new Date().toISOString(); });
      saveJson(F('queue.json'), queue);
      return pending.map(c => ({ id: c.id, cmd: c.cmd }));
    },
    async reportResult(sn, id, returnCode) {
      const queue = loadJson(F('queue.json'), {});
      const c = (queue[sn] || []).find(x => String(x.id) === String(id));
      if (!c) return false;
      c.status = String(returnCode) === '0' ? 'done' : 'failed'; c.return = String(returnCode); c.doneAt = new Date().toISOString();
      saveJson(F('queue.json'), queue);
      return true;
    },

    async getCommand(sn, id) {
      const c = (loadJson(F('queue.json'), {})[sn] || []).find(x => String(x.id) === String(id));
      return c && { id: c.id, status: c.status, returnCode: c.return != null ? Number(c.return) : null, queuedAt: c.queuedAt, doneAt: c.doneAt ?? null, type: c.cmd.split(' ').slice(0, 3).join(' '), source: c.source ?? null, reference: c.reference ?? null };
    },

    // Deleted-user markers: stop the relay re-adding a user that was just removed (auto-expire).
    async markDeleted(pin, ttlSeconds = 86400) { const d = loadJson(F('deleted.json'), {}); d[pin] = new Date(Date.now() + ttlSeconds * 1000).toISOString(); saveJson(F('deleted.json'), d); },
    async clearDeleted(pin) { const d = loadJson(F('deleted.json'), {}); delete d[pin]; saveJson(F('deleted.json'), d); },
    async deletedPins() { const now = new Date().toISOString(); return new Set(Object.entries(loadJson(F('deleted.json'), {})).filter(([, t]) => t > now).map(([p]) => p)); },
    // Forget a user (and their templates) in the saved inventory of one device.
    async deleteUser(sn, pin) {
      const inv = loadJson(F('inventory.json'), {}), tpl = loadJson(F('templates.json'), {});
      if (inv[sn]) { delete inv[sn].users[pin]; for (const k of Object.keys(inv[sn].bio)) if (k.startsWith(`${pin}:`)) delete inv[sn].bio[k]; }
      if (tpl[sn]) for (const k of Object.keys(tpl[sn])) if (k.startsWith(`${pin}:`)) delete tpl[sn][k];
      saveJson(F('inventory.json'), inv); saveJson(F('templates.json'), tpl);
    },

    // --- webhook outbox ---
    async addEvent(e) { const a = loadJson(F('webhook-events.json'), []); a.push({ id: e.id, type: e.type, body: e.body, createdAt: e.createdAt, status: 'pending', attempts: 0, nextAttemptAt: Date.now() }); saveJson(F('webhook-events.json'), a); },
    async claimEvents(limit, leaseSeconds) {
      const a = loadJson(F('webhook-events.json'), []), now = Date.now();
      const due = a.filter(e => e.status === 'pending' && e.nextAttemptAt <= now).sort((x, y) => x.createdAt.localeCompare(y.createdAt)).slice(0, limit);
      due.forEach(e => { e.nextAttemptAt = now + leaseSeconds * 1000; });
      if (due.length) saveJson(F('webhook-events.json'), a);
      return due.map(e => ({ id: e.id, type: e.type, body: e.body, attempts: e.attempts }));
    },
    async eventDone(id) { saveJson(F('webhook-events.json'), loadJson(F('webhook-events.json'), []).filter(e => e.id !== id)); },
    async eventRetry(id, attempts, nextAtMs, error) { const a = loadJson(F('webhook-events.json'), []), e = a.find(x => x.id === id); if (e) { Object.assign(e, { attempts, nextAttemptAt: nextAtMs, lastError: error }); saveJson(F('webhook-events.json'), a); } },
    async eventDead(id, attempts, error) { const a = loadJson(F('webhook-events.json'), []), e = a.find(x => x.id === id); if (e) { Object.assign(e, { status: 'dead', attempts, lastError: error }); saveJson(F('webhook-events.json'), a); } },
    async listEvents(status, limit = 50) {
      return loadJson(F('webhook-events.json'), []).filter(e => !status || e.status === status).slice(0, limit)
        .map(e => ({ id: e.id, type: e.type, status: e.status, attempts: e.attempts, nextAttemptAt: new Date(e.nextAttemptAt).toISOString(), lastError: e.lastError ?? null, createdAt: e.createdAt }));
    },
  };
}

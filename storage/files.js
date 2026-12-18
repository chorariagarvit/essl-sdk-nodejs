// Files backend: JSON / JSONL under ./data (the original storage). Single process only.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, existsSync, unlinkSync, renameSync, statSync } from 'node:fs';
import { toMs } from '../dedupe.js';
import { parseInfo } from './common.js';

const DIR = process.env.DATA_DIR || 'data';
const F = n => `${DIR}/${n}`;
// Reads are cached per file and refreshed only when the file changed on disk (size + mtime), so a device poll does not re-parse a big
// queue, yet set-device.js / queue-cmd.js running as separate processes are still seen. Callers get a private copy (they mutate it, then save).
const cache = new Map();                                    // file -> { sig, text }
const sigOf = f => { try { const st = statSync(f); return `${st.size}:${st.mtimeMs}`; } catch { return null; } };
const loadJson = (f, d) => {
  const sig = sigOf(f);
  if (sig == null) return d;
  let c = cache.get(f);
  if (!c || c.sig !== sig) { try { c = { sig, text: readFileSync(f, 'utf8') }; } catch { return d; } cache.set(f, c); }
  try { return JSON.parse(c.text); } catch { return d; }
};
// Written to a temporary file and renamed into place: a crash or a full disk can never leave a half-written (corrupt) file behind.
const saveJson = (f, v, pretty = false) => {
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const text = JSON.stringify(v, null, pretty ? 2 : 0), tmp = `${f}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, f);
  cache.set(f, { sig: sigOf(f), text });
};
const appendLine = (f, o) => { mkdirSync(DIR, { recursive: true, mode: 0o700 }); appendFileSync(f, JSON.stringify(o) + '\n', { mode: 0o600 }); };
const readLines = f => { try { return readFileSync(f, 'utf8').split('\n').filter(Boolean).map(JSON.parse); } catch { return []; } };

// Command ids only go up, even after old commands are archived: the counter lives in its own file.
const nextId = queue => {
  let top = loadJson(F('queue-seq.json'), { last: 0 }).last;
  for (const list of Object.values(queue)) for (const c of list) if (c.id > top) top = c.id;      // (a loop, not Math.max(...all): a huge spread overflows the stack)
  saveJson(F('queue-seq.json'), { last: top + 1 });
  return top + 1;
};
// Finished commands older than QUEUE_RETENTION_DAYS (default 30) move to queue-archive.jsonl, so queue.json (re-written on every poll that hands out work) stays small.
const KEEP_MS = Math.max(0, Number(process.env.QUEUE_RETENTION_DAYS ?? 30)) * 86400000;
let lastCompact = 0;
function compact(queue) {
  if (Date.now() - lastCompact < 3600000) return;           // at most hourly
  lastCompact = Date.now();
  const cutoff = new Date(Date.now() - KEEP_MS).toISOString();
  for (const [sn, list] of Object.entries(queue)) {
    const old = list.filter(c => (c.status === 'done' || c.status === 'failed') && (c.doneAt || c.queuedAt) < cutoff);
    if (!old.length) continue;
    for (const c of old) appendLine(F('queue-archive.jsonl'), { sn, ...c });
    queue[sn] = list.filter(c => !old.includes(c));
  }
}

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
      saveJson(F('devices.json'), d, true);
    },
    async setDevice(sn, { direction, name } = {}) {
      const d = loadJson(F('devices.json'), {});
      d[sn] = { ...d[sn], ...(direction ? { direction } : {}), ...(name ? { name } : {}) };
      saveJson(F('devices.json'), d, true);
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
      const id = nextId(queue);
      compact(queue);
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
    // A command handed out more than timeoutSeconds ago with no answer (the device lost power or network, or the reply was lost) goes back to
    // pending and is handed out again; after maxAttempts unanswered deliveries it is marked failed with no return code. Either way its
    // "already in flight" lock is released when it fails, so the same action can be queued again. Every command this app sends is safe to run twice.
    // -> { requeued: [ids], failed: [ids] }
    async requeueStale(sn, { timeoutSeconds, maxAttempts }) {
      const queue = loadJson(F('queue.json'), {}), cutoff = new Date(Date.now() - timeoutSeconds * 1000).toISOString(), out = { requeued: [], failed: [] };
      for (const c of queue[sn] || []) {
        if (c.status !== 'sent' || !c.sentAt || c.sentAt >= cutoff) continue;
        c.unanswered = (c.unanswered || 0) + 1;
        if (c.unanswered >= maxAttempts) { c.status = 'failed'; c.doneAt = new Date().toISOString(); out.failed.push(c.id); }
        else { c.status = 'pending'; delete c.sentAt; out.requeued.push(c.id); }
      }
      if (out.requeued.length || out.failed.length) saveJson(F('queue.json'), queue);
      return out;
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
      return c && { id: c.id, status: c.status, returnCode: c.return != null ? Number(c.return) : null, queuedAt: c.queuedAt, doneAt: c.doneAt ?? null, type: c.cmd.split(' ').slice(0, 3).join(' '), source: c.source ?? null, reference: c.reference ?? null, unanswered: c.unanswered ?? 0 };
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

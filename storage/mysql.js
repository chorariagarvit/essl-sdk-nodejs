// MySQL backend (MySQL 8 / Amazon Aurora MySQL 3). Schema: db/mysql/001_create_essl_attendance.sql
// Env: MYSQL_URL (e.g. mysql://user:pass@host:3306/essl_attendance), MYSQL_POOL_MAX (5), MYSQL_SSL=require for Aurora/RDS.
// All times are stored and compared in UTC; every connection is switched to UTC, and dates cross the driver as UTC.
import { parseInfo, VERIFY_CODE, redactTemplates, parseTemplateLine } from './common.js';
import { deviceDate } from '../device-time.js';

const DUP = 1062;                                         // MySQL "duplicate entry" error number

export async function createMysqlStorage() {
  const { default: mysql } = await import('mysql2/promise');
  if (!process.env.MYSQL_URL) throw new Error('MYSQL_URL is not set');
  const u = new URL(process.env.MYSQL_URL);
  const pool = mysql.createPool({
    host: u.hostname, port: Number(u.port || 3306), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password),
    database: u.pathname.replace(/^\//, '') || 'essl_attendance', connectionLimit: Number(process.env.MYSQL_POOL_MAX || 5),
    timezone: 'Z', supportBigNumbers: true, bigNumberStrings: false, charset: 'utf8mb4',
    ssl: process.env.MYSQL_SSL === 'require' ? { rejectUnauthorized: process.env.MYSQL_SSL_REJECT_UNAUTHORIZED !== 'false' } : undefined,
  });
  pool.pool.on('connection', c => c.query("SET time_zone = '+00:00'"));
  const q = async (sql, params) => (await pool.query(sql, params))[0];
  const ensureDevice = sn => q('INSERT IGNORE INTO devices (serial_number) VALUES (?)', [sn]);
  const keyOf = (sn, key) => { const k = `${sn}|${key}`; return k.length > 250 ? `${sn}|#${Buffer.from(key).toString('base64').slice(0, 40)}${k.length}` : k; };
  const kv = line => Object.fromEntries(line.split('\t').map(x => { const i = x.indexOf('='); return [x.slice(0, i), x.slice(i + 1)]; }));

  return {
    name: 'mysql',
    async init() {
      try { await q('SELECT 1'); }
      catch (e) {
        if (e.code === 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED') throw new Error('MySQL needs an encrypted connection for this user (caching_sha2_password): set MYSQL_SSL=require. ' + e.message);
        throw e;
      }
    },
    async close() { await pool.end(); },
    async ping() { await q('SELECT 1'); },

    // Raw bodies carry biometric templates: metadata only (RAW_LOG_BODY=1 adds the body, templates redacted).
    async logRaw(e) {
      const line = { t: e.t, ip: e.ip, method: e.method, url: e.url, bytes: e.body?.length ?? 0 };
      if (process.env.RAW_LOG_BODY === '1') line.body = redactTemplates(e.body);
      console.log('RAW', JSON.stringify(line));
    },

    async touchDevice(sn, { ip, info, direction } = {}) {
      const i = parseInfo(info);
      await q(`INSERT INTO devices (serial_number, ip_address, direction, model, firmware, user_count, log_count, last_seen_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?) AS new
               ON DUPLICATE KEY UPDATE ip_address = COALESCE(new.ip_address, devices.ip_address),
                 direction = IF(new.direction = 'UNKNOWN', devices.direction, new.direction),
                 model = COALESCE(new.model, devices.model), firmware = COALESCE(new.firmware, devices.firmware),
                 user_count = COALESCE(new.user_count, devices.user_count), log_count = COALESCE(new.log_count, devices.log_count),
                 last_seen_at = new.last_seen_at`,
        [sn, ip || null, direction || 'UNKNOWN', i.model || null, i.firmware || null, i.userCount ?? null, i.logCount ?? null, new Date()]);
    },
    async setDevice(sn, { direction, name } = {}) {
      const sets = [direction ? 'direction = new.direction' : null, name ? 'name = new.name' : null, 'updated_at = CURRENT_TIMESTAMP(3)'].filter(Boolean);
      await q(`INSERT INTO devices (serial_number, direction, name) VALUES (?, ?, ?) AS new ON DUPLICATE KEY UPDATE ${sets.join(', ')}`, [sn, direction || 'UNKNOWN', name || null]);
    },
    async listDevices() {
      const rows = await q('SELECT serial_number, name, direction, ip_address, last_seen_at, model, firmware, user_count FROM devices');
      return Object.fromEntries(rows.map(r => [r.serial_number, { ip: r.ip_address, name: r.name, lastSeen: r.last_seen_at?.toISOString(),
        direction: r.direction === 'UNKNOWN' ? null : r.direction, model: r.model, firmware: r.firmware, userCount: r.user_count }]));
    },

    async addPunch(p) {
      await ensureDevice(p.sn);
      try {
        await q(`INSERT INTO punches (serial_number, user_pin, punched_at, direction, state_code, state, verify_method, verify_code, device_status, workcode)
                 VALUES (?,?,?,?,?,?,?,?,?,?)`,
          [p.sn, p.pin, deviceDate(p.time), p.direction || 'UNKNOWN', p.stateCode ?? null, p.state ?? null, p.verify ?? null,
           VERIFY_CODE[p.verify] ?? null, Number.isFinite(Number(p.status)) ? Number(p.status) : null, p.workcode ?? null]);
        return true;
      } catch (e) { if (e.errno === DUP) return false; throw e; }
    },
    async punchTimesNear(sn, pin, fromMs, toMs) {
      const rows = await q('SELECT punched_at FROM punches WHERE serial_number = ? AND user_pin = ? AND punched_at BETWEEN ? AND ?', [sn, pin, new Date(fromMs), new Date(toMs)]);
      return rows.map(r => r.punched_at.getTime());
    },
    // Audit only: goes to the application log, not to a table.
    async addDuplicate(p, reason) { console.log('DUPLICATE', JSON.stringify({ ...p, reason })); },

    async saveUpload(sn, { users = [], templates = [] }) {
      if (!users.length && !templates.length) return;
      await ensureDevice(sn);
      for (const u of users) {
        await q(`INSERT INTO device_users (serial_number, user_pin, name, privilege, card_number, group_no, raw_line, updated_at) VALUES (?,?,?,?,?,?,?,?) AS new
                 ON DUPLICATE KEY UPDATE name = new.name, privilege = new.privilege, card_number = new.card_number, group_no = new.group_no, raw_line = new.raw_line, updated_at = new.updated_at`,
          [sn, u.pin, u.name || null, Number(u.pri) || 0, u.card || null, Number(u.grp) || 1, u.raw, new Date()]);
      }
      for (const t of templates) {
        const f = parseTemplateLine(t.line);
        await q(`INSERT INTO face_templates (serial_number, user_pin, bio_type, bio_no, bio_index, valid, major_version, minor_version, template, template_hash, raw_line, updated_at)
                 VALUES (?,?,?,?,?,?,?,?,?,?,?,?) AS new
                 ON DUPLICATE KEY UPDATE valid = new.valid, major_version = new.major_version, minor_version = new.minor_version,
                   template = new.template, template_hash = new.template_hash, raw_line = new.raw_line, updated_at = new.updated_at`,
          [sn, t.pin, Number(t.type), Number(t.no), Number(t.index), f.valid ? 1 : 0, f.major, f.minor, f.data || '', t.hash, t.line, new Date()]);
      }
    },
    async getInventory() {
      const inv = {}, slot = sn => (inv[sn] ??= { users: {}, bio: {} });
      for (const r of await q('SELECT serial_number, user_pin, name, privilege, card_number, group_no, raw_line, updated_at FROM device_users'))
        slot(r.serial_number).users[r.user_pin] = { name: r.name || '', pri: String(r.privilege), card: r.card_number || '', grp: String(r.group_no), raw: r.raw_line, at: r.updated_at.toISOString() };
      for (const r of await q('SELECT serial_number, user_pin, bio_type, bio_no, bio_index, template_hash, updated_at FROM face_templates'))
        slot(r.serial_number).bio[`${r.user_pin}:${r.bio_type}:${r.bio_no}:${r.bio_index}`] = { pin: r.user_pin, type: String(r.bio_type), hash: r.template_hash, at: r.updated_at.toISOString() };
      return inv;
    },
    async getTemplateLine(sn, key) {
      const [pin, type, no, idx] = key.split(':');
      const rows = await q('SELECT raw_line FROM face_templates WHERE serial_number=? AND user_pin=? AND bio_type=? AND bio_no=? AND bio_index=?', [sn, pin, type, no, idx]);
      return rows[0]?.raw_line ?? null;
    },

    async enqueue(sn, cmd, key, source = 'manual', reference = null) {
      await ensureDevice(sn);
      try {
        const r = await q('INSERT INTO command_queue (serial_number, command, dedupe_key, open_key, source, reference) VALUES (?,?,?,?,?,?)',
          [sn, cmd, key ? key.slice(0, 190) : null, key ? keyOf(sn, key) : null, source, reference || null]);
        return Number(r.insertId);
      } catch (e) { if (e.errno === DUP) return null; throw e; }                 // the same keyed command is still in flight
    },
    async claimPending(sn, limit = 1000000) {
      const c = await pool.getConnection();
      try {
        await c.beginTransaction();
        const [rows] = await c.query("SELECT id, command FROM command_queue WHERE serial_number = ? AND status = 'pending' ORDER BY id LIMIT ? FOR UPDATE SKIP LOCKED", [sn, limit]);
        if (rows.length) await c.query("UPDATE command_queue SET status = 'sent', sent_at = ? WHERE id IN (?)", [new Date(), rows.map(r => r.id)]);
        await c.commit();
        return rows.map(r => ({ id: Number(r.id), cmd: r.command }));
      } catch (e) { await c.rollback(); throw e; } finally { c.release(); }
    },
    // A command handed out more than timeoutSeconds ago with no answer (the device lost power or network, or the reply was lost) goes back to
    // pending and is handed out again; after maxAttempts unanswered deliveries it is marked failed with no return code. Either way its
    // "already in flight" lock is released when it fails, so the same action can be queued again. Every command this app sends is safe to run twice.
    // Needs the unanswered column (db/schema/mysql.sql; an older install: see db/schema/README.md).
    // -> { requeued: [ids], failed: [ids] }
    async requeueStale(sn, { timeoutSeconds, maxAttempts }) {
      const c = await pool.getConnection(), out = { requeued: [], failed: [] };
      try {
        await c.beginTransaction();
        const [rows] = await c.query("SELECT id, unanswered FROM command_queue WHERE serial_number = ? AND status = 'sent' AND sent_at < ? FOR UPDATE SKIP LOCKED",
          [sn, new Date(Date.now() - timeoutSeconds * 1000)]);
        for (const r of rows) (r.unanswered + 1 >= maxAttempts ? out.failed : out.requeued).push(Number(r.id));
        if (out.failed.length) await c.query("UPDATE command_queue SET status = 'failed', unanswered = unanswered + 1, done_at = ?, open_key = NULL WHERE id IN (?)", [new Date(), out.failed]);
        if (out.requeued.length) await c.query("UPDATE command_queue SET status = 'pending', unanswered = unanswered + 1, sent_at = NULL WHERE id IN (?)", [out.requeued]);
        await c.commit();
        return out;
      } catch (e) { await c.rollback(); throw e; } finally { c.release(); }
    },
    async reportResult(sn, id, returnCode) {
      const code = Number(returnCode);
      const r = await q(`UPDATE command_queue SET status = ?, return_code = ?, done_at = ?, open_key = NULL WHERE serial_number = ? AND id = ?`,
        [code === 0 ? 'done' : 'failed', Number.isFinite(code) ? code : -1, new Date(), sn, Number(id)]);
      return r.affectedRows === 1;
    },
    async getCommand(sn, id) {
      const c = (await q('SELECT * FROM command_queue WHERE serial_number = ? AND id = ?', [sn, Number(id)]))[0];
      return c && { id: Number(c.id), status: c.status, returnCode: c.return_code, queuedAt: c.queued_at?.toISOString(), doneAt: c.done_at?.toISOString() ?? null,
        type: c.command.split(' ').slice(0, 3).join(' '), source: c.source ?? null, reference: c.reference ?? null, unanswered: c.unanswered ?? 0 };
    },

    // Deleted-user markers: stop the relay re-adding a user that was just removed (auto-expire).
    async markDeleted(pin, ttlSeconds = 86400) {
      await q('INSERT INTO deleted_users (user_pin, expires_at) VALUES (?, ?) AS new ON DUPLICATE KEY UPDATE expires_at = new.expires_at, deleted_at = CURRENT_TIMESTAMP(3)', [pin, new Date(Date.now() + ttlSeconds * 1000)]);
    },
    async clearDeleted(pin) { await q('DELETE FROM deleted_users WHERE user_pin = ?', [pin]); },
    async deletedPins() { return new Set((await q('SELECT user_pin FROM deleted_users WHERE expires_at > ?', [new Date()])).map(r => r.user_pin)); },
    // Forget a user (and their templates) in the saved inventory of one device.
    async deleteUser(sn, pin) {
      await q('DELETE FROM device_users WHERE serial_number = ? AND user_pin = ?', [sn, pin]);
      await q('DELETE FROM face_templates WHERE serial_number = ? AND user_pin = ?', [sn, pin]);
    },

    // --- webhook outbox ---
    async addEvent(e) { await q('INSERT INTO webhook_events (id, type, body, created_at) VALUES (?,?,?,?)', [e.id, e.type, e.body, new Date(e.createdAt)]); },
    async claimEvents(limit, leaseSeconds) {
      const c = await pool.getConnection();
      try {
        await c.beginTransaction();
        const [rows] = await c.query("SELECT id, type, body, attempts FROM webhook_events WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY created_at LIMIT ? FOR UPDATE SKIP LOCKED", [new Date(), limit]);
        if (rows.length) await c.query('UPDATE webhook_events SET next_attempt_at = ? WHERE id IN (?)', [new Date(Date.now() + leaseSeconds * 1000), rows.map(r => r.id)]);
        await c.commit();
        return rows.map(r => ({ id: r.id, type: r.type, body: r.body, attempts: r.attempts }));
      } catch (e) { await c.rollback(); throw e; } finally { c.release(); }
    },
    async eventDone(id) { await q('DELETE FROM webhook_events WHERE id = ?', [id]); },
    async eventRetry(id, attempts, nextAtMs, error) { await q('UPDATE webhook_events SET attempts = ?, next_attempt_at = ?, last_error = ? WHERE id = ?', [attempts, new Date(nextAtMs), String(error).slice(0, 500), id]); },
    async eventDead(id, attempts, error) { await q("UPDATE webhook_events SET status = 'dead', attempts = ?, last_error = ? WHERE id = ?", [attempts, String(error).slice(0, 500), id]); },
    async listEvents(status, limit = 50) {
      const rows = await q(`SELECT id, type, status, attempts, next_attempt_at, last_error, created_at FROM webhook_events ${status ? 'WHERE status = ?' : ''} ORDER BY created_at LIMIT ?`, status ? [status, limit] : [limit]);
      return rows.map(r => ({ id: r.id, type: r.type, status: r.status, attempts: r.attempts, nextAttemptAt: r.next_attempt_at.toISOString(), lastError: r.last_error, createdAt: r.created_at.toISOString() }));
    },
  };
}

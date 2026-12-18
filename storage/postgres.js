// Aurora / PostgreSQL backend. Schema: db/001_create_essl_attendance.sql + db/002_add_raw_lines.sql
// Connection: DATABASE_URL (e.g. postgres://user:pass@host:5432/essl_attendance) or the standard PG* variables.
import { parseInfo, VERIFY_CODE, toUtcIso, redactTemplates, parseTemplateLine } from './common.js';
import { deviceIso } from '../device-time.js';

export async function createPostgresStorage() {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    max: Number(process.env.PG_POOL_MAX || 5),
    ssl: process.env.PGSSLMODE === 'require' ? { rejectUnauthorized: process.env.PG_SSL_REJECT_UNAUTHORIZED !== 'false' } : undefined,
  });
  const q = (text, params) => pool.query(text, params);
  const ensureDevice = sn => q('INSERT INTO attendance.devices (serial_number) VALUES ($1) ON CONFLICT DO NOTHING', [sn]);

  return {
    name: 'postgres',
    async init() { await q('SELECT 1'); },
    async close() { await pool.end(); },
    async ping() { await q('SELECT 1'); },

    // Raw bodies carry biometric templates, so they are not logged here: metadata only (RAW_LOG_BODY=1 adds the body, templates redacted).
    async logRaw(e) {
      const line = { t: e.t, ip: e.ip, method: e.method, url: e.url, bytes: e.body?.length ?? 0 };
      if (process.env.RAW_LOG_BODY === '1') line.body = redactTemplates(e.body);
      console.log('RAW', JSON.stringify(line));
    },

    async touchDevice(sn, { ip, info, direction } = {}) {
      const i = parseInfo(info);
      await q(`INSERT INTO attendance.devices (serial_number, ip_address, direction, model, firmware, user_count, log_count, last_seen_at)
               VALUES ($1, $2, COALESCE($3,'UNKNOWN'), $4, $5, $6, $7, now())
               ON CONFLICT (serial_number) DO UPDATE SET
                 ip_address = COALESCE(EXCLUDED.ip_address, attendance.devices.ip_address),
                 direction  = CASE WHEN $3 IS NULL THEN attendance.devices.direction ELSE EXCLUDED.direction END,
                 model      = COALESCE(EXCLUDED.model, attendance.devices.model),
                 firmware   = COALESCE(EXCLUDED.firmware, attendance.devices.firmware),
                 user_count = COALESCE(EXCLUDED.user_count, attendance.devices.user_count),
                 log_count  = COALESCE(EXCLUDED.log_count, attendance.devices.log_count),
                 last_seen_at = now(), updated_at = now()`,
        [sn, ip || null, direction || null, i.model || null, i.firmware || null, i.userCount ?? null, i.logCount ?? null]);
    },
    async setDevice(sn, { direction, name } = {}) {
      await q(`INSERT INTO attendance.devices (serial_number, direction, name) VALUES ($1, COALESCE($2,'UNKNOWN'), $3)
               ON CONFLICT (serial_number) DO UPDATE SET direction = COALESCE($2, attendance.devices.direction),
                 name = COALESCE($3, attendance.devices.name), updated_at = now()`, [sn, direction || null, name || null]);
    },
    async listDevices() {
      const { rows } = await q('SELECT serial_number, name, host(ip_address) AS ip, last_seen_at, direction, model, firmware, user_count FROM attendance.devices');
      return Object.fromEntries(rows.map(r => [r.serial_number, { ip: r.ip, name: r.name, lastSeen: r.last_seen_at?.toISOString(), direction: r.direction === 'UNKNOWN' ? null : r.direction, model: r.model, firmware: r.firmware, userCount: r.user_count }]));
    },

    async addPunch(p) {
      await ensureDevice(p.sn);
      const { rowCount } = await q(
        `INSERT INTO attendance.punches (serial_number, user_pin, punched_at, direction, state_code, state, verify_method, verify_code, device_status, workcode)
         VALUES ($1,$2,$3::timestamptz,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT ON CONSTRAINT punches_unique DO NOTHING`,
        [p.sn, p.pin, deviceIso(p.time), p.direction || 'UNKNOWN', p.stateCode ?? null, p.state ?? null,
         p.verify ?? null, VERIFY_CODE[p.verify] ?? null, Number.isFinite(Number(p.status)) ? Number(p.status) : null, p.workcode ?? null]);
      return rowCount === 1;
    },
    async punchTimesNear(sn, pin, fromMs, toMs) {
      const { rows } = await q(
        `SELECT (extract(epoch FROM punched_at) * 1000)::bigint AS ms FROM attendance.punches
         WHERE serial_number = $1 AND user_pin = $2 AND punched_at BETWEEN to_timestamp($3 / 1000.0) AND to_timestamp($4 / 1000.0)`,
        [sn, pin, fromMs, toMs]);
      return rows.map(r => Number(r.ms));
    },
    // Audit only: goes to the application log (CloudWatch), not to a table.
    async addDuplicate(p, reason) { console.log('DUPLICATE', JSON.stringify({ ...p, reason })); },

    async saveUpload(sn, { users = [], templates = [] }) {
      if (!users.length && !templates.length) return;
      await ensureDevice(sn);
      for (const u of users) {
        await q(`INSERT INTO attendance.device_users (serial_number, user_pin, name, privilege, card_number, group_no, raw_line, updated_at)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
                 ON CONFLICT (serial_number, user_pin) DO UPDATE SET name=EXCLUDED.name, privilege=EXCLUDED.privilege,
                   card_number=EXCLUDED.card_number, group_no=EXCLUDED.group_no, raw_line=EXCLUDED.raw_line, updated_at=EXCLUDED.updated_at`,
          [sn, u.pin, u.name || null, Number(u.pri) || 0, u.card || null, Number(u.grp) || 1, u.raw, new Date()]);
      }
      for (const t of templates) {
        const f = parseTemplateLine(t.line);
        await q(`INSERT INTO biometric.face_templates (serial_number, user_pin, bio_type, bio_no, bio_index, valid, major_version, minor_version, template, template_hash, raw_line, updated_at)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
                 ON CONFLICT (serial_number, user_pin, bio_type, bio_no, bio_index) DO UPDATE SET valid=EXCLUDED.valid,
                   major_version=EXCLUDED.major_version, minor_version=EXCLUDED.minor_version, template=EXCLUDED.template,
                   template_hash=EXCLUDED.template_hash, raw_line=EXCLUDED.raw_line, updated_at=EXCLUDED.updated_at`,
          [sn, t.pin, Number(t.type), Number(t.no), Number(t.index), f.valid, f.major, f.minor, f.data || '', t.hash, t.line, new Date()]);
      }
    },
    async getInventory() {
      const inv = {};
      const slot = sn => (inv[sn] ??= { users: {}, bio: {} });
      for (const r of (await q('SELECT serial_number, user_pin, name, privilege, card_number, group_no, raw_line, updated_at FROM attendance.device_users')).rows)
        slot(r.serial_number).users[r.user_pin] = { name: r.name || '', pri: String(r.privilege), card: r.card_number || '', grp: String(r.group_no), raw: r.raw_line, at: r.updated_at.toISOString() };
      for (const r of (await q('SELECT serial_number, user_pin, bio_type, bio_no, bio_index, template_hash, updated_at FROM biometric.face_templates')).rows)
        slot(r.serial_number).bio[`${r.user_pin}:${r.bio_type}:${r.bio_no}:${r.bio_index}`] = { pin: r.user_pin, type: String(r.bio_type), hash: r.template_hash, at: r.updated_at.toISOString() };
      return inv;
    },
    async getTemplateLine(sn, key) {
      const [pin, type, no, idx] = key.split(':');
      const { rows } = await q('SELECT raw_line FROM biometric.face_templates WHERE serial_number=$1 AND user_pin=$2 AND bio_type=$3 AND bio_no=$4 AND bio_index=$5', [sn, pin, type, no, idx]);
      return rows[0]?.raw_line ?? null;
    },

    async enqueue(sn, cmd, key, source = 'manual', reference = null) {
      await ensureDevice(sn);
      // the reference column comes from db/004_webhook.sql: only touch it when a reference is given
      const { rows } = await q(
        `INSERT INTO attendance.command_queue (serial_number, command, dedupe_key, source${reference ? ', reference' : ''}) VALUES ($1,$2,$3,$4${reference ? ',$5' : ''})
         ON CONFLICT (serial_number, dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('pending','sent') DO NOTHING
         RETURNING id`, reference ? [sn, cmd, key || null, source, reference] : [sn, cmd, key || null, source]);
      return rows[0] ? Number(rows[0].id) : null;
    },
    async claimPending(sn, limit = 1000000) {
      const { rows } = await q(
        `UPDATE attendance.command_queue SET status='sent', sent_at=now()
         WHERE id IN (SELECT id FROM attendance.command_queue WHERE serial_number=$1 AND status='pending' ORDER BY id LIMIT $2 FOR UPDATE SKIP LOCKED)
         RETURNING id, command`, [sn, limit]);
      return rows.sort((a, b) => a.id - b.id).map(r => ({ id: Number(r.id), cmd: r.command }));
    },
    // A command handed out more than timeoutSeconds ago with no answer (the device lost power or network, or the reply was lost) goes back to
    // pending and is handed out again; after maxAttempts unanswered deliveries it is marked failed with no return code. Either way its
    // "already in flight" lock is released when it fails, so the same action can be queued again. Every command this app sends is safe to run twice.
    // Needs the unanswered column (db/schema/postgres.sql, or db/005_command_unanswered.sql on an older install).
    // -> { requeued: [ids], failed: [ids] }
    async requeueStale(sn, { timeoutSeconds, maxAttempts }) {
      // every SET expression sees the row as it was, so "unanswered + 1" is the new count throughout
      const { rows } = await q(
        `UPDATE attendance.command_queue SET unanswered = unanswered + 1,
           status  = CASE WHEN unanswered + 1 >= $3 THEN 'failed' ELSE 'pending' END,
           sent_at = CASE WHEN unanswered + 1 >= $3 THEN sent_at ELSE NULL END,
           done_at = CASE WHEN unanswered + 1 >= $3 THEN now() ELSE NULL END
         WHERE serial_number = $1 AND status = 'sent' AND sent_at < now() - make_interval(secs => $2)
         RETURNING id, status`, [sn, timeoutSeconds, maxAttempts]);
      return { requeued: rows.filter(r => r.status === 'pending').map(r => Number(r.id)), failed: rows.filter(r => r.status === 'failed').map(r => Number(r.id)) };
    },
    async reportResult(sn, id, returnCode) {
      const code = Number(returnCode);
      const { rowCount } = await q(
        `UPDATE attendance.command_queue SET status = CASE WHEN $3 = 0 THEN 'done' ELSE 'failed' END, return_code=$3, done_at=now()
         WHERE serial_number=$1 AND id=$2`, [sn, Number(id), Number.isFinite(code) ? code : -1]);
      return rowCount === 1;
    },

    async getCommand(sn, id) {
      const { rows } = await q('SELECT * FROM attendance.command_queue WHERE serial_number=$1 AND id=$2', [sn, Number(id)]);
      const c = rows[0];
      return c && { id: Number(c.id), status: c.status, returnCode: c.return_code, queuedAt: c.queued_at?.toISOString(), doneAt: c.done_at?.toISOString() ?? null, type: c.command.split(' ').slice(0, 3).join(' '), source: c.source ?? null, reference: c.reference ?? null, unanswered: c.unanswered ?? 0 };
    },

    // Deleted-user markers (db/003_deleted_users.sql): stop the relay re-adding a user that was just removed (auto-expire).
    async markDeleted(pin, ttlSeconds = 86400) {
      await q(`INSERT INTO attendance.deleted_users (user_pin, expires_at) VALUES ($1, now() + make_interval(secs => $2))
               ON CONFLICT (user_pin) DO UPDATE SET expires_at = EXCLUDED.expires_at, deleted_at = now()`, [pin, ttlSeconds]);
    },
    async clearDeleted(pin) { await q('DELETE FROM attendance.deleted_users WHERE user_pin = $1', [pin]); },
    async deletedPins() { return new Set((await q('SELECT user_pin FROM attendance.deleted_users WHERE expires_at > now()')).rows.map(r => r.user_pin)); },
    // Forget a user (and their templates) in the saved inventory of one device.
    async deleteUser(sn, pin) {
      await q('DELETE FROM attendance.device_users WHERE serial_number=$1 AND user_pin=$2', [sn, pin]);
      await q('DELETE FROM biometric.face_templates WHERE serial_number=$1 AND user_pin=$2', [sn, pin]);
    },

    // --- webhook outbox (db/004_webhook.sql) ---
    async addEvent(e) { await q('INSERT INTO attendance.webhook_events (id, type, body, created_at) VALUES ($1,$2,$3,$4)', [e.id, e.type, e.body, e.createdAt]); },
    async claimEvents(limit, leaseSeconds) {
      const { rows } = await q(
        `UPDATE attendance.webhook_events SET next_attempt_at = now() + make_interval(secs => $2)
         WHERE id IN (SELECT id FROM attendance.webhook_events WHERE status = 'pending' AND next_attempt_at <= now() ORDER BY created_at LIMIT $1 FOR UPDATE SKIP LOCKED)
         RETURNING id, type, body, attempts, created_at`, [limit, leaseSeconds]);
      return rows.sort((a, b) => a.created_at - b.created_at).map(r => ({ id: r.id, type: r.type, body: r.body, attempts: r.attempts }));
    },
    async eventDone(id) { await q('DELETE FROM attendance.webhook_events WHERE id = $1', [id]); },
    async eventRetry(id, attempts, nextAtMs, error) { await q('UPDATE attendance.webhook_events SET attempts=$2, next_attempt_at=to_timestamp($3 / 1000.0), last_error=$4 WHERE id=$1', [id, attempts, nextAtMs, String(error).slice(0, 500)]); },
    async eventDead(id, attempts, error) { await q("UPDATE attendance.webhook_events SET status='dead', attempts=$2, last_error=$3 WHERE id=$1", [id, attempts, String(error).slice(0, 500)]); },
    async listEvents(status, limit = 50) {
      const { rows } = await q('SELECT id, type, status, attempts, next_attempt_at, last_error, created_at FROM attendance.webhook_events WHERE ($1::text IS NULL OR status = $1) ORDER BY created_at LIMIT $2', [status || null, limit]);
      return rows.map(r => ({ id: r.id, type: r.type, status: r.status, attempts: r.attempts, nextAttemptAt: r.next_attempt_at.toISOString(), lastError: r.last_error, createdAt: r.created_at.toISOString() }));
    },
  };
}

// DynamoDB backend. Tables and keys: infra/dynamodb.yaml, docs/dynamodb-design.md
// Env: DYNAMODB_TABLE_PREFIX (default "essl"), AWS_REGION, DYNAMODB_ENDPOINT (DynamoDB Local only).
// Credentials come from the normal AWS chain (task/Lambda role); never put keys in this app's config.
import { parseInfo, VERIFY_CODE, toUtcIso, redactTemplates } from './common.js';

const pad = n => String(n).padStart(12, '0');
const LOCK_SECONDS = 3600;     // a dedupe lock older than this is considered stale (crash safety)

export async function createDynamoStorage() {
  const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
  const { DynamoDBDocumentClient, PutCommand, GetCommand, UpdateCommand, DeleteCommand, QueryCommand, ScanCommand } = await import('@aws-sdk/lib-dynamodb');
  const base = new DynamoDBClient({ ...(process.env.DYNAMODB_ENDPOINT ? { endpoint: process.env.DYNAMODB_ENDPOINT } : {}) });
  const db = DynamoDBDocumentClient.from(base, { marshallOptions: { removeUndefinedValues: true } });
  const P = process.env.DYNAMODB_TABLE_PREFIX || 'essl';
  const T = { punches: `${P}-punches`, devices: `${P}-devices`, users: `${P}-device-users`, queue: `${P}-command-queue`, tpl: `${P}-face-templates` };
  const failedCond = e => e?.name === 'ConditionalCheckFailedException';
  const now = () => new Date().toISOString();
  const scanAll = async params => { const out = []; let k; do { const r = await db.send(new ScanCommand({ ...params, ExclusiveStartKey: k })); out.push(...(r.Items || [])); k = r.LastEvaluatedKey; } while (k); return out; };
  const tkeyOf = key => key.split(':').join('#');            // "5:9:0:0" <-> "5#9#0#0"
  const keyOf = tk => tk.split('#').join(':');

  return {
    name: 'dynamodb',
    async init() { await db.send(new GetCommand({ TableName: T.devices, Key: { serial_number: '__ping__' } })); },   // fails fast if tables/credentials are wrong
    async close() { base.destroy(); },
    async ping() { await db.send(new GetCommand({ TableName: T.devices, Key: { serial_number: '__ping__' } })); },

    // Raw bodies carry biometric templates: metadata only (RAW_LOG_BODY=1 adds the body, templates redacted).
    async logRaw(e) {
      const line = { t: e.t, ip: e.ip, method: e.method, url: e.url, bytes: e.body?.length ?? 0 };
      if (process.env.RAW_LOG_BODY === '1') line.body = redactTemplates(e.body);
      console.log('RAW', JSON.stringify(line));
    },

    async touchDevice(sn, { ip, info, direction } = {}) {
      const i = parseInfo(info);
      const sets = ['ip_address = :ip', 'last_seen_at = :now', 'updated_at = :now', 'created_at = if_not_exists(created_at, :now)'];
      const vals = { ':ip': ip || null, ':now': now() };
      for (const [attr, v] of [['direction', direction], ['model', i.model], ['firmware', i.firmware], ['user_count', i.userCount], ['log_count', i.logCount]])
        if (v != null) { sets.push(`${attr} = :${attr}`); vals[`:${attr}`] = v; }
      await db.send(new UpdateCommand({ TableName: T.devices, Key: { serial_number: sn }, UpdateExpression: 'SET ' + sets.join(', '), ExpressionAttributeValues: vals }));
    },
    async setDevice(sn, { direction, name } = {}) {
      const sets = ['updated_at = :now', 'created_at = if_not_exists(created_at, :now)'], vals = { ':now': now() };
      if (direction) { sets.push('direction = :d'); vals[':d'] = direction; }
      if (name) { sets.push('#n = :n'); vals[':n'] = name; }
      await db.send(new UpdateCommand({ TableName: T.devices, Key: { serial_number: sn }, UpdateExpression: 'SET ' + sets.join(', '),
        ...(name ? { ExpressionAttributeNames: { '#n': 'name' } } : {}), ExpressionAttributeValues: vals }));
    },
    async listDevices() {
      const items = await scanAll({ TableName: T.devices });
      return Object.fromEntries(items.map(d => [d.serial_number, { ip: d.ip_address, name: d.name, lastSeen: d.last_seen_at, direction: d.direction && d.direction !== 'UNKNOWN' ? d.direction : null, model: d.model, firmware: d.firmware, userCount: d.user_count }]));
    },

    async addPunch(p) {
      const utc = toUtcIso(p.time);
      try {
        await db.send(new PutCommand({
          TableName: T.punches,
          Item: {
            employee_pin: p.pin, punch_key: `${utc}#${p.sn}`, serial_number: p.sn, direction: p.direction || 'UNKNOWN',
            state: p.state, state_code: p.stateCode, verify_method: p.verify, verify_code: VERIFY_CODE[p.verify],
            device_status: Number.isFinite(Number(p.status)) ? Number(p.status) : undefined, workcode: p.workcode,
            work_date: p.time.slice(0, 10), date_key: `${utc}#${p.pin}#${p.sn}`, received_at: now(),
          },
          ConditionExpression: 'attribute_not_exists(employee_pin)',        // idempotent: a re-sent punch is a no-op
        }));
        return true;
      } catch (e) { if (failedCond(e)) return false; throw e; }
    },
    async punchTimesNear(sn, pin, fromMs, toMs) {
      const iso = ms => new Date(ms).toISOString().replace('.000Z', 'Z');
      const r = await db.send(new QueryCommand({
        TableName: T.punches,
        KeyConditionExpression: 'employee_pin = :p AND punch_key BETWEEN :a AND :b',
        FilterExpression: 'serial_number = :s',
        ExpressionAttributeValues: { ':p': pin, ':a': iso(fromMs), ':b': `${iso(toMs)}#~`, ':s': sn },
        ProjectionExpression: 'punch_key',
      }));
      return (r.Items || []).map(i => new Date(i.punch_key.split('#')[0]).getTime());
    },
    // Audit only: goes to the application log (CloudWatch), not to a table.
    async addDuplicate(p, reason) { console.log('DUPLICATE', JSON.stringify({ ...p, reason })); },

    async saveUpload(sn, { users = [], templates = [] }) {
      for (const u of users) {
        await db.send(new PutCommand({ TableName: T.users, Item: {
          serial_number: sn, user_pin: u.pin, name: u.name || '', privilege: Number(u.pri) || 0, card_number: u.card || '',
          group_no: Number(u.grp) || 1, raw_line: u.raw, updated_at: now() } }));
      }
      for (const t of templates) {
        await db.send(new PutCommand({ TableName: T.tpl, Item: {
          serial_number: sn, template_key: tkeyOf(t.key), user_pin: t.pin, bio_type: Number(t.type),
          template_hash: t.hash, raw_line: t.line, updated_at: now() } }));
      }
    },
    async getInventory() {
      const inv = {};
      const slot = sn => (inv[sn] ??= { users: {}, bio: {} });
      for (const r of await scanAll({ TableName: T.users }))
        slot(r.serial_number).users[r.user_pin] = { name: r.name || '', pri: String(r.privilege), card: r.card_number || '', grp: String(r.group_no), raw: r.raw_line, at: r.updated_at };
      for (const r of await scanAll({ TableName: T.tpl, ProjectionExpression: 'serial_number, template_key, user_pin, bio_type, template_hash, updated_at' }))
        slot(r.serial_number).bio[keyOf(r.template_key)] = { pin: r.user_pin, type: String(r.bio_type), hash: r.template_hash, at: r.updated_at };
      return inv;
    },
    async getTemplateLine(sn, key) {
      const r = await db.send(new GetCommand({ TableName: T.tpl, Key: { serial_number: sn, template_key: tkeyOf(key) } }));
      return r.Item?.raw_line ?? null;
    },

    // Command ids come from a per-device atomic counter on the device item; a lock item stops the same thing being queued twice.
    async enqueue(sn, cmd, key, source = 'manual', reference = null) {
      const t = Math.floor(Date.now() / 1000);
      if (key) {
        try {
          await db.send(new PutCommand({ TableName: T.queue, Item: { serial_number: sn, cmd_id: `KEY#${key}`, expires_at: t + LOCK_SECONDS },
            ConditionExpression: 'attribute_not_exists(cmd_id) OR expires_at < :t', ExpressionAttributeValues: { ':t': t } }));
        } catch (e) { if (failedCond(e)) return null; throw e; }
      }
      const r = await db.send(new UpdateCommand({ TableName: T.devices, Key: { serial_number: sn },
        UpdateExpression: 'ADD cmd_seq :one', ExpressionAttributeValues: { ':one': 1 }, ReturnValues: 'UPDATED_NEW' }));
      const id = Number(r.Attributes.cmd_seq);
      await db.send(new PutCommand({ TableName: T.queue, Item: {
        serial_number: sn, cmd_id: pad(id), command: cmd, dedupe_key: key, source, reference: reference || undefined, status: 'pending', open_serial: sn, queued_at: now() } }));
      return id;
    },
    async claimPending(sn, limit = Infinity) {
      const r = await db.send(new QueryCommand({ TableName: T.queue, IndexName: 'open_commands',
        KeyConditionExpression: 'open_serial = :s', FilterExpression: '#st = :p',
        ExpressionAttributeNames: { '#st': 'status' }, ExpressionAttributeValues: { ':s': sn, ':p': 'pending' } }));
      const claimed = [];
      for (const c of (r.Items || []).sort((a, b) => a.cmd_id.localeCompare(b.cmd_id)).slice(0, limit)) {
        try {
          await db.send(new UpdateCommand({ TableName: T.queue, Key: { serial_number: sn, cmd_id: c.cmd_id },
            UpdateExpression: 'SET #st = :sent, sent_at = :n', ConditionExpression: '#st = :p',
            ExpressionAttributeNames: { '#st': 'status' }, ExpressionAttributeValues: { ':sent': 'sent', ':p': 'pending', ':n': now() } }));
          claimed.push({ id: Number(c.cmd_id), cmd: c.command });
        } catch (e) { if (!failedCond(e)) throw e; }        // another poll claimed it first
      }
      return claimed;
    },
    // A command handed out more than timeoutSeconds ago with no answer (the device lost power or network, or the reply was lost) goes back to
    // pending and is handed out again; after maxAttempts unanswered deliveries it is marked failed with no return code. Either way its
    // "already in flight" lock is released when it fails, so the same action can be queued again. Every command this app sends is safe to run twice.
    // -> { requeued: [ids], failed: [ids] }
    async requeueStale(sn, { timeoutSeconds, maxAttempts }) {
      const out = { requeued: [], failed: [] }, t = Math.floor(Date.now() / 1000), retention = Number(process.env.QUEUE_RETENTION_DAYS || 30) * 86400;
      const r = await db.send(new QueryCommand({ TableName: T.queue, IndexName: 'open_commands',
        KeyConditionExpression: 'open_serial = :s', FilterExpression: '#st = :sent AND sent_at < :cut',
        ExpressionAttributeNames: { '#st': 'status' }, ExpressionAttributeValues: { ':s': sn, ':sent': 'sent', ':cut': new Date(Date.now() - timeoutSeconds * 1000).toISOString() } }));
      for (const c of r.Items || []) {
        const fail = (c.unanswered || 0) + 1 >= maxAttempts;
        try {
          // only if nobody (another instance, or the device's late answer) changed it since it was read
          await db.send(new UpdateCommand({ TableName: T.queue, Key: { serial_number: sn, cmd_id: c.cmd_id },
            UpdateExpression: fail ? 'SET #st = :f, done_at = :n, expires_at = :x, unanswered = if_not_exists(unanswered, :zero) + :one REMOVE open_serial'
                                   : 'SET #st = :p, unanswered = if_not_exists(unanswered, :zero) + :one REMOVE sent_at',
            ConditionExpression: '#st = :sent AND sent_at = :at', ExpressionAttributeNames: { '#st': 'status' },
            ExpressionAttributeValues: { ':sent': 'sent', ':at': c.sent_at, ':zero': 0, ':one': 1, ...(fail ? { ':f': 'failed', ':n': now(), ':x': t + retention } : { ':p': 'pending' }) } }));
        } catch (e) { if (failedCond(e)) continue; throw e; }
        if (fail && c.dedupe_key) await db.send(new DeleteCommand({ TableName: T.queue, Key: { serial_number: sn, cmd_id: `KEY#${c.dedupe_key}` } }));
        (fail ? out.failed : out.requeued).push(Number(c.cmd_id));
      }
      return out;
    },
    async reportResult(sn, id, returnCode) {
      const cmdId = pad(id), code = Number(returnCode);
      const t = Math.floor(Date.now() / 1000), retention = Number(process.env.QUEUE_RETENTION_DAYS || 30) * 86400;
      try {
        const r = await db.send(new UpdateCommand({ TableName: T.queue, Key: { serial_number: sn, cmd_id: cmdId },
          UpdateExpression: 'SET #st = :s, return_code = :c, done_at = :n, expires_at = :x REMOVE open_serial',
          ConditionExpression: 'attribute_exists(cmd_id)', ExpressionAttributeNames: { '#st': 'status' },
          ExpressionAttributeValues: { ':s': code === 0 ? 'done' : 'failed', ':c': Number.isFinite(code) ? code : -1, ':n': now(), ':x': t + retention }, ReturnValues: 'ALL_OLD' }));
        const key = r.Attributes?.open_serial ? r.Attributes.dedupe_key : null;      // still open: its lock is ours to release (a late answer to a
        if (key) await db.send(new DeleteCommand({ TableName: T.queue, Key: { serial_number: sn, cmd_id: `KEY#${key}` } }));   // command given up on may not free a newer one's)
        return true;
      } catch (e) { if (failedCond(e)) return false; throw e; }
    },

    async getCommand(sn, id) {
      const c = (await db.send(new GetCommand({ TableName: T.queue, Key: { serial_number: sn, cmd_id: pad(id) } }))).Item;
      return c && { id: Number(id), status: c.status, returnCode: c.return_code ?? null, queuedAt: c.queued_at, doneAt: c.done_at ?? null, type: String(c.command).split(' ').slice(0, 3).join(' '), source: c.source ?? null, reference: c.reference ?? null, unanswered: c.unanswered ?? 0 };
    },

    // Deleted-user markers, kept in the command-queue table under a reserved key (its TTL attribute expires them): stop the
    // relay re-adding a user that was just removed.
    async markDeleted(pin, ttlSeconds = 86400) {
      await db.send(new PutCommand({ TableName: T.queue, Item: { serial_number: '__tombstones__', cmd_id: `DEL#${pin}`, expires_at: Math.floor(Date.now() / 1000) + ttlSeconds } }));
    },
    async clearDeleted(pin) { await db.send(new DeleteCommand({ TableName: T.queue, Key: { serial_number: '__tombstones__', cmd_id: `DEL#${pin}` } })); },
    async deletedPins() {
      const r = await db.send(new QueryCommand({ TableName: T.queue, KeyConditionExpression: 'serial_number = :s', FilterExpression: 'expires_at > :t',
        ExpressionAttributeValues: { ':s': '__tombstones__', ':t': Math.floor(Date.now() / 1000) } }));    // DynamoDB TTL deletes lazily, so check the time too
      return new Set((r.Items || []).map(i => i.cmd_id.slice(4)));
    },
    // Forget a user (and their templates) in the saved inventory of one device.
    async deleteUser(sn, pin) {
      await db.send(new DeleteCommand({ TableName: T.users, Key: { serial_number: sn, user_pin: pin } }));
      const r = await db.send(new QueryCommand({ TableName: T.tpl, KeyConditionExpression: 'serial_number = :s AND begins_with(template_key, :p)',
        ExpressionAttributeValues: { ':s': sn, ':p': `${pin}#` }, ProjectionExpression: 'template_key' }));
      for (const i of r.Items || []) await db.send(new DeleteCommand({ TableName: T.tpl, Key: { serial_number: sn, template_key: i.template_key } }));
    },

    // --- webhook outbox: items in the command-queue table under the reserved partition "__events__" (docs/dynamodb-design.md) ---
    async addEvent(e) {
      await db.send(new PutCommand({ TableName: T.queue, Item: { serial_number: '__events__', cmd_id: `EV#${e.id}`, id: e.id, type: e.type, body: e.body,
        created_at: e.createdAt, status: 'pending', attempts: 0, next_attempt: Date.now() } }));
    },
    async claimEvents(limit, leaseSeconds) {
      const r = await db.send(new QueryCommand({ TableName: T.queue, KeyConditionExpression: 'serial_number = :s', FilterExpression: '#st = :p AND next_attempt <= :n',
        ExpressionAttributeNames: { '#st': 'status' }, ExpressionAttributeValues: { ':s': '__events__', ':p': 'pending', ':n': Date.now() } }));
      const out = [];
      for (const e of (r.Items || []).sort((a, b) => a.created_at.localeCompare(b.created_at)).slice(0, limit)) {
        try {
          await db.send(new UpdateCommand({ TableName: T.queue, Key: { serial_number: '__events__', cmd_id: e.cmd_id }, UpdateExpression: 'SET next_attempt = :new',
            ConditionExpression: 'next_attempt = :old', ExpressionAttributeValues: { ':new': Date.now() + leaseSeconds * 1000, ':old': e.next_attempt } }));
          out.push({ id: e.id, type: e.type, body: e.body, attempts: e.attempts });
        } catch (err) { if (!failedCond(err)) throw err; }          // another instance took it
      }
      return out;
    },
    async eventDone(id) { await db.send(new DeleteCommand({ TableName: T.queue, Key: { serial_number: '__events__', cmd_id: `EV#${id}` } })); },
    async eventRetry(id, attempts, nextAtMs, error) {
      await db.send(new UpdateCommand({ TableName: T.queue, Key: { serial_number: '__events__', cmd_id: `EV#${id}` }, UpdateExpression: 'SET attempts = :a, next_attempt = :n, last_error = :e',
        ExpressionAttributeValues: { ':a': attempts, ':n': nextAtMs, ':e': String(error).slice(0, 500) } }));
    },
    async eventDead(id, attempts, error) {
      await db.send(new UpdateCommand({ TableName: T.queue, Key: { serial_number: '__events__', cmd_id: `EV#${id}` }, UpdateExpression: 'SET #st = :d, attempts = :a, last_error = :e, expires_at = :x',
        ExpressionAttributeNames: { '#st': 'status' }, ExpressionAttributeValues: { ':d': 'dead', ':a': attempts, ':e': String(error).slice(0, 500), ':x': Math.floor(Date.now() / 1000) + 30 * 86400 } }));   // TTL removes it after 30 days
    },
    async listEvents(status, limit = 50) {
      const r = await db.send(new QueryCommand({ TableName: T.queue, KeyConditionExpression: 'serial_number = :s', ExpressionAttributeValues: { ':s': '__events__' } }));
      return (r.Items || []).filter(e => !status || e.status === status).sort((a, b) => a.created_at.localeCompare(b.created_at)).slice(0, limit)
        .map(e => ({ id: e.id, type: e.type, status: e.status, attempts: e.attempts, nextAttemptAt: new Date(e.next_attempt).toISOString(), lastError: e.last_error ?? null, createdAt: e.created_at }));
    },
  };
}

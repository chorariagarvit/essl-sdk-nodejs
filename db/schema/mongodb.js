// essl_attendance for MongoDB 6+ (STORAGE=mongodb). Run with mongosh; safe to run more than once.
//   mongosh "mongodb://user:pass@host:27017/?replicaSet=rs0" db/schema/mongodb.js
//   MONGODB_DB=other_name mongosh "..." db/schema/mongodb.js        (default database: essl_attendance)
// The receiver creates the same indexes itself when it starts, so this file is for setting things up (and for people) before the first run.
// Validators are in "warn" mode: they document the shape and log a mismatch, they never reject a write.
// Index names and options are exactly the ones the code uses: do not rename them, MongoDB refuses a second index with different options on the same keys.
const NAME = (typeof process !== 'undefined' && process.env.MONGODB_DB) || 'essl_attendance';
const d = db.getSiblingDB(NAME);
const str = { bsonType: 'string' }, num = { bsonType: ['int', 'long', 'double'] }, date = { bsonType: 'date' };
const dirEnum = { enum: ['IN', 'OUT', 'UNKNOWN', null] };

function ensure(name, properties, required = []) {
  const validator = { $jsonSchema: { bsonType: 'object', ...(required.length ? { required } : {}), properties } };
  if (!d.getCollectionNames().includes(name)) d.createCollection(name, { validator, validationLevel: 'moderate', validationAction: 'warn' });
  else d.runCommand({ collMod: name, validator, validationLevel: 'moderate', validationAction: 'warn' });
}

// devices: _id is the device serial number
ensure('devices', { _id: str, name: str, direction: dirEnum, ip: str, model: str, firmware: str, user_count: num, log_count: num, last_seen_at: date, created_at: date, updated_at: date });

// punches: one document per counted verification. punched_at is UTC; time_ist and work_date are the device's local time and date (DEVICE_UTC_OFFSET, default IST; the name stays time_ist).
ensure('punches', { sn: str, pin: str, punched_at: date, time_ist: str, work_date: str, direction: dirEnum, state: str, state_code: num, verify_method: str, verify_code: num, device_status: num, workcode: str, received_at: date }, ['sn', 'pin', 'punched_at']);
d.punches.createIndex({ sn: 1, pin: 1, punched_at: 1 }, { unique: true, name: 'punches_unique' });      // makes re-sends harmless
d.punches.createIndex({ work_date: 1 }, { name: 'by_work_date' });

// device_users: _id is "<serial>|<pin>". `raw` is what the device reported and can hold a device password: keep it away from the HRMS (see the view below).
ensure('device_users', { sn: str, pin: str, name: str, pri: str, card: str, grp: str, raw: str, updated_at: date }, ['sn', 'pin']);
d.device_users.createIndex({ sn: 1, pin: 1 }, { name: 'user_by_device' });

// face_templates: biometric personal data. _id is "<serial>|<pin>:<type>:<no>:<index>". Do not give the HRMS access to this collection.
ensure('face_templates', { sn: str, key: str, pin: str, type: str, hash: str, line: str, updated_at: date }, ['sn', 'key', 'pin']);
d.face_templates.createIndex({ sn: 1, pin: 1 }, { name: 'tpl_by_device' });

// command_queue: commands waiting for a device to collect them. `id` is the device-side command id (C:<id>).
// open_key exists only while a keyed command is pending/sent: the unique sparse index is the "same command already in flight" lock.
ensure('command_queue', { sn: str, id: num, cmd: str, key: str, open_key: str, source: str, reference: str, status: { enum: ['pending', 'sent', 'done', 'failed'] },
  return_code: num, unanswered: num, queued_at: date, sent_at: date, done_at: date, expires_at: date }, ['sn', 'id', 'cmd', 'status']);
d.command_queue.createIndex({ sn: 1, id: 1 }, { unique: true, name: 'cmd_id' });
d.command_queue.createIndex({ sn: 1, status: 1, id: 1 }, { name: 'poll' });
d.command_queue.createIndex({ open_key: 1 }, { unique: true, sparse: true, name: 'in_flight' });
d.command_queue.createIndex({ expires_at: 1 }, { expireAfterSeconds: 0, name: 'ttl_finished' });          // finished commands are removed after 30 days

ensure('counters', { _id: str, seq: num });                                                                  // { _id: 'cmd', seq } hands out command ids

// deleted_users: users removed through the API; the marker expires by itself (TTL)
ensure('deleted_users', { _id: str, deleted_at: date, expires_at: date }, ['expires_at']);
d.deleted_users.createIndex({ expires_at: 1 }, { expireAfterSeconds: 0, name: 'ttl_markers' });

// webhook_events: the outbox of events waiting for the HRMS. Delivered events are deleted; dead ones expire after 30 days.
ensure('webhook_events', { _id: str, type: str, body: str, status: { enum: ['pending', 'dead'] }, attempts: num, next_attempt_at: date, last_error: str, created_at: date, expires_at: date }, ['type', 'body', 'status']);
d.webhook_events.createIndex({ status: 1, next_attempt_at: 1 }, { name: 'events_due' });
d.webhook_events.createIndex({ expires_at: 1 }, { expireAfterSeconds: 0, name: 'ttl_dead_events' });

// ---- for the HRMS: a read-only role that sees punches, devices and users WITHOUT the raw line (MongoDB cannot hide one field of a collection, a view can) ----
if (!d.getCollectionNames().includes('hrms_users')) d.createView('hrms_users', 'device_users', [{ $project: { raw: 0 } }]);
try {
  const role = { role: 'essl_hrms_reader', privileges: ['punches', 'devices', 'hrms_users'].map(c => ({ resource: { db: NAME, collection: c }, actions: ['find'] })), roles: [] };
  if (d.getRole('essl_hrms_reader')) d.updateRole('essl_hrms_reader', { privileges: role.privileges, roles: [] }); else d.createRole(role);
  print(`role essl_hrms_reader: find on punches, devices, hrms_users only (grant it to the HRMS user: db.grantRolesToUser(...))`);
} catch (e) { print(`role essl_hrms_reader not created (${e.codeName || e.message}): needs a user with the userAdmin role. Create it yourself or skip it.`); }

print(`essl_attendance schema ready in database "${NAME}": ${d.getCollectionNames().filter(n => !n.startsWith('system.')).sort().join(', ')}`);

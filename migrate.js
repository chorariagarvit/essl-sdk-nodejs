// Copy what is in ./data (files backend) into the database selected by STORAGE. Safe to re-run: every write is idempotent.
//   STORAGE=postgres DATABASE_URL=postgres://... node migrate.js [--dry]
//   STORAGE=dynamodb AWS_REGION=... node migrate.js [--dry]
// Copied: devices, users, face templates, counted punches. Not copied: the command queue (history) and the raw log.
import { createFilesStorage } from './storage/files.js';
import { createStorage } from './storage/index.js';
import { readFileSync } from 'node:fs';

const dry = process.argv.includes('--dry');
if (process.env.WEBHOOK && ['yes', 'true', '1', 'on'].includes(process.env.WEBHOOK.toLowerCase())) { console.error('WEBHOOK=yes keeps no database: there is nothing to migrate into.'); process.exit(1); }
if ((process.env.STORAGE || 'files') === 'files') { console.error('Set STORAGE to the TARGET (dynamodb or postgres).'); process.exit(1); }
const src = createFilesStorage(); await src.init();
const dst = dry ? null : await createStorage();

const devices = await src.listDevices(), inv = await src.getInventory();
const punches = readFileSync('data/punches.jsonl', 'utf8').split('\n').filter(Boolean).map(JSON.parse);
let nUsers = 0, nTpl = 0, nPunch = 0, nNew = 0;

for (const [sn, d] of Object.entries(devices)) {
  if (!dry) { await dst.setDevice(sn, { direction: d.direction, name: d.name }); await dst.touchDevice(sn, { ip: d.ip, info: d.info }); }
}
for (const [sn, i] of Object.entries(inv)) {
  const users = Object.entries(i.users).map(([pin, u]) => ({ pin, ...u }));
  const templates = [];
  for (const [key, b] of Object.entries(i.bio)) {
    const line = await src.getTemplateLine(sn, key);
    if (!line) continue;
    const [pin, type, no, index] = key.split(':');
    templates.push({ key, pin, type, no, index, hash: b.hash, line });
  }
  nUsers += users.length; nTpl += templates.length;
  if (!dry) await dst.saveUpload(sn, { users, templates });
}
for (const p of punches) { nPunch++; if (!dry && await dst.addPunch(p)) nNew++; }
console.log(`${dry ? 'DRY RUN - would copy' : 'copied'}: ${Object.keys(devices).length} devices, ${nUsers} users, ${nTpl} templates, ${nPunch} punches${dry ? '' : ` (${nNew} new in target)`}`);
if (dst) await dst.close();

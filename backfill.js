// Rebuild data/punches.jsonl from data/raw.jsonl (the untouched record of everything devices sent).
//   node backfill.js           -> rebuild, applying direction, state, verify names and the duplicate window
//   node backfill.js --dry     -> only report what would change
// Punches dropped by the duplicate window are written to data/punches-duplicates.jsonl, never deleted.
import { readFileSync, writeFileSync, copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { createDeduper } from './dedupe.js';
import { splitAttlogLine } from './storage/common.js';

const CFG = JSON.parse(readFileSync('config.json', 'utf8'));
const DIR = CFG.directions || {};
const WINDOW = Number(process.env.DUPLICATE_PUNCH_SECONDS ?? CFG.duplicatePunchSeconds ?? 60);
const dry = process.argv.includes('--dry');
const VERIFY = { 0: 'password', 1: 'fingerprint', 2: 'card', 4: 'card', 15: 'face' };   // 4 = RF card (SDK manual)
const STATE = { IN: { stateCode: 0, state: 'Check-In' }, OUT: { stateCode: 1, state: 'Check-Out' } };

const rows = readFileSync('data/raw.jsonl', 'utf8').split('\n').filter(Boolean).map(JSON.parse);
const all = []; let unreadable = 0;
for (const r of rows) {
  const u = new URL(r.url, 'http://x');
  if (r.method !== 'POST' || (u.searchParams.get('table') || '').toUpperCase() !== 'ATTLOG') continue;
  const sn = u.searchParams.get('SN');
  for (const l of r.body.split('\n').map(s => s.trim()).filter(Boolean)) {
    const f = splitAttlogLine(l);
    if (!f) { unreadable++; continue; }                         // the receiver skips these too
    const { pin, time, status, verify, workcode } = f;
    all.push({ sn, direction: DIR[sn] ?? 'UNKNOWN', ...(STATE[DIR[sn]] ?? {}), pin, time, status, verify: VERIFY[verify] ?? verify, workcode });
  }
}
all.sort((a, b) => a.time.localeCompare(b.time));            // judge in time order

const deduper = createDeduper(WINDOW);
const kept = [], dupes = [];
for (const p of all) {
  const r = deduper.check(p);
  if (r.ok) kept.push(p);
  else if (r.reason === 'within-window') dupes.push({ ...p, reason: `within ${WINDOW}s` });
}

const before = existsSync('data/punches.jsonl') ? readFileSync('data/punches.jsonl', 'utf8').split('\n').filter(Boolean).length : 0;
const key = p => `${p.sn}|${p.pin}|${p.time}`;
const stored = new Set(existsSync('data/punches.jsonl') ? readFileSync('data/punches.jsonl', 'utf8').split('\n').filter(Boolean).map(l => key(JSON.parse(l))) : []);
const missing = [...stored].filter(k => !new Set(all.map(key)).has(k));   // stored punches that raw cannot reproduce
console.log(`window ${WINDOW}s | raw punch rows ${all.length} | kept ${kept.length} | duplicates ${dupes.length} | currently stored ${before}${unreadable ? ` | unreadable lines skipped ${unreadable}` : ''}`);
if (missing.length) { console.error(`ABORT: ${missing.length} stored punches are not in the raw log; refusing to overwrite`); process.exit(1); }
if (dry) process.exit(0);

mkdirSync('data/backups', { recursive: true, mode: 0o700 });
if (existsSync('data/punches.jsonl')) copyFileSync('data/punches.jsonl', `data/backups/punches-${Date.now()}.jsonl`);
const out = (f, a) => writeFileSync(f, a.map(p => JSON.stringify(p)).join('\n') + (a.length ? '\n' : ''), { mode: 0o600 });
out('data/punches.jsonl', kept);
out('data/punches-duplicates.jsonl', dupes);
console.log(`written: ${kept.length} punches, ${dupes.length} duplicates set aside`);

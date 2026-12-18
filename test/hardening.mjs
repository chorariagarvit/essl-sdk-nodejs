// Timezone setting, files-backend queue (ids, archive, atomic writes), and the batched duplicate rule.
import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
let failed = 0;
const ok = (c, m) => { console.log(`  ${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) failed++; };
const run = (code, env = {}) => spawnSync('node', ['--input-type=module', '-e', code], { env: { ...process.env, ...env }, encoding: 'utf8', cwd: new URL('..', import.meta.url).pathname });

// --- timezone ---
const t = (env) => run(`import {toMs} from './dedupe.js'; import {toUtcIso} from './storage/common.js'; console.log(toMs({time:'2026-01-01 12:00:00'}), toUtcIso('2026-01-01 12:00:00'))`, env);
ok(t({}).stdout.trim() === '1767249000000 2026-01-01T06:30:00Z', 'default offset is +05:30');
ok(t({ DEVICE_UTC_OFFSET: '+00:00' }).stdout.trim() === '1767268800000 2026-01-01T12:00:00Z', 'DEVICE_UTC_OFFSET=+00:00 changes how punch times are read');
ok(t({ DEVICE_UTC_OFFSET: '-03:00' }).stdout.includes('2026-01-01T15:00:00Z'), 'a negative offset works');
const bad = t({ DEVICE_UTC_OFFSET: 'IST' });
ok(bad.status !== 0 && /DEVICE_UTC_OFFSET must look like/.test(bad.stderr), 'an invalid offset stops the receiver instead of being guessed');

// --- files backend ---
const dir = mkdtempSync(join(tmpdir(), 'essl-hard-'));
const env = { DATA_DIR: dir, STORAGE: 'files', QUEUE_RETENTION_DAYS: '1' };
const old = new Date(Date.now() - 3 * 86400000).toISOString();
writeFileSync(join(dir, 'queue.json'), JSON.stringify({ SNA: [{ id: 41, cmd: 'DATA QUERY USERINFO', status: 'done', queuedAt: old, doneAt: old }, { id: 42, cmd: 'X', status: 'pending', queuedAt: old }] }));
const r = run(`import {createStorage} from './storage/index.js'; const s = await createStorage();
  const a = await s.enqueue('SNB','DATA QUERY USERINFO','k1','api'); const b = await s.enqueue('SNB','DATA QUERY USERINFO','k2','api');
  console.log(a, b, await s.enqueue('SNB','x','k1','api')); await s.close();`, env);
ok(r.stdout.trim() === '43 44 null', `ids continue after the highest one and never repeat (${r.stdout.trim()} ${r.stderr.slice(0, 200)})`);
const q = JSON.parse(readFileSync(join(dir, 'queue.json'), 'utf8'));
ok(!q.SNA.some(c => c.id === 41) && q.SNA.some(c => c.id === 42), 'a finished command older than QUEUE_RETENTION_DAYS is archived; a pending one stays');
ok(existsSync(join(dir, 'queue-archive.jsonl')) && readFileSync(join(dir, 'queue-archive.jsonl'), 'utf8').includes('"id":41'), 'the archived command is kept in queue-archive.jsonl');
ok(!readdirSync(dir).some(f => f.endsWith('.tmp')), 'no temporary files are left behind');
const r2 = run(`import {createStorage} from './storage/index.js'; const s = await createStorage(); console.log(await s.enqueue('SNC','x','k','api')); await s.close()`, env);
ok(r2.stdout.trim() === '45', 'a second process continues the id sequence');

// --- batched duplicate rule (one storage read per user) ---
const d = run(`import {createStorage} from './storage/index.js'; import {judge,toMs} from './dedupe.js'; const s = await createStorage(); await s.init?.();
  const mk = time => ({sn:'S1',pin:'7',time}); let reads = 0; const orig = s.punchTimesNear; s.punchTimesNear = (...a) => { reads++; return orig(...a); };
  const batch = ['2026-01-01 09:00:00','2026-01-01 09:00:20','2026-01-01 09:05:00'].map(mk); const near = []; let stored = 0;
  const lo = toMs(batch[0]) - 60000, hi = toMs(batch[2]) + 60000; near.push(...await s.punchTimesNear('S1','7',lo,hi));
  for (const p of batch) { if (judge(p, near, 60).ok && await s.addPunch(p)) { near.push(toMs(p)); stored++; } }
  console.log(reads, stored); await s.close()`, { ...env, DATA_DIR: mkdtempSync(join(tmpdir(), 'essl-hard2-')) });
ok(d.stdout.trim() === '1 2', `a batch is judged against one read and still drops the 20-second repeat (${d.stdout.trim()} ${d.stderr.slice(0, 150)})`);

rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED'); process.exit(failed ? 1 : 0);

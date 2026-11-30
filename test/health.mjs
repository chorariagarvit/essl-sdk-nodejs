// Health endpoints: public GET /health (load balancers) and authenticated GET /api/health (operators).
//   STORAGE=files|postgres|dynamodb|mongodb (+ that backend's env)  node test/health.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, cpSync, chmodSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const IN = 'TBS2262800817', OUT = 'TBS2262800809', PASS = 'test-password-0123456789-abcdef';
const kind = process.env.STORAGE || 'files';
const VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
let fails = 0, base = 23000 + Math.floor(Math.random() * 400);
const ok = (c, m) => { console.log(`  ${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) fails++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const DATA = process.env.DATA_DIR ??= join(tmpdir(), 'essl-health-data-' + process.pid);

async function boot(env = {}) {
  const work = mkdtempSync(join(tmpdir(), 'essl-health-')); cpSync(join(ROOT, 'config.json'), join(work, 'config.json'));
  const PORT = base++, API = base++ + 300;
  const child = spawn('node', [join(ROOT, 'server.js')], { cwd: work, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(PORT), API_PORT: String(API), API_PASSWORD: PASS, API_HOST: '127.0.0.1', DIRECTION_REFRESH_SECONDS: '1', ...env } });
  let out = ''; child.stdout.on('data', d => out += d); child.stderr.on('data', d => out += d);
  for (let i = 0; ; i++) { try { if ((await fetch(`http://127.0.0.1:${API}/api/devices`)).status === 401) break; } catch {} await sleep(250); if (i > 60) { console.log(out); process.exit(1); } }
  const get = (path, method = 'GET') => fetch(`http://127.0.0.1:${PORT}${path}`, { method });
  const api = async (path, method = 'GET', auth = true) => { const r = await fetch(`http://127.0.0.1:${API}${path}`, { method, headers: auth ? { Authorization: `Bearer ${PASS}` } : {} }); const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {} return { status: r.status, json, text }; };
  return { get, api, log: () => out, stop: async () => { child.kill('SIGTERM'); await sleep(500); rmSync(work, { recursive: true, force: true }); } };
}
const rawLines = () => (existsSync(join(DATA, 'raw.jsonl')) ? readFileSync(join(DATA, 'raw.jsonl'), 'utf8').split('\n').filter(Boolean).length : 0);

console.log(`\n=== health on backend: ${kind} ===\n\npublic /health`);
let r = await boot();
const h = await r.get('/health'), hb = await h.text();
ok(h.status === 200 && hb === '{"status":"ok"}', 'GET /health -> 200 {"status":"ok"} and nothing else (no backend name, version or uptime on the public port)');
ok(/application\/json/.test(h.headers.get('content-type')) && h.headers.get('cache-control') === 'no-store', 'JSON, never cached');
const hh = await r.get('/health', 'HEAD');
ok(hh.status === 200 && (await hh.text()) === '', 'HEAD /health -> 200 with no body');
ok((await (await r.get('/health/')).text()) === '{"status":"ok"}', 'a trailing slash works too');
ok((await (await r.get('/iclock/ping')).text()).trim() === 'OK', '/iclock/ping is unchanged (process liveness)');
const rawBefore = rawLines();
for (let i = 0; i < 5; i++) await r.get('/health');
ok(rawLines() === rawBefore && !/RAW .*\/health/.test(r.log()), 'health checks are not written to the device request log');

console.log('\n/api/health (needs the password)');
ok((await r.api('/api/health', 'GET', false)).status === 401, 'without the password -> 401');
let a = await r.api('/api/health');
ok(a.status === 200 && ['ok', 'degraded'].includes(a.json.status), 'with the password -> 200');
ok(a.json.version === VERSION && a.json.storage.backend === kind && a.json.storage.ok === true && typeof a.json.storage.latencyMs === 'number', 'reports version, storage backend, storage ok and its latency');
ok(a.json.relay === 'on' && a.json.duplicateWindowSeconds === 60 && typeof a.json.uptimeSeconds === 'number' && a.json.uptimeSeconds >= 0, 'reports relay, duplicate window and uptime');
ok(a.json.webhook.enabled === false, 'webhook: enabled false when it is not configured');
ok(a.json.status === 'degraded' && a.json.warnings.some(w => /not heard from/.test(w)) && a.json.devices.silentOver15Minutes.length === 2, 'registered devices that have never connected are flagged as a warning');
await fetch(`http://127.0.0.1:${r.log().match(/listening on :(\d+)/)[1]}/iclock/getrequest.aspx?SN=${IN}`);
await fetch(`http://127.0.0.1:${r.log().match(/listening on :(\d+)/)[1]}/iclock/getrequest.aspx?SN=${OUT}`);
await sleep(500);
a = await r.api('/api/health');
ok(a.json.status === 'ok' && a.json.warnings.length === 0 && a.json.devices.seenLast5Minutes >= 2 && a.json.devices.silentOver15Minutes.length === 0, 'once both devices have connected: status ok, no warnings, both seen in the last 5 minutes');

console.log('\nstorage failure');
if (kind === 'files' && process.getuid?.() !== 0) {
  chmodSync(DATA, 0o500);                                                    // read-only: the files backend can no longer store anything
  const bad = await r.get('/health'), bb = await bad.text();
  ok(bad.status === 503 && bb === '{"status":"unavailable"}', 'storage unwritable: /health -> 503 {"status":"unavailable"} with no error detail');
  const ba = await r.api('/api/health');
  ok(ba.status === 503 && ba.json.status === 'unavailable' && ba.json.storage.ok === false && ba.json.storage.error, '/api/health -> 503 with the reason for the operator');
  ok(/HEALTH: storage check failed/.test(r.log()), 'the failure is logged');
  chmodSync(DATA, 0o700);
  await sleep(300);
  ok((await r.get('/health')).status === 200, 'storage back: /health -> 200 again with no restart');
} else console.log('  (skipped: the failure case needs the files backend and a non-root user)');
await r.stop();

console.log('\nwebhook trouble shows up as a warning');
r = await boot({ WEBHOOK_URL: 'http://127.0.0.1:1/hook', WEBHOOK_SECRET: 'webhook-secret-0123456789abcdef', WEBHOOK_MAX_ATTEMPTS: '1', WEBHOOK_POLL_SECONDS: '0.3' });
await r.api('/api/webhook/test', 'POST');
let w = null; for (let i = 0; i < 40 && !w; i++) { await sleep(300); const x = (await r.api('/api/health')).json; if (x.webhook?.dead >= 1) w = x; }
ok(w && w.webhook.enabled === true && w.status === 'degraded' && w.warnings.some(x => /given up/.test(x)), 'an undeliverable event is counted as dead and flagged');
await r.stop();

if (kind === 'files') rmSync(DATA, { recursive: true, force: true });
console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);

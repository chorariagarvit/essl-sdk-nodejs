// Webhooks: tell another system (the HRMS) what happens here.
//
//   WEBHOOK_URL     where to POST events (https recommended). Webhooks are OFF unless this is set.
//   WEBHOOK_SECRET  at least 16 characters; every call is signed with it (HMAC-SHA256). The receiver of the webhook verifies it.
//   WEBHOOK_EVENTS  comma list, default: command.completed, punch.created, user.created, user.updated, user.deleted, user.id_changed, biometric.enrolled
//
// Events are written to storage first (an "outbox"), then delivered by a background loop, so a restart or an outage at the
// HRMS does not lose them. Delivery is AT LEAST ONCE: the same event can arrive twice, so the receiver should ignore an id it has seen.
// Order is not guaranteed across retries. A failed delivery is retried with growing delays; after WEBHOOK_MAX_ATTEMPTS it is moved
// to a "dead" list (GET /api/webhook/events?status=dead) and no longer retried.
//
// Each request:   POST <WEBHOOK_URL>   Content-Type: application/json
//   X-Essl-Event: punch.created            X-Essl-Event-Id: <uuid>             X-Essl-Delivery-Attempt: 1
//   X-Essl-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of  "<t>.<raw body>"  with WEBHOOK_SECRET>
//   Body: { "id": "<uuid>", "type": "...", "createdAt": "<ISO time>", "data": { ... } }
// Any 2xx answer means "received". Anything else, or no answer within WEBHOOK_TIMEOUT_MS, is a failure.
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

export const sign = (secret, t, body) => createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');

// For the receiving side (and our tests): true only if the signature matches and the timestamp is recent.
export function verify(secret, header, body, toleranceSeconds = 300, nowSeconds = Math.floor(Date.now() / 1000)) {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header || '');
  if (!m || Math.abs(nowSeconds - Number(m[1])) > toleranceSeconds) return false;
  const want = Buffer.from(sign(secret, m[1], body), 'hex'), got = Buffer.from(m[2], 'hex');
  return want.length === got.length && timingSafeEqual(want, got);
}

const OFF = { enabled: false, emit: async () => null, start() {}, stop() {}, list: async () => [] };

export function createWebhook({ storage }) {
  const url = (process.env.WEBHOOK_URL || '').trim();
  if (!url) return OFF;
  let parsed; try { parsed = new URL(url); } catch { console.error(`WEBHOOK NOT ENABLED: WEBHOOK_URL is not a valid URL`); return OFF; }
  if (!['http:', 'https:'].includes(parsed.protocol)) { console.error('WEBHOOK NOT ENABLED: WEBHOOK_URL must start with https:// (or http://)'); return OFF; }
  const secret = process.env.WEBHOOK_SECRET || '';
  if (secret.length < 16) { console.error('WEBHOOK NOT ENABLED: set WEBHOOK_SECRET (at least 16 characters) so the receiver can verify the calls'); return OFF; }
  if (parsed.protocol === 'http:' && !['127.0.0.1', 'localhost'].includes(parsed.hostname)) console.warn('WEBHOOK WARNING: WEBHOOK_URL is plain http; use https so punches are not readable on the way');

  const wanted = new Set((process.env.WEBHOOK_EVENTS || 'command.completed,punch.created,user.created,user.updated,user.deleted,user.id_changed,biometric.enrolled').split(',').map(s => s.trim()).filter(Boolean));
  const timeoutMs = Number(process.env.WEBHOOK_TIMEOUT_MS || 5000);
  const maxAttempts = Number(process.env.WEBHOOK_MAX_ATTEMPTS || 8);
  const backoff = (process.env.WEBHOOK_BACKOFF_SECONDS || '5,30,120,600,3600,21600,86400').split(',').map(Number).filter(n => n >= 0);
  const pollMs = Number(process.env.WEBHOOK_POLL_SECONDS || 2) * 1000;
  let timer = null, busy = false;

  // Store an event for delivery. Returns its id, or null when that type is not switched on.
  async function emit(type, data) {
    if (!wanted.has(type) && type !== 'webhook.test') return null;
    const id = randomUUID(), createdAt = new Date().toISOString();
    await storage.addEvent({ id, type, body: JSON.stringify({ id, type, createdAt, data }), createdAt });
    return id;
  }

  async function deliver(ev) {
    const attempt = ev.attempts + 1, t = Math.floor(Date.now() / 1000);
    let error = null;
    try {
      const res = await fetch(url, {
        method: 'POST', body: ev.body, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'essl-receiver-webhook', 'X-Essl-Event': ev.type, 'X-Essl-Event-Id': ev.id,
          'X-Essl-Delivery-Attempt': String(attempt), 'X-Essl-Signature': `t=${t},v1=${sign(secret, t, ev.body)}` } });
      if (res.status >= 200 && res.status < 300) { await storage.eventDone(ev.id); return true; }
      error = `HTTP ${res.status}`;
    } catch (e) { error = e.name === 'TimeoutError' ? `no answer within ${timeoutMs} ms` : e.message; }
    if (attempt >= maxAttempts) { await storage.eventDead(ev.id, attempt, error); console.error(`WEBHOOK GAVE UP on ${ev.type} ${ev.id} after ${attempt} attempts: ${error}`); }
    else { const wait = backoff[Math.min(attempt - 1, backoff.length - 1)] ?? 60; await storage.eventRetry(ev.id, attempt, Date.now() + wait * 1000, error); console.warn(`WEBHOOK retry ${attempt}/${maxAttempts} for ${ev.type} in ${wait}s: ${error}`); }
    return false;
  }

  async function tick() {
    if (busy) return; busy = true;
    try {
      const lease = Math.ceil(timeoutMs / 1000) + 30;                 // while we try, other instances leave the event alone
      for (const ev of await storage.claimEvents(20, lease)) await deliver(ev);
    } catch (e) { console.error('WEBHOOK loop error:', e.message); }
    finally { busy = false; }
  }

  return {
    enabled: true,
    events: [...wanted],
    emit,
    start() { if (!timer) { timer = setInterval(tick, pollMs); timer.unref(); console.log(`Webhook on: ${parsed.origin}${parsed.pathname} events: ${[...wanted].join(', ')}`); } },
    stop() { if (timer) clearInterval(timer); timer = null; },
    list: (status, limit) => storage.listEvents(status, limit),
  };
}

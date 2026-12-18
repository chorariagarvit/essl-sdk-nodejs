// Duplicate-punch filter, shared by the receiver, the storage-backed paths and backfill.js.
// A punch is rejected if the same user on the same device already has an ACCEPTED punch within windowSeconds
// (either side of it, so out-of-order uploads of old logs are handled), or if it is an exact resend.
import { deviceMs } from './device-time.js';
export const toMs = p => deviceMs(p.time);   // device time is local to DEVICE_UTC_OFFSET (default IST)

// Pure decision. `times` = epoch ms of already-accepted punches for the same device + user (at least the nearby ones).
// -> { ok: true } | { ok: false, reason: 'resend' | 'within-window' }
export function judge(p, times, windowSeconds) {
  const t = toMs(p);
  if (times.includes(t)) return { ok: false, reason: 'resend' };
  if (windowSeconds > 0 && times.some(x => Math.abs(x - t) < windowSeconds * 1000)) return { ok: false, reason: 'within-window' };
  return { ok: true };
}

// In-memory variant (used by backfill.js, which rebuilds everything from the raw log).
export function createDeduper(windowSeconds = 60) {
  const accepted = new Map();                       // "serial|pin" -> epoch ms of accepted punches
  const list = p => { const k = `${p.sn}|${p.pin}`; if (!accepted.has(k)) accepted.set(k, []); return accepted.get(k); };
  return {
    windowSeconds,
    seed(punches) { for (const p of punches) list(p).push(toMs(p)); },
    check(p) { const r = judge(p, list(p), windowSeconds); if (r.ok) list(p).push(toMs(p)); return r; },
  };
}

// Helpers shared by the storage backends.
import { deviceDate } from '../device-time.js';
export const VERIFY_CODE = { password: 0, fingerprint: 1, card: 4, face: 15 };

// The device's INFO string: "ZAM230-NF50VA-Ver1.3.9,<users>,<fp>,<logs>,<ip>,..."
export function parseInfo(info) {
  if (!info) return {};
  const f = String(info).split(',');
  const m = /^(.*?)-?(Ver[\w.]+)$/.exec(f[0] || '');
  const num = x => (/^\d+$/.test(x ?? '') ? Number(x) : null);
  return { model: m ? m[1] : f[0] || null, firmware: m ? m[2] : null, userCount: num(f[1]), logCount: num(f[3]) };
}

// Device punch time has no zone on the wire: it is local to DEVICE_UTC_OFFSET (default +05:30).
export const toUtcIso = time => deviceDate(time).toISOString().replace('.000Z', 'Z');

// Template identity used by the receiver: "<pin>:<type>:<no>:<index>"
export const tkey = (pin, type, no, idx) => `${pin}:${type}:${no}:${idx}`;
// Template data in a request body: "Tmp=" (BIODATA) and "TMP=" (older FP lines). The name is kept, the data replaced.
export const redactTemplates = s => String(s ?? '').replace(/(\bTmp=)[^\t\n]*/gi, '$1<redacted>');

// One ATTLOG line: PIN <TAB> YYYY-MM-DD HH:MM:SS <TAB> status <TAB> verify <TAB> workcode ...  -> its fields, or null when it is not a
// usable punch. A line the receiver cannot read must be skipped, never thrown on: an error answers 500, the device re-sends the same
// batch forever, and no later punch from that device ever arrives.
const ATT_TIME = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/;
export function splitAttlogLine(line) {
  const [pin, time, status, verify, workcode] = String(line ?? '').trim().split('\t');
  if (!/^\S{1,24}$/.test(pin || '') || !ATT_TIME.test(time || '') || Number.isNaN(deviceDate(time).getTime())) return null;
  return { pin, time, status, verify, workcode };
}

// A stored template line comes in one of two shapes:
//   BIODATA (newer devices, any biometric):   Pin=5<TAB>No=0<TAB>Index=0<TAB>Valid=1<TAB>Duress=0<TAB>Type=9<TAB>MajorVer=36<TAB>MinorVer=1<TAB>Format=0<TAB>Tmp=<base64>
//   FP (older devices, fingerprints only):     FP PIN=5<TAB>FID=0<TAB>Size=1600<TAB>Valid=1<TAB>TMP=<base64>       (kept whole, starting "FP ")
// -> the same fields either way, plus which shape it was.
export function parseTemplateLine(line) {
  const s = String(line || ''), isFp = s.startsWith('FP ');
  const f = Object.fromEntries((isFp ? s.slice(3) : s).split('\t').map(x => { const i = x.indexOf('='); return [x.slice(0, i), x.slice(i + 1)]; }));
  if (isFp) return { wireFormat: 'fp', valid: f.Valid !== '0', duress: false, version: null, format: null, major: null, minor: null, size: Number(f.Size) || null, data: f.TMP ?? null };
  return { wireFormat: 'biodata', valid: f.Valid !== '0', duress: f.Duress === '1', version: `${f.MajorVer}.${f.MinorVer}`, format: f.Format ?? null,
           major: Number(f.MajorVer) || null, minor: Number(f.MinorVer) || null, size: null, data: f.Tmp ?? null };
}

// WEBHOOK=yes|no (default no). yes = webhook-only mode: nothing is stored in any database; the HRMS gets everything through the webhook.
export function webhookMode(value = process.env.WEBHOOK) {
  const v = String(value ?? '').trim().toLowerCase();
  if (v === '' || ['no', 'false', '0', 'off'].includes(v)) return false;
  if (['yes', 'true', '1', 'on'].includes(v)) return true;
  throw new Error(`WEBHOOK must be yes or no (it is "${value}")`);
}

// Device clocks send local time with no zone. DEVICE_UTC_OFFSET says which zone that is (default +05:30, India).
// Format: +HH:MM or -HH:MM. A wrong value shifts every punch, so an invalid one stops the receiver instead of being guessed.
const raw = (process.env.DEVICE_UTC_OFFSET ?? '+05:30').trim();
if (!/^[+-](0\d|1[0-4]):[0-5]\d$/.test(raw)) throw new Error(`DEVICE_UTC_OFFSET must look like +05:30 or -03:00 (it is "${raw}")`);
export const DEVICE_UTC_OFFSET = raw;
// "2026-12-09 13:14:13" (device local time) -> ISO text with the offset, which Postgres / Date parse correctly
export const deviceIso = time => time.replace(' ', 'T') + DEVICE_UTC_OFFSET;
export const deviceMs = time => new Date(deviceIso(time)).getTime();
export const deviceDate = time => new Date(deviceIso(time));

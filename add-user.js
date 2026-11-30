// Queue "add/update user" for every known device (or one: --sn=SERIAL). Uses the same storage as the receiver (STORAGE=...).
// Usage: node add-user.js --pin=5 --name="Name" [--card=123] [--pri=0] [--sn=SERIAL] [--dry]
import { parseArgs, withStorage } from './lib-cli.js';
const a = parseArgs();
if (!a.pin || !/^\d{1,9}$/.test(a.pin)) { console.error('--pin=<digits> required'); process.exit(1); }
const name = String(a.name || '').replace(/[\t\r\n=]/g, ' ').slice(0, 17); // device limit: 17 characters (AiFace Mars manual, New User)
const cmd = ['DATA UPDATE USERINFO PIN=' + a.pin, 'Name=' + name, 'Pri=' + (a.pri || 0), 'Passwd=', 'Card=' + (a.card || ''),
  'Grp=1', 'TZ=0000000100000000', 'Verify=-1', 'ViceCard=', 'Expires=0', 'StartDatetime=0', 'EndDatetime=0'].join('\t');
await withStorage(async s => {
  const devices = await s.listDevices();
  const targets = a.sn ? [a.sn] : Object.keys(devices);
  if (!targets.length) { console.error('no devices known yet'); process.exit(1); }
  for (const sn of targets) {
    if (a.dry) { console.log(`${sn} (${devices[sn]?.ip ?? '?'}): ${cmd.replace(/\t/g, ' | ')}`); continue; }
    const id = await s.enqueue(sn, cmd, `adduser:${a.pin}`, 'manual');
    console.log(`${sn} (${devices[sn]?.ip ?? '?'}): ${id ? 'queued C:' + id : 'already queued, skipped'}`);
  }
  if (a.dry) console.log('(dry run, nothing queued)');
});

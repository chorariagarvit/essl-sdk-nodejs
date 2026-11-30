// Prepare the default access configuration for ONE device (the IN device).
//   node access-config.js                 -> print the commands only (default, sends nothing)
//   node access-config.js --apply         -> queue them for the IN device; the device picks them up on its next poll
// Field names come from strings in the eSSL web apps' compiled code (eBioServerLibrary.dll).
// The device cannot be read back over this channel, so write down the current screen values first:
// there is no automatic undo. To undo, re-enter the old values in the device menu.
import { withStorage } from './lib-cli.js';

const IN_SERIAL = 'TBS2262800817';               // IN device (172.16.0.12)
const OUT_SERIAL = 'TBS2262800809';              // working device: never touched
const args = process.argv.slice(2);
const apply = args.includes('--apply');
const sn = (args.find(a => a.startsWith('--sn=')) || `--sn=${IN_SERIAL}`).slice(5);
if (sn === OUT_SERIAL) { console.error('Refusing: that is the working OUT device.'); process.exit(1); }

const T = '\t';
const day = (name, start, end) => `${name}Start=${start}${T}${name}End=${end}`;   // 0000 .. 2359 = all day
const commands = [
  {
    // Time schedule: time zone 1 = open all day, every day (the manual's default for time zone 1).
    // Key spellings (TuesStart, ThursStart) are as found in the web app.
    title: 'Time zone 1: 00:00-23:59 every day',
    cmd: 'DATA UPDATE AccTimeZone UID=1' + T + [
      day('Sun', '0000', '2359'), day('Mon', '0000', '2359'), day('Tues', '0000', '2359'),
      day('Wed', '0000', '2359'), day('Thurs', '0000', '2359'), day('Fri', '0000', '2359'),
      day('Sat', '0000', '2359'),
    ].join(T),
  },
  {
    // Unlock combination: group 1 alone can open the door (the manual's default).
    title: 'Unlock combination: group 1',
    cmd: `DATA UPDATE AccUnLockComb UID=1${T}Group1=1${T}Group2=0${T}Group3=0${T}Group4=0${T}Group5=0`,
  },
];
// NOT prepared: DATA UPDATE AccGroup. Its fields ID, Verify and ValidHoliday are known, but I could not
// find which key carries the group's time zone, so I will not guess it. Group 1 uses time zone 1 by default.

console.log(`Target device: ${sn}${sn === IN_SERIAL ? ' (IN, 172.16.0.12)' : ''}\n`);
commands.forEach((c, i) => console.log(`${i + 1}. ${c.title}\n   ${c.cmd.replace(/\t/g, ' | ')}\n`));

if (!apply) { console.log('Dry run: nothing queued. Add --apply to queue these for the device.'); process.exit(0); }

await withStorage(async st => {
  const devices = await st.listDevices();
  if (!devices[sn]) { console.error(`Unknown device ${sn}: it has never connected.`); process.exit(1); }
  for (const c of commands) console.log(`queued C:${await st.enqueue(sn, c.cmd, `access:${c.title}`, 'access-config')}`);
});

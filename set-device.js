// Register or rename a device. A device with a direction is "registered".
//   node set-device.js --sn=TBS2262800999 --direction=IN --name="Gate 2 Entry"
//   node set-device.js --list
import { parseArgs, withStorage } from './lib-cli.js';
const a = parseArgs();
await withStorage(async s => {
  if (a.list) {
    const d = await s.listDevices();
    for (const [sn, v] of Object.entries(d)) console.log(sn.padEnd(16), String(v.direction ?? '(not registered)').padEnd(16), String(v.name ?? '').padEnd(18), v.ip ?? '', v.lastSeen ?? '');
    return;
  }
  if (!a.sn || (!a.direction && !a.name)) { console.error('usage: --sn=<serial> [--direction=IN|OUT] [--name="..."]  |  --list'); process.exit(1); }
  if (a.direction && !['IN', 'OUT'].includes(a.direction)) { console.error('--direction must be IN or OUT'); process.exit(1); }
  await s.setDevice(a.sn, { direction: a.direction, name: a.name === true ? undefined : a.name });
  console.log(`saved ${a.sn}: direction=${a.direction ?? '(unchanged)'} name=${a.name ?? '(unchanged)'} (the receiver picks it up within a minute)`);
});

// Queue one raw ADMS command. Usage: node queue-cmd.js --sn=SERIAL|all --cmd='DATA QUERY BIODATA Type=9'
import { parseArgs, withStorage } from './lib-cli.js';
const a = parseArgs();
if (!a.cmd || !a.sn) { console.error('--sn=<serial|all> --cmd=<command> required'); process.exit(1); }
await withStorage(async s => {
  const targets = a.sn === 'all' ? Object.keys(await s.listDevices()) : [a.sn];
  for (const sn of targets) console.log(`${sn}: queued C:${await s.enqueue(sn, a.cmd, null, 'manual')}`);
});

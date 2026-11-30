// Shared by the command-line tools.
import { createStorage } from './storage/index.js';
export const parseArgs = (argv = process.argv.slice(2)) =>
  Object.fromEntries(argv.map(x => { const [k, ...v] = x.replace(/^--/, '').split('='); return [k, v.join('=') || true]; }));
export async function withStorage(fn) {
  const storage = await createStorage();
  if (storage.name === 'memory') {
    await storage.close();
    console.error('WEBHOOK=yes keeps no data on disk or in a database, so this tool has nothing to work on (the receiver\'s memory is its own). Use the management API instead (API_PORT + API_PASSWORD).');
    process.exit(1);
  }
  try { return await fn(storage); } finally { await storage.close(); }
}

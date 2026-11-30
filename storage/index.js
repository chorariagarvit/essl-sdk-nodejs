// Picks the backend from STORAGE: files (default) | dynamodb | postgres | mysql | mongodb
// Backends that need npm packages are imported only when selected, so "files" needs no install.
import { webhookMode } from './common.js';
export async function createStorage(kind = process.env.STORAGE || 'files') {
  let s;
  if (webhookMode()) {                                            // WEBHOOK=yes: no database anywhere, whatever STORAGE says
    if (process.env.STORAGE && process.env.STORAGE !== 'memory') console.log(`WEBHOOK=yes: no database is used, so STORAGE=${process.env.STORAGE} is ignored`);
    kind = 'memory';
  }
  if (kind === 'memory') s = (await import('./memory.js')).createMemoryStorage();
  else if (kind === 'files') s = (await import('./files.js')).createFilesStorage();
  else if (kind === 'dynamodb') s = await (await import('./dynamo.js')).createDynamoStorage();
  else if (kind === 'postgres') s = await (await import('./postgres.js')).createPostgresStorage();
  else if (kind === 'mysql') s = await (await import('./mysql.js')).createMysqlStorage();
  else if (kind === 'mongodb') s = await (await import('./mongodb.js')).createMongoStorage();
  else throw new Error(`Unknown STORAGE "${kind}" (use files, dynamodb, postgres, mysql or mongodb; memory is for WEBHOOK=yes)`);
  await s.init();
  return s;
}

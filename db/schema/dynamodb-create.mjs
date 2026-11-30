// Creates the DynamoDB tables described in db/schema/dynamodb.json. Safe to run again: tables that exist are left alone.
//   node db/schema/dynamodb-create.mjs
// Environment:  AWS_REGION (required), the usual AWS credentials (a role, never keys in files),
//   DYNAMODB_TABLE_PREFIX  prefix for the table names (default: the one in the JSON, "essl")
//   TEMPLATES_KMS_KEY_ARN  a customer-managed KMS key for the face-templates table (strongly recommended: it holds biometric data)
//   DYNAMODB_ENDPOINT      a local emulator only (DynamoDB Local, floci)
//   DRY_RUN=1              print what would be created and stop
import { readFileSync } from 'node:fs';
import { DynamoDBClient, CreateTableCommand, DescribeTableCommand, UpdateTimeToLiveCommand, UpdateContinuousBackupsCommand, waitUntilTableExists } from '@aws-sdk/client-dynamodb';

const spec = JSON.parse(readFileSync(new URL('./dynamodb.json', import.meta.url), 'utf8'));
const prefix = process.env.DYNAMODB_TABLE_PREFIX || spec.tableNamePrefix;
const rename = n => `${prefix}${n.slice(spec.tableNamePrefix.length)}`;
const client = new DynamoDBClient({ ...(process.env.DYNAMODB_ENDPOINT ? { endpoint: process.env.DYNAMODB_ENDPOINT } : {}) });
const kmsKey = process.env.TEMPLATES_KMS_KEY_ARN;

for (const t of spec.tables) {
  const { _comment, ...input } = t;
  input.TableName = rename(t.TableName);
  if (t.TableName === spec.customerManagedKeyFor) {
    if (kmsKey) input.SSESpecification = { Enabled: true, SSEType: 'KMS', KMSMasterKeyId: kmsKey };
    else console.warn(`  WARNING: ${input.TableName} holds biometric data and no TEMPLATES_KMS_KEY_ARN was given: it will use the default AWS-owned key`);
  }
  if (process.env.DRY_RUN === '1') { console.log(`would create ${input.TableName}`); continue; }
  let exists = true;
  try { await client.send(new DescribeTableCommand({ TableName: input.TableName })); } catch (e) { if (e.name === 'ResourceNotFoundException') exists = false; else throw e; }
  if (exists) { console.log(`exists   ${input.TableName}`); }
  else {
    await client.send(new CreateTableCommand(input));
    await waitUntilTableExists({ client, maxWaitTime: 120 }, { TableName: input.TableName });
    console.log(`created  ${input.TableName}`);
  }
  const ttl = spec.timeToLive?.[t.TableName];
  if (ttl) { try { await client.send(new UpdateTimeToLiveCommand({ TableName: input.TableName, TimeToLiveSpecification: { Enabled: true, AttributeName: ttl } })); console.log(`           time-to-live on ${ttl}`); } catch (e) { if (!/already enabled|TimeToLive is already/i.test(e.message)) console.warn(`  WARNING: time-to-live on ${input.TableName}: ${e.message}`); } }
  if (spec.pointInTimeRecovery) { try { await client.send(new UpdateContinuousBackupsCommand({ TableName: input.TableName, PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true } })); console.log('           point-in-time recovery on'); } catch (e) { console.warn(`  WARNING: point-in-time recovery on ${input.TableName}: ${e.message}`); } }
}
console.log('done');

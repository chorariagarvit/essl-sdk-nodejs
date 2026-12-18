# Storage

The receiver reads `STORAGE` (default `files`). Everything else (relay, duplicate window, commands) is the same on every backend.

| STORAGE | Where data lives | Needs |
|---|---|---|
| `files` | `./data` (JSON/JSONL) | nothing. One process only. Use a volume in Docker. |
| `postgres` | Aurora PostgreSQL | `DATABASE_URL`, schema: `db/schema/postgres.sql` (one file; `db/002`..`005` only upgrade an older install) |
| `mysql` | MySQL 8 / Aurora MySQL | `MYSQL_URL`, `MYSQL_SSL=require` (needed for `caching_sha2_password` users). Schema: `db/schema/mysql.sql` (creates the database if missing, re-runnable) |
| `mongodb` | MongoDB 6+ | `MONGODB_URI`, optional `MONGODB_DB` (default `essl_attendance`). Indexes and collections are created on start |
| `dynamodb` | DynamoDB | `AWS_REGION`, tables from `infra/dynamodb.yaml`, role with `essl-receiver-rw`. `DYNAMODB_TABLE_PREFIX` if not `essl` |

## Moving existing data
`STORAGE=postgres DATABASE_URL=... node migrate.js --dry` then without `--dry`. Same for `dynamodb`. Re-runnable.
Copies devices, users, face templates, counted punches. Not copied: command history, the raw log.

## Tools (all use the selected backend)
- `node set-device.js --sn=<serial> --direction=IN|OUT --name="..."` registers/renames a device; `--list` shows them.
- `node add-user.js`, `node queue-cmd.js`, `node access-config.js` queue commands.
- `node backfill.js` rebuilds `punches.jsonl` from the raw log (files backend only).

## Adding a device
Point it at the receiver. It appears in `--list` with no direction. Run `set-device.js` with its serial; within a minute
the receiver treats it as registered and, once, queues all existing users and faces for it (add-only).
Once any device is registered (or with `REGISTERED_ONLY=1`), devices without a direction are recorded but ignored and never sent data. `REGISTERED_ONLY=0` turns this off.

## Differences between backends
- Raw request bodies are written only by `files`. The database backends log metadata only (they carry face templates);
  `RAW_LOG_BODY=1` adds the body with templates redacted.
- Duplicate punches go to `data/punches-duplicates.jsonl` on `files`, and to the application log on the others.
- Device bookkeeping is written at most every 30 s per device, so "last seen" can lag by up to 30 s.

## Tests
`STORAGE=files node test/e2e.mjs` (also `postgres`, `dynamodb` with their env). Starts the receiver, sends simulated device traffic, checks 21 behaviours. `test/api.mjs` does the same for the management API (56 checks), `test/addresses.mjs` for device naming (25) and `test/webhook.mjs` for webhooks (28). Database backends keep state between runs: use an empty database.

# AGENTS.md

Guide for AI coding agents (Claude Code, Codex, Copilot, Cursor, Gemini and others). Human docs: [README.md](README.md) and [docs/](docs/).

## What this is
A Node.js (>=20, ES modules, no framework) receiver for eSSL / ZKTeco AiFace Mars devices (ZAM230-NF50VA). Devices **push** to it over the ADMS / iClock HTTP protocol, so the vendor SDK is not used. It:
- stores punches (attendance) with a duplicate-punch rule and IN/OUT direction per device;
- relays users and face/fingerprint templates between devices (the relay);
- exposes a management API so an HRMS can add / update / delete / re-ID users, sync a device and read biodata;
- sends signed webhooks to the HRMS (outbox, at-least-once).

## Two HTTP listeners (never mix them)
- **Device port** (`PORT`, default 8081): `/iclock/*` and the public `GET /health`. Anything on the internet can reach it, so it has no management routes.
- **Management API** (`API_PORT`, `API_PASSWORD` of 16+ chars, host `API_HOST` default 127.0.0.1): everything under `/api`. Off unless both are set.

## Layout
| File | Role |
|---|---|
| `server.js` | device protocol, relay, tombstones, webhook events from device changes, startup |
| `api.js` | management API routes (users, devices, sync, templates, commands, health, webhook) |
| `webhook.js` | outbox delivery, HMAC signing (`sign`, `verify`) |
| `dedupe.js` | duplicate-punch rule |
| `devices-env.js` | parses the `DEVICES` env (ip:port labels mapped to serials) |
| `storage/index.js` | picks the backend: `files`, `postgres`, `mysql`, `dynamodb`, `mongodb`, `memory` (only with `WEBHOOK=yes`) |
| `storage/common.js` | shared parsing: `parseInfo`, `parseTemplateLine`, `tkey`, `webhookMode` |
| `db/schema/` | schema for each database (one file or script each) plus its README; `db/00x_*.sql` are the older PostgreSQL upgrade steps |
| `infra/dynamodb.yaml` | CloudFormation reference only, never deployed |
| `*.js` CLI tools (`add-user`, `queue-cmd`, `set-device`, `backfill`, `migrate`, `access-config`) | refuse to run when `WEBHOOK=yes` |

## Run and test
```
npm ci
node --env-file=.env server.js            # copy .env.example to .env first
STORAGE=files node test/e2e.mjs           # also: api addresses webhook health sync fingerprint changeid card hardening rawlog resend
node test/webhookmode.mjs                 # WEBHOOK=yes, no database
```
Each test starts its own receiver on a random port with simulated devices. Tests run against the backend named by `STORAGE=` (database backends need their env: `DATABASE_URL`, `MYSQL_URL` with `MYSQL_SSL=require`, `MONGODB_URI`, `DYNAMODB_ENDPOINT`). Every suite should pass on all five backends: if you change storage behaviour, change all backends and run them all.

## Protocol facts you need
- `GET /iclock/cdata` handshake; `POST /iclock/cdata?table=ATTLOG|OPERLOG|BIODATA`; `GET /iclock/getrequest` hands out commands as `C:<id>:<cmd>`; `POST /iclock/devicecmd` reports `ID=&Return=` (0 = ok, -1004 unsupported).
- Commands: `DATA UPDATE USERINFO`, `DATA DEL_USER PIN=`, `DATA UPDATE BIODATA`, `DATA QUERY USERINFO`, `DATA QUERY BIODATA Type=9|1`. Type 9 = face, 1 = fingerprint. Old devices send fingerprints as `FP PIN=... FID=...` lines.
- User ID (PIN) is 1-14 letters or digits. Name max 17 chars. A device cannot rename a PIN: `POST /api/users/{pin}/change-id` copies the user and templates to the new PIN and optionally deletes the old one last.
- Device timestamps are local time with no zone on the wire. `DEVICE_UTC_OFFSET` (default `+05:30`, IST) says which zone; it lives in `device-time.js`. Never hard-code `+05:30`. The SQL views in `db/schema/` hard-code the zone (SQL cannot read the env), so a change there is manual.
- One unreadable ATTLOG line must be skipped, never thrown on (`splitAttlogLine` in `storage/common.js`): a 500 makes the device re-send the same batch forever.

## Rules that matter
- **Webhook-only mode** (`WEBHOOK=yes`): no database, memory backend forced, needs `WEBHOOK_URL` + 16+ char `WEBHOOK_SECRET`, single instance, queue and undelivered events are lost on restart.
- **Deletes use tombstones** (24 h) so the relay never copies a deleted user back. Keep that when touching the relay or delete code.
- **Never expose** biometric templates, `raw_line` (can hold a device password) or card numbers to the HRMS read role unless a setting says so. `userView` in `api.js` and the grants in `db/schema/` define this.
- Historical punches are never rewritten (including by change-id).
- Commands are queued with a dedupe key (`enqueue(sn, cmd, key, source, reference)`) so the same thing is never queued twice while in flight. `source: 'api'` commands produce `command.completed` webhooks. A command handed out and never answered is re-sent, then failed (`requeueStale`, `COMMAND_TIMEOUT_SECONDS` / `COMMAND_MAX_ATTEMPTS`); failing it must release its in-flight lock in every backend.
- Secrets: `.env`, `data/` (holds face templates) and `reference/` are git-ignored. Never commit them or put real tokens in docs or tests. Do not add Co-Authored-By or AI attribution trailers to commits.

## Adding a storage method
Add it to **all** of `files.js`, `memory.js`, `postgres.js`, `mysql.js`, `dynamo.js`, `mongodb.js`, update the matching schema in `db/schema/` and `infra/dynamodb.yaml` if it needs new fields, then run the full test matrix.

## Not verified on real hardware
Fingerprint commands (`DATA FP`), alphanumeric user IDs, DynamoDB IAM attribute conditions and the MongoDB role (emulators do not enforce them).

# eSSL Push Receiver

A small Node.js service that receives attendance punches from **eSSL / ZKTeco AiFace Mars** face-recognition devices
over their "Cloud Server" (ADMS push) protocol, keeps users and face templates in step across devices, and lets other
systems (an HRMS) add, update and delete users through an API.

It replaces the eSSL SDK / web software for this job: the devices connect **out** to the receiver, so no Windows machine,
DLL or vendor software is needed.

> **Status.** Developed and tested against two real AiFace Mars devices (model ZAM230-NF50VA, firmware Ver1.3.9) and, for the
> databases, against local emulators. It has not been deployed to AWS or load-tested. See [Limitations](#17-limitations-and-status).

---

## Contents
1. [What it does](#1-what-it-does)
2. [How it works](#2-how-it-works)
3. [Requirements](#3-requirements)
4. [Quick start](#4-quick-start)
5. [Connecting a device](#5-connecting-a-device)
6. [Configuration](#6-configuration)
7. [Storage backends](#7-storage-backends)
8. [Devices: registering, directions, adding more](#8-devices-registering-directions-adding-more)
9. [Users and faces: the relay](#9-users-and-faces-the-relay)
10. [Punches](#10-punches)
11. [Management API](#11-management-api)
12. [Command-line tools](#12-command-line-tools)
13. [Docker](#13-docker)
14. [Tests](#14-tests)
15. [Project layout](#15-project-layout)
16. [Security](#16-security)
17. [Limitations and status](#17-limitations-and-status)
18. [Troubleshooting](#18-troubleshooting)
19. [More documentation](#19-more-documentation)
20. [License](#20-license)

---

## 1. What it does

| | |
|---|---|
| **Collects punches** | Every accepted verification (face or card) is stored with the device, user, time (IST), direction and method |
| **IN / OUT** | Each device is registered as an entry or an exit device; every punch carries `Check-In` or `Check-Out` |
| **Ignores repeats** | The same user on the same device within 60 seconds (configurable) is counted once |
| **Syncs users and faces** | A user or face enrolled on one device is copied to the others, add-only |
| **Manages users remotely** | An API adds, updates and deletes users on devices and pulls their templates into the database |
| **Tells your HRMS** | Signed webhooks for every counted punch and for the result of every command the HRMS sent, with retries |
| **Pluggable storage** | Files, DynamoDB, Aurora PostgreSQL, MySQL or MongoDB, chosen by one setting |
| **Many devices** | Any number of devices; each is recognised by its serial number, and named by its `ip:port` in API calls |

---

## 2. How it works

```
  device (site)                              receiver (this program)                         storage
 ┌──────────────┐  every few seconds        ┌────────────────────────────────┐            ┌──────────┐
 │ AiFace Mars  │ ─ GET  /iclock/getrequest ▶│ hands over queued commands     │ ◀────────▶ │ files /  │
 │              │ ─ POST /iclock/cdata ─────▶│ ATTLOG  -> punch (60 s rule)   │            │ DynamoDB │
 │ "Cloud       │    table=ATTLOG            │ OPERLOG -> users + enrol log   │            │ Aurora / │
 │  Server"     │    table=OPERLOG           │ BIODATA -> face templates      │            │ MongoDB  │
 │  setting     │    table=BIODATA           │ relay: copy to other devices   │            └──────────┘
 │              │ ─ POST /iclock/devicecmd ─▶│ records each command's result  │
 └──────────────┘                            └──────────────▲─────────────────┘
                                                            │ queues commands
                                             management API (separate port, password)
```

- **The devices connect out.** The receiver never dials a device; it can only answer when a device calls. Commands (add user, delete
  user, "upload your templates") wait in a queue and are handed to a device on its next poll (a few seconds).
- **A device is recognised by its serial number**, which it sends on every request. Its IP is recorded but is not an identity.
- **A device only logs an enrollment, it does not upload it.** When a person is enrolled, the device appends a line to its operation log.
  The receiver sees that line, asks the device to upload the user and face (read-only queries), stores them, and the relay copies them on.
- **Delivery:** a storage failure answers the device with HTTP 500, so it keeps its data and retries.

---

## 3. Requirements
- Node.js 20 or newer (the Docker image uses `node:lts-alpine`).
- The `files` backend needs nothing else. For the others, run `npm ci` once (installs the AWS SDK, `pg` and `mongodb`).
- Devices that can reach the receiver over plain HTTP. They have no HTTPS option.

---

## 4. Quick start

Run it with the files backend, which needs no database and no install:

```bash
cp .env.example .env            # defaults are fine for a first try
node --env-file=.env server.js
# ADMS receiver listening on :8081 (storage: files)
```

Simulate a device (no hardware needed):

```bash
# register it as an IN device, then give the receiver a minute to notice (or restart it)
node set-device.js --sn=TESTDEVICE1 --direction=IN --name="Test gate"

# handshake, then a punch: user 1 verified by face (verify code 15) at 10:00:00 IST
curl "http://localhost:8081/iclock/cdata.aspx?SN=TESTDEVICE1&options=all"
printf '1\t2026-11-27 10:00:00\t255\t15\t0\t0\t0\t0\t0\t0\t\n' \
  | curl -X POST --data-binary @- "http://localhost:8081/iclock/cdata.aspx?SN=TESTDEVICE1&table=ATTLOG"

cat data/punches.jsonl          # the stored punch
node set-device.js --list       # the device, its direction, when it was last seen
```

Real devices: see [Connecting a device](#5-connecting-a-device).

---

## 5. Connecting a device

On **each** device: **Menu > Comm > Cloud Server Setting**
1. **Server address** = the receiver's IP (or turn on **Enable Domain Name** and enter its hostname), **Server port** = `PORT` (default 8081).
2. The device needs a working DNS server in its network settings if you use a hostname.
3. Save. Within about a minute the device appears in `node set-device.js --list`.

Other device settings that matter (AiFace Mars manual and experience):
- **Turn anti-passback off** unless you want it. With it on, a second punch by the same user on the same device is refused until they punch on the
  other one, and the device shows "verification failed" or "illegal access". This is the most common cause of "it only works once".
- Use **face or card** verification. The receiver does not use PIN or password verification.
- The devices have **no NTP or time-zone setting**: set date and time by hand and check now and then.
- User names are limited to **17 characters**; a user ID is 1 to 9 digits and cannot be changed after enrollment.

---

## 6. Configuration

Everything is an environment variable. [`.env.example`](.env.example) lists them all, grouped and commented. Load a file with
`node --env-file=.env server.js` or `docker run --env-file .env ...`. Never put AWS keys in it: use the environment's role.

| Group | Variables |
|---|---|
| Receiver | `PORT` |
| Storage | `STORAGE`, `DATA_DIR`, `AWS_REGION`, `DYNAMODB_TABLE_PREFIX`, `DATABASE_URL`, `PGSSLMODE`, `MYSQL_URL`, `MYSQL_SSL`, `MONGODB_URI`, `MONGODB_DB` |
| Devices | `DEVICES` |
| Behaviour | `DUPLICATE_PUNCH_SECONDS`, `DEVICE_UTC_OFFSET`, `REGISTERED_ONLY`, `RELAY`, `COMMANDS_PER_POLL`, `COMMAND_TIMEOUT_SECONDS`, `COMMAND_MAX_ATTEMPTS`, `MAX_BODY_MB`, `DIRECTION_REFRESH_SECONDS`, `QUEUE_RETENTION_DAYS`, `RAW_LOG_BODY`, `RAW_LOG_POLLS` |
| Management API | `API_PORT`, `API_PASSWORD`, `API_HOST` |
| Webhook | `WEBHOOK` (yes = webhook-only mode, no database, memory only, single instance), `WEBHOOK_URL`, `WEBHOOK_SECRET`, `WEBHOOK_EVENTS`, `WEBHOOK_INCLUDE_CARD`, `WEBHOOK_TIMEOUT_MS`, `WEBHOOK_MAX_ATTEMPTS`, `WEBHOOK_BACKOFF_SECONDS`, `WEBHOOK_POLL_SECONDS` |
| Hardening | `ENFORCE_DEVICE_IP`, `TRUST_PROXY` |

[`config.json`](config.json) holds the initial IN/OUT direction of the first two devices and `duplicatePunchSeconds`. After first start a
device's direction lives in storage and is changed with `set-device.js`.

---

## 7. Storage backends

Choose with `STORAGE`. The behaviour is identical on all four; the same tests run against each.

| `STORAGE` | Use it for | Setup |
|---|---|---|
| `files` | Trying it out, a single small site | Nothing. Data in `./data` (`DATA_DIR`). One process only. |
| `dynamodb` | AWS, serverless-friendly, HRMS on DynamoDB | Create the tables with `node db/schema/dynamodb-create.mjs` (plain JSON in `db/schema/dynamodb.json`, no CloudFormation); [`infra/dynamodb.yaml`](infra/dynamodb.yaml) has the same tables plus the IAM policies as a template. Set `AWS_REGION`. The role needs the `essl-receiver-rw` policy from the same file. |
| `postgres` | Aurora PostgreSQL / PostgreSQL | Run `db/schema/postgres.sql` (needs `psql`; one file, safe to re-run). Set `DATABASE_URL`, `PGSSLMODE=require`. |
| `mysql` | MySQL 8 / Aurora MySQL | Run `db/schema/mysql.sql` with the `mysql` client (creates the database if missing, safe to re-run). Set `MYSQL_URL` and `MYSQL_SSL=require` (MySQL 8 users on `caching_sha2_password` need an encrypted connection). |
| `mongodb` | MongoDB 6+ | Run `mongosh <uri> db/schema/mongodb.js` once (optional: the receiver also creates the collections and indexes when it starts), and set `MONGODB_URI` (and optionally `MONGODB_DB`). |

**Moving existing data** (from `./data` into a database), safe to repeat:
```bash
STORAGE=postgres DATABASE_URL=... node migrate.js --dry     # shows what would be copied
STORAGE=postgres DATABASE_URL=... node migrate.js
```
Copies devices, users, face templates and counted punches. Not copied: command history and the raw log.

**What is stored where:** punches, devices, users (name, privilege, card number), face templates (kept apart from the rest, in their own
table / schema / collection), and the command queue. Duplicate punches and raw requests are written only to the files backend; the
database backends send them to the application log (without template data).

---

## 8. Devices: registering, directions, adding more

A device is **registered** when it has a direction (`IN` or `OUT`). A serial number identifies the hardware but not its role or place, so someone names each new device once: with `set-device.js`, or from a frontend through the API (`GET /api/devices?unassigned=1`, then `PUT /api/devices/{serial}`). Only registered devices are served (`REGISTERED_ONLY` is on automatically once one device is registered; `0` turns it off)
(recommended in production); others are recorded, so you can see their serial, but ignored.

```bash
node set-device.js --list
node set-device.js --sn=TBS2262800817 --direction=IN  --name="Main gate entry"
node set-device.js --sn=TBS2262800809 --direction=OUT --name="Main gate exit"
```

**The `DEVICES` variable** declares the devices a deployment manages and how API calls refer to them:

```
DEVICES=[{"address":"203.0.113.5:4370","serial":"TBS2262800817","name":"Main gate IN","direction":"IN"},
         {"address":"203.0.113.5:4371","serial":"TBS2262800809","name":"Main gate OUT","direction":"OUT"},
         {"address":"192.168.1.20","serial":"TBS2262800999","name":"Warehouse"}]       (on one line)
```
- **`address`** (the IP) is required. A **public IP needs its port**, because one organisation's devices share one public IP and the port tells
  them apart. A **local IP** (10.x, 172.16-31.x, 192.168.x) needs no port.
- **`serial`** is required. `name` and `direction` are optional and only fill gaps: `set-device.js` stays in charge afterwards.
- The port is a **label**: devices connect out and the receiver never sees or dials a device's port.
- With `DEVICES` set, the API's `devices` parameter is optional (default: all of them). Without it, `devices` is **required** on every API call.
- An invalid `DEVICES` stops the receiver at start with a message saying which entry is wrong.

**Adding a device later:** point it at the receiver, run `set-device.js` with its serial and direction (or add it to `DEVICES`). Within about a
minute the receiver treats it as registered and, once, queues every existing user and face for it (add-only).

---

## 9. Users and faces: the relay

The receiver keeps registered devices in step:

1. A person is enrolled on device A. A logs it in its operation log (codes 30, 36, 68-71, 100, 101 or 114).
2. The receiver asks A to upload its users and face templates (read-only), and stores what comes back.
3. For every other registered device it queues what that device lacks: the user record, then the face template.
4. Each device applies the command on its next poll and reports `Return=0` (success).

Rules to know:
- **Add-only.** A user or face is copied where it is missing. An existing template is never overwritten, and **deleting on one device is not copied**.
  Deletes go through the [API](#11-management-api), which also stops the relay copying the user back.
- **A person's whole record is copied**, including administrator privilege (`Pri=14`) and a device password if the user has one. A copied
  administrator is an administrator on the other device too.
- **Each device keeps its own face templates for users enrolled separately.** The relay does not replace them.
- Switch it off with `RELAY=off`.

---

## 10. Punches

Stored per accepted verification (field names as in the files backend):

```json
{ "sn": "TBS2262800817", "direction": "IN", "stateCode": 0, "state": "Check-In",
  "pin": "5", "time": "2026-11-27 12:32:43", "status": "0", "verify": "face", "workcode": "0" }
```
- **`time`** is the device's local time (`DEVICE_UTC_OFFSET`, default `+05:30` IST). DynamoDB keys are UTC, with the local date kept as `work_date`. The SQL views in `db/schema/` hard-code the zone: change them too if the devices are not on IST.
- **`direction` / `state`** come from which device sent the punch (the devices do not send a usable status).
- **`verify`**: `face` (device code 15), `card` (4), `password` (0), `fingerprint` (1).
- **Duplicate window:** a punch by the same user on the same device within `DUPLICATE_PUNCH_SECONDS` (default 60) of a counted punch is not counted,
  either side of it (old uploads that arrive late are judged in time order). A punch exactly 60 seconds later is counted. The same user on the
  *other* device is unaffected. Set `0` to turn the window off; exact resends of the same punch are always ignored.
- `employee`/`pin` is the **device user ID**, not an HRMS employee ID: the HRMS maps it.

---

## Health checks
| Call | Port | Answers |
|---|---|---|
| `GET /iclock/ping` | devices | `OK` while the process is alive. The Docker image's own health check uses it. |
| `GET /health` | devices | `{"status":"ok"}` (200) only if the storage answers, otherwise `{"status":"unavailable"}` (503). Public and deliberately says nothing else: use it for a **load balancer** target group. |
| `GET /api/health` | API (password) | Detail for operators / the HRMS: storage ok and latency, version, uptime, relay, which devices were seen or are silent, webhook queue and dead events, and `warnings`. `200` when storage answers (`ok` or `degraded`), `503` when it does not. |

Health checks are not written to the device log and do not create devices.

---

## 11. Management API

Off unless `API_PORT` and `API_PASSWORD` (at least 16 characters) are set. It listens on its own port (default bound to `127.0.0.1`), never on
the device port. Authenticate with `Authorization: Bearer <password>` or HTTP Basic (`curl -u api:<password>`).

| Call | Does |
|---|---|
| `GET /api/devices` | Devices with name, direction, address, model, last seen; `?unassigned=1` = connected but not yet named |
| `PUT /api/devices/{device}` | Name a device and set IN / OUT (takes effect at once; a serial can be set up before it connects) |
| `GET /api/users`, `GET /api/users/{pin}` | Users per device (no passwords, no template data) |
| `POST /api/users` | Add where missing; devices that have the user answer `exists` |
| `PUT /api/users/{pin}` | Update name / card where the user exists |
| `DELETE /api/users/{pin}` | Delete from devices (administrators refused unless `allowAdmin=1`) |
| `POST /api/devices/{device}/sync` | **Get everything from a device**: all its users and biodata (face / fingerprint), returned in the response |
| `GET /api/devices/{device}/biodata` | The receiver's stored copy of a device's users and biodata |
| `POST /api/webhook/test`, `GET /api/webhook/events` | Send a test webhook; list webhook events waiting or given up on |
| `POST /api/devices/{device}/templates/download`, `POST /api/templates/download` | Ask devices to upload their face (or fingerprint) templates; stored automatically |
| `GET /api/devices/{device}/templates[/{key}]` | Stored template metadata, or one template with its data |
| `GET /api/commands/{device}/{id}` | `pending`, `sent`, `done` or `failed` with the device's return code |

```bash
curl -u api:$API_PASSWORD -X POST localhost:8082/api/users -H 'Content-Type: application/json' \
     -d '{"pin":"7","name":"A Person","devices":["203.0.113.5:4371"]}'
```
Every call that queues a command also accepts an optional `reference` (your own request id, up to 64 characters) that comes back in the status call and in the webhook.
Calls queue commands; devices apply them on their next poll. `{device}` and `devices` accept the `ip:port` from `DEVICES` (a local ip needs no port) or a
serial number. Full reference and rules: **[docs/api.md](docs/api.md)**.

### Webhooks
So the HRMS does not have to poll, the receiver can call it. Set `WEBHOOK_URL` and `WEBHOOK_SECRET` (16+ characters):
- **`punch.created`**: every counted punch (device, user, local and UTC time, direction, method).
- **`command.completed`**: the device's answer to a command that came through the API (`done` or `failed`, the return code, and your `reference`).

Each call is signed with HMAC-SHA256 so the HRMS can verify it. Events are saved before sending, retried for about a day and a half
(5 s, 30 s, 2 min, 10 min, 1 h, 6 h, 24 h), and listed under `GET /api/webhook/events?status=dead` if they never get through. Delivery is
**at least once**: the HRMS should ignore an event id it has seen. Payloads, signature code in Node and Python, and the rules: **[docs/webhooks.md](docs/webhooks.md)**.

---

## 12. Command-line tools

All use the same storage as the receiver (`STORAGE=...`).

| Tool | Use |
|---|---|
| `node set-device.js --list` / `--sn=.. --direction=IN\|OUT --name=".."` | Register, rename, list devices |
| `node add-user.js --pin=7 --name="A Person" [--card=..] [--sn=..] [--dry]` | Queue an add-user command (the API does the same, with checks) |
| `node queue-cmd.js --sn=<serial\|all> --cmd='DATA QUERY BIODATA Type=9'` | Queue any raw device command |
| `node access-config.js [--apply]` | Print (or queue) a default access time zone and unlock combination for one device. **Written for the two original devices** (serials are fixed inside); read it before using it |
| `node migrate.js [--dry]` | Copy `./data` into the database chosen by `STORAGE` |
| `node backfill.js [--dry]` | Rebuild `data/punches.jsonl` from the raw log with the current rules (files backend only) |

Commands that **write to a device** (anything but a `DATA QUERY` / `GET OPTIONS`) change real devices. The devices reject commands they do not
support with `Return=-1004`; the access tables (time zones, groups) cannot be read back remotely.

### Device limits (measured on the real devices)
| What | Finding |
|---|---|
| Commands in one poll | A device accepted **60** at once and answered all of them within 5 seconds. The receiver hands over at most `COMMANDS_PER_POLL` (default 50). The eSSL web software hands over 20 users per poll |
| How a device uploads | It sends its own small chunks: about 120 punches (5 KB) or 5 templates (2.5 KB) per request. The largest single upload seen was 69 KB. The receiver refuses any request over `MAX_BODY_MB` (default 8) with HTTP 413 |
| "Give me all users" | `DATA QUERY USERINFO` with no PIN returns every user in one command. With a PIN it returns that one user. `PIN=` and `PIN=*` return nothing |
| Capacity (AiFace Mars) | 3,000 faces, 3,000 cards, 150,000 transactions (product page); the device itself reports the same face and log capacity. The page gives no user capacity |
| How often it polls | About every 3 seconds. Commands wait in the queue until the next poll |

---

## 13. Docker

```bash
docker build -t essl-adms .
docker run -d --name essl-adms --env-file .env \
  -p 8081:8081 -v essl-adms-data:/app/data essl-adms
```
- Runs as a non-root user; the image has a health check on `/iclock/ping`.
- `data/` and `.env` are never copied into the image. With `STORAGE=files` mount a volume at `/app/data`; with a database backend no volume is needed.
- To use the API, set `API_PORT`, `API_PASSWORD` and `API_HOST=0.0.0.0`, and publish `8082` only on a private network.
- `node:lts-alpine` moves over time: pin a specific version for reproducible builds.

AWS deployment (load balancer with fixed IPs, ECS, DynamoDB, DNS, device setup, alarms, rollback): **[docs/deployment.md](docs/deployment.md)**.

---

## 14. Tests

```bash
STORAGE=files node test/e2e.mjs         # receiver: punches, 60 s rule, relay, commands, new device, allow-list   (21 checks)
STORAGE=files node test/api.mjs         # management API: auth, add/update/delete, templates, command status      (56 checks)
STORAGE=files node test/addresses.mjs   # ip:port naming, DEVICES rules, optional public-IP check                  (25 checks)
STORAGE=files node test/webhook.mjs     # webhooks: signing, retries, dead list, reference, restart mid-outage      (28 checks)
STORAGE=files node test/health.mjs      # /health and /api/health, including a storage failure                      (18 checks; 14 on databases)
STORAGE=files node test/sync.mjs        # device sync (users + biodata returned), timeouts, refusals, per-poll and upload caps  (32 checks)
STORAGE=files node test/changeid.mjs    # change a user's ID: copies user + faces + fingerprints, old ID removed last   (15 checks)
STORAGE=files node test/hardening.mjs   # DEVICE_UTC_OFFSET, files-backend queue (ids, archive), batched duplicate rule  (10 checks)
STORAGE=files node test/resend.mjs      # a command the device never answers is re-sent, then failed and its lock released  (22 checks)
STORAGE=files node test/rawlog.mjs      # an unreadable punch line never blocks a device; raw log has no empty polls; templates kept on files  (12 checks)
STORAGE=files node test/card.mjs        # a card added at one device reaches the other, never replaces an existing card   (3 checks)
node test/webhookmode.mjs               # WEBHOOK=yes: no database used, warm-up, memory-only behaviour
STORAGE=files node test/fingerprint.mjs # fingerprints in both device formats: read, copied, synced, enrollment trigger, overrides (15 checks)
```
Each test starts the receiver and sends simulated device traffic. They run unchanged against `postgres`, `mysql`, `dynamodb` and `mongodb` with that
backend's environment set (and an **empty** database: the database backends keep state between runs). All seven suites passed on all five
backends, using local emulators (MySQL over TLS).

---

## 15. Project layout

| Path | What |
|---|---|
| `server.js` | The receiver (device endpoints, relay, punch handling) |
| `api.js` | Management API |
| `webhook.js` | Webhook sender (outbox, signing, retries) |
| `devices-env.js` | Parser and rules for `DEVICES` |
| `dedupe.js` | The duplicate-punch rule |
| `storage/` | `files.js`, `dynamo.js`, `postgres.js`, `mysql.js`, `mongodb.js`, `index.js` (chooser), `common.js` |
| `set-device.js`, `add-user.js`, `queue-cmd.js`, `access-config.js`, `migrate.js`, `backfill.js`, `lib-cli.js` | Command-line tools |
| `config.json` | First devices' directions, duplicate window |
| `db/schema/` | **One schema file per database**: `postgres.sql`, `mysql.sql`, `mongodb.js`, `dynamodb.json` + `dynamodb-create.mjs`, with a README that lists what is stored. `db/001..005` only upgrade an older PostgreSQL install |
| `infra/dynamodb.yaml` | DynamoDB tables, KMS key and two IAM policies (reference definition, not deployed) |
| `test/` | End-to-end tests |
| `docs/` | `api.md`, `deployment.md`, `storage.md`, `dynamodb-design.md` |
| `Dockerfile`, `.dockerignore`, `.env.example` | Packaging and configuration |
| `data/` | Created at run time by the files backend. **Biometric data: never commit or share.** |

---

## 16. Security

- **The device protocol is plain HTTP and its only identity is the serial number.** Anyone who can reach the device port and knows a registered
  serial can poll as that device and receive the commands queued for it (users and face templates), or submit fake punches. Layer the defences:
  restrict the port to the site's public IP at the network edge; keep `REGISTERED_ONLY` on (the default once a device is registered); optionally `ENFORCE_DEVICE_IP=1` (read the caveats in
  `docs/deployment.md` first).
- **Face templates are biometric personal data.** They are stored separately (and, on DynamoDB, under their own KMS key) and the API returns
  them only from one explicit call. Back them up, decide how long to keep them, and do not log them (`RAW_LOG_BODY` blanks them but is for
  debugging only).
- **A user's device password and administrator privilege are stored and copied as the device reports them**, in plain text in the receiver's
  storage (the `raw_line` column / attribute). Restrict who can read it. The HRMS read-only roles (PostgreSQL, MySQL, DynamoDB policy) are set up so they
  **cannot** read `raw_line`, the face templates or the command queue.
- **Card numbers** are saved with each user and can be cloned like a key. The API and the webhook show only whether a card is set unless you ask for the number (`includeCard`, `WEBHOOK_INCLUDE_CARD=1`). The database has it, and the HRMS read-only role may read it.
- **The management API** is off by default, uses a separate port, requires a password of 16+ characters, never returns passwords or template
  data in lists, and refuses to delete administrators by default. Put TLS in front of it if it crosses a network you do not control.
- Never commit `.env` or `data/`; the Docker build excludes both.

---

## 17. Limitations and status

- Tested on two AiFace Mars devices and on local emulators of DynamoDB (floci), Aurora (PostgreSQL 16) and MongoDB. **Not deployed to AWS, not load-tested.**
- The devices' own pull protocol (TCP 4370) answers with an encrypted/negotiated handshake that this project does not implement; it is not needed.
- Only **add** is synced automatically. Deleting or editing a user on a device is not copied (use the API).
- Face templates are copied between devices of the same family (face algorithm 36.1). Another model may reject them.
- **Fingerprints are implemented but untested on hardware**: the AiFace Mars has no reader. Both device formats are read: `BIODATA` type 1 (newer) and `FP PIN= FID= Size= Valid= TMP=` lines (older, copied between devices with `DATA FP`, see `FP_COMMAND_PREFIX`). Older devices only push fingerprints by themselves when `HANDSHAKE_TRANSFLAG` includes `EnrollUser ChgUser EnrollFP ChgFP`.
- The access time schedule and groups cannot be read back from the devices; the `AccGroup` command is not implemented (its field names could not be confirmed).
- A command a device never reports on keeps its in-flight lock: an identical API call answers `already-queued` (on DynamoDB it expires after an hour).
- The files backend is for one process; use a database backend for more than one.

---

## 18. Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| A device appears in `--list` but nothing is stored | It has no direction and `REGISTERED_ONLY=1`: run `set-device.js`, wait a minute. |
| A user can punch only once, then "verification failed" / "illegal access" | Anti-passback on that device. Turn it off in its menu. |
| Many punches one second apart | The device saves repeats. The 60 s rule counts them once; check `DUPLICATE_PUNCH_SECONDS`. |
| Devices stopped reporting after a network change | The receiver's address changed (DHCP). Use a fixed address or name. Devices keep their punches and resend later. |
| A command returns `-1004` | The firmware does not support that command. Expected for table queries. |
| A user was added on one device but not the other | The relay waits for the device's operation log, then asks it to upload: allow up to a minute. Check the receiver log for `RELAY` and `RESULT ... Return=0`. |
| API call answers `400 "devices" is required` | `DEVICES` is not set: pass the device `ip:port` (or local `ip`) in the call. |
| API call answers `409 ... shared by several devices` | Several devices use that IP: list them in `DEVICES` with their serials, or pass the serial. |
| `DEVICES is not valid JSON` at start | The array must be on one line; a public IP needs `:port`. The message names the entry. |
| HTTP 500 to devices | Storage unreachable (credentials, table name, region, connection string). Check the log line `REQUEST FAILED`. |

Useful log lines: `PUNCH`, `DUP`, `RELAY user|template A -> B`, `CHANGE op=114 ...`, `SEND` / `RESULT ... Return=0`, `IGNORED ...`, `REQUEST FAILED`.

---

## 19. More documentation

- [docs/api.md](docs/api.md): management API reference
- [docs/webhooks.md](docs/webhooks.md): webhook events, signature verification and delivery rules
- [docs/deployment.md](docs/deployment.md): deploying on AWS, operating it, troubleshooting
- [docs/storage.md](docs/storage.md): the four backends and the tools
- [docs/dynamodb-design.md](docs/dynamodb-design.md): DynamoDB tables, keys and access patterns
- [.env.example](.env.example): every setting, grouped and commented

---

## 20. License

Released under the **MIT License**: see [LICENSE](LICENSE).

The licence covers the code and documents in this repository only. It does not cover eSSL / ZKTeco software, SDKs, manuals or the devices'
firmware, which belong to their owners and are not distributed here (the `reference/` folder, where vendor files may be kept locally, is excluded
by `.gitignore`).

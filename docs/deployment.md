# Deployment guide: eSSL push receiver

What this is: a small Node service that eSSL AiFace Mars devices send their punches to over plain HTTP, and that
sends commands back (add user, copy faces between devices). It writes to a database that the HRMS reads.

**Status.** Everything here has been tested locally (files, PostgreSQL and DynamoDB backends, Docker image). Nothing has been
deployed to a real AWS account yet, so the AWS steps are a plan, not a record. Items marked **[decide]** need an answer first.

---

## 1. Architecture

```
 eSSL devices (site LAN)                          AWS
 ┌────────────┐   HTTP :8081 (no TLS)   ┌────────────────────┐   ┌──────────────────────────┐
 │ IN  device │ ──────────────────────▶ │ essl-integration.  │   │ ECS Fargate (1-2 tasks)  │
 │ OUT device │   Route 53 name  ──────▶│ asmadiya.net       │──▶│ container: server.js     │
 │ (more later)│                        │ NLB (Elastic IPs)  │   │ STORAGE=dynamodb         │
 └────────────┘                         └────────────────────┘   └───────────┬──────────────┘
                                                                             │ task role: essl-receiver-rw
                                                           ┌─────────────────▼─────────────────┐
                                                           │ DynamoDB (5 tables) [+ Aurora opt.]│
                                                           └─────────────────▲─────────────────┘
                                                                             │ role: essl-hrms-read (read-only)
                                                                           HRMS
```

Why these choices:
- The devices speak **HTTP only**. The Cloud Server screen has address, port and an optional proxy, and no HTTPS option.
  So TLS cannot be terminated at the edge for them; protect the path with a source-IP allow-list instead (section 6).
- The devices need a **stable address**. They accept either an IP or a domain name ("Enable Domain Name"). An NLB with Elastic IPs
  gives fixed IPs, and the Route 53 name points at it.
- **Fargate over Lambda:** a Lambda would be invoked about 40 times a minute by two devices polling every few seconds, needs an ALB in
  front (plain HTTP into Lambda), the Lambda Web Adapter in the image, and VPC access for Aurora. Fargate runs the container as-is.
  Lambda is possible (section 9) but untested.

**[decide]** Database: DynamoDB (the HRMS is on DynamoDB, and it needs no VPC or connection pooling) or Aurora PostgreSQL.
Both are implemented and tested. This guide assumes DynamoDB; Aurora differences are in section 4.

---

## 2. What is in the repo

| Path | Purpose |
|---|---|
| `server.js` | The receiver |
| `storage/` | Backends: `files`, `postgres`, `dynamodb` (`STORAGE` selects) |
| `dedupe.js` | 60-second duplicate-punch rule |
| `set-device.js`, `add-user.js`, `queue-cmd.js`, `access-config.js`, `migrate.js` | Operator tools (same storage as the receiver) |
| `config.json` | Initial device directions, `duplicatePunchSeconds` |
| `Dockerfile`, `.dockerignore` | Container image (`node:lts-alpine`, non-root) |
| `infra/dynamodb.yaml` | Definition of the 5 DynamoDB tables, KMS key and two IAM policies (reference; not deployed) |
| `db/schema/` | One schema file per database: `postgres.sql`, `mysql.sql`, `mongodb.js`, `dynamodb.json` + `dynamodb-create.mjs`, and a README (see `db/schema/README.md`) |
| `db/001..005_*.sql` | Upgrade scripts for an older PostgreSQL install only |
| `test/e2e.mjs` | End-to-end test (21 checks) |
| `api.js` | Management API (users, templates), see `docs/api.md` |
| `docs/` | `storage.md`, `api.md`, `dynamodb-design.md`, this file |

---

## 3. Configuration reference

All settings are environment variables (see `.env.example`). Never put AWS keys in them: use the task role.

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8081` | Listen port inside the container |
| `STORAGE` | `files` | `files`, `dynamodb`, `postgres` or `mongodb` |
| `AWS_REGION` | none | Required for DynamoDB |
| `DYNAMODB_TABLE_PREFIX` | `essl` | Tables are `<prefix>-punches`, `-devices`, `-device-users`, `-command-queue`, `-face-templates` |
| `DATABASE_URL`, `PGSSLMODE` | none | Aurora only. Use `PGSSLMODE=require` |
| `REGISTERED_ONLY` | auto | Devices with no direction are recorded but ignored and sent nothing. Default: **on as soon as any device is registered** (in `DEVICES`, `config.json` or by `set-device.js`), off on an empty install. `1` forces it on, `0` forces it off. |
| `DEVICE_UTC_OFFSET` | `+05:30` | Time zone of the devices' clocks (`+HH:MM` / `-HH:MM`). They send local time with no zone, so a wrong value shifts every punch. An invalid value stops the receiver. Set it before the first punch is stored: it is not applied to rows already saved. |
| `DUPLICATE_PUNCH_SECONDS` | `60` (config.json) | Same user + same device within this window is not counted |
| `RELAY` | on | `off` stops copying users/faces between devices |
| `DIRECTION_REFRESH_SECONDS` | `60` | How often device directions are re-read from storage |
| `QUEUE_RETENTION_DAYS` | `30` | How long finished commands are kept (DynamoDB TTL, MongoDB, and the files backend, which moves older ones to `queue-archive.jsonl`) |
| `DEVICES` | none | JSON array of the devices this deployment manages: `{address, serial, name?, direction?}`. A public IP needs `ip:port`; a local IP needs no port. See `.env.example` |
| `ENFORCE_DEVICE_IP`, `TRUST_PROXY` | off | `1` makes the receiver ignore a `DEVICES` serial that connects from a different public IP. Needs the true client IP: see section 6 |
| `WEBHOOK_URL`, `WEBHOOK_SECRET`, `WEBHOOK_EVENTS`, `WEBHOOK_TIMEOUT_MS`, `WEBHOOK_MAX_ATTEMPTS`, `WEBHOOK_BACKOFF_SECONDS`, `WEBHOOK_POLL_SECONDS` | off | Webhook to the HRMS (docs/webhooks.md). Needs a URL and a secret of 16+ characters; keep the secret in a secret store |
| `API_PORT`, `API_PASSWORD`, `API_HOST` | off | Management API (docs/api.md). Needs a port and a password of at least 16 characters; put the password in a secret, not the image |
| `MONGODB_URI`, `MONGODB_DB` | none | MongoDB backend only |
| `MYSQL_URL`, `MYSQL_SSL`, `MYSQL_POOL_MAX` | none | MySQL backend only. Use `MYSQL_SSL=require` |
| `COMMANDS_PER_POLL` | 50 | Most commands handed to a device in one poll (a device answered 60; the eSSL web software uses 20) |
| `COMMAND_TIMEOUT_SECONDS` | 300 | A command handed out with no answer for this long is handed out again. `0` switches re-sending off |
| `COMMAND_MAX_ATTEMPTS` | 3 | Unanswered deliveries before the command is marked `failed` (no return code) and `command.completed` is sent. PostgreSQL / MySQL need the `unanswered` column: re-run the schema file (or `db/005_command_unanswered.sql`) on an existing database |
| `MAX_BODY_MB` | 8 | Largest request accepted on the device port; bigger gets HTTP 413 (real uploads are under 100 KB) |
| `RAW_LOG_BODY` | off | `1` adds request bodies (face templates redacted) to the application log. Debug only. |
| `RAW_LOG_POLLS` | off | `1` also writes empty command polls to the raw log (files backend: `data/raw.jsonl`). Off, they are skipped: they are most of the traffic and carry nothing. |
| `DYNAMODB_ENDPOINT` | none | Local emulators only. Never set in AWS. |

Directions: `config.json` seeds the two existing devices (`TBS2262800817` = IN, `TBS2262800809` = OUT). After first start the
direction lives with the device record; change it with `set-device.js`, not by editing the file.

---

## 4. Deploy

### 4.1 Tables (DynamoDB)
`infra/dynamodb.yaml` defines the tables, one KMS key (face templates only) and two managed policies. It is a CloudFormation
template; if you use another tool (Terraform, CDK), translate it, the keys and indexes are what matter
(see `docs/dynamodb-design.md`). With CloudFormation:

```
aws cloudformation deploy --stack-name essl-dynamo --template-file infra/dynamodb.yaml \
  --capabilities CAPABILITY_NAMED_IAM --parameter-overrides Prefix=essl
```
The template keeps data on stack delete (`Retain`) and enables deletion protection and point-in-time recovery.
Outputs include the two policy ARNs. **[decide]** Confirm the IaC tool before running this.

### 4.2 Tables (Aurora, only if you chose it)
```
psql "host=<endpoint> user=<admin> dbname=postgres" -f db/schema/postgres.sql
```
Run with `psql` (the first script uses `\gexec`). Both are safe to re-run. The receiver then needs `STORAGE=postgres`, `DATABASE_URL`,
network access from its subnets to the cluster, and ideally RDS Proxy.

### 4.3 Build and publish the image
```
docker build -t essl-adms .
aws ecr create-repository --repository-name essl-adms          # once
aws ecr get-login-password --region <region> | docker login --username AWS --password-stdin <account>.dkr.ecr.<region>.amazonaws.com
docker tag essl-adms <account>.dkr.ecr.<region>.amazonaws.com/essl-adms:<version>
docker push <account>.dkr.ecr.<region>.amazonaws.com/essl-adms:<version>
```
Use an explicit version tag (not `latest`) so a rollback is a one-line change. The base image `node:lts-alpine` floats; pin it
to a specific LTS tag for reproducible builds.

### 4.4 Run it on ECS Fargate
- **Task definition:** one container, port 8081, image from ECR, env vars from section 3
  (`STORAGE=dynamodb`, `AWS_REGION`, `REGISTERED_ONLY=1`), log driver `awslogs`.
- **Task role:** attach the `essl-receiver-rw` managed policy. Nothing else. No static AWS credentials anywhere.
- **Health checks.** Two on the device port:
  - `GET /iclock/ping` returns `OK` while the process is alive. The image's own health check uses it, so a storage outage does not restart the container.
  - `GET /health` returns `{"status":"ok"}` (200) only if the storage answers, otherwise `503`. Use this for the load balancer target group, so a task that cannot reach the database is taken out of rotation (devices get a 503, keep their data and retry). It reveals nothing else.
  Operators and the HRMS can read the detailed `GET /api/health` (password protected).
- **Service:** desired count 1 to start, 2 for availability. Both are safe with a database backend (command claims are atomic).
  Do **not** run more than one task with `STORAGE=files`.
- **Resources:** 0.25 vCPU / 512 MB is plenty for two devices.

### 4.5 Network and DNS
1. Network Load Balancer, one Elastic IP per subnet/AZ, TCP listener on the port you will give the devices (8081 or 80),
   target group `ip` type pointing at the service, health check HTTP `/iclock/ping`.
2. Security group on the targets: allow the NLB/VPC only. Source-IP filtering for the site is described in section 6.
3. Route 53: alias or A record `essl-integration.asmadiya.net` to the NLB. The record does **not exist yet**
   (the name did not resolve when checked on 2026-11-27).
4. If you prefer an ALB, an HTTP listener works too; the NLB is suggested because it gives fixed IPs.

### 4.6 Move the existing data (optional)
On a machine with the current `data/` folder and AWS access:
```
STORAGE=dynamodb AWS_REGION=<region> node migrate.js --dry     # shows counts
STORAGE=dynamodb AWS_REGION=<region> node migrate.js           # re-runnable, nothing is duplicated
```
Copies devices, users, face templates and counted punches (it reported 2 devices, 10 users, 8 templates, 65 punches on the data
available when tested). The command history and the raw log are not copied.

---

## 5. Point the devices at it

On **each** device: Menu > Comm > Cloud Server Setting.
1. Turn on **Enable Domain Name**, enter `essl-integration.asmadiya.net`, set the port to the NLB listener port. (Or give the NLB's Elastic IP with Domain Name off.)
2. Make sure the device has a working DNS server under its network settings (needed for the name).
3. Save. Within about a minute the device appears in `node set-device.js --list` with no direction.

Register it (from any machine with the same `STORAGE` env, or a one-off ECS task):
```
node set-device.js --sn=<serial> --direction=IN --name="Main gate entry"
```
Within a minute the receiver treats it as registered and, once, queues all existing users and faces for it. It is add-only: it never
overwrites a template the device already has and never deletes anything.

**Other device settings that mattered** (from the AiFace Mars manual and what we saw):
- **Anti-passback must be off** unless intended. With it on, a second punch by the same user on the IN device is refused until they punch
  OUT, which looks like "verification failed" or "illegal access" (this is what caused the original IN-device failures).
- Do not use PIN or password verification (the receiver does not carry passwords).
- The devices have no NTP or time zone setting. Set date and time by hand and recheck now and then (they were within about one second of IST when measured).
- Optionally set a fixed Check-In or Check-Out punch state per device (Personalize > Punch State Options). The receiver already derives the
  state from which device sent the punch, so this is not required.

---

## 6. Security

- **The protocol is plain HTTP and includes face templates, and the only identity is the device serial number.** Anyone who can reach
  the port and knows (or guesses) a registered serial can poll as that device and receive the commands queued for it, which include
  users and face templates, and can also submit fake punches. Mitigate in layers:
  1. Allow only the site's public IP(s) to the listener (NLB target security group / NACL or a prefix list).
  2. `REGISTERED_ONLY=1`: serial numbers that have not been registered are ignored and receive no data or commands.
  3. Optional `ENFORCE_DEVICE_IP=1`: a serial listed in `DEVICES` is only accepted from its listed public IP. This works only if the receiver sees the
     real client IP. Behind a Network Load Balancer that needs client IP preservation (instance targets, or proxy protocol handling), behind an ALB
     set `TRUST_PROXY=1` and use the `X-Forwarded-For` header (only when no one else can reach the receiver directly, or the header can be forged).
     A site whose ISP changes its public IP is locked out until `DEVICES` is updated. Test with one device first.
  4. Treat serial numbers as identifiers, not secrets (they appear in the device menu and on the label).
- **Do not expose `data/`, DynamoDB, or Aurora** publicly. Use VPC endpoints for DynamoDB if the task has no internet route.
- **Face templates** are biometric personal data. In DynamoDB they are in their own table, encrypted with their own KMS key,
  and the HRMS policy has no access to that table, the key, or the command queue. Keep it that way.
- **Logs:** the database backends log metadata only. Never enable `RAW_LOG_BODY` outside debugging.
- **Default logins:** the eSSL web apps (eTimeTrackLite, eBioServer) ship default admin credentials. Change them if you ever run those.
- **Retention:** decide how long punches and templates are kept, and how a person's templates are removed when they leave. This
  receiver never deletes a template on a device; deletion is a manual step on each device and in the table.
- **Backups:** point-in-time recovery is enabled on every table by the template. Restore tests are your responsibility.

---

## 7. HRMS integration

The HRMS gets its own read-only role: attach `essl-hrms-read`. It can query the punches, devices and device-users tables
and read the punches stream. It cannot see face templates or the command queue.

| Need | Query |
|---|---|
| One employee, date range | `essl-punches`, PK `employee_pin` = device user ID, SK between `2026-11-01T00:00:00Z` and `2026-11-30T23:59:59Z~` |
| Everyone, one IST day | GSI `by_work_date`, PK `2026-11-27` |
| New punches as events | DynamoDB Stream on `essl-punches` (new image) |

**Webhook instead of polling.** Set `WEBHOOK_URL` and `WEBHOOK_SECRET` and the receiver calls the HRMS for each counted punch (`punch.created`) and for
each result of a command the HRMS sent through the API (`command.completed`, carrying the HRMS's own `reference`). Calls are signed, retried, and at least once:
the HRMS must verify the signature and ignore an event id it has already handled. Details in `docs/webhooks.md`. The database remains the source of truth for punches.

Things the HRMS side must handle:
- `employee_pin` is the **device user ID**, not an HRMS employee ID. The HRMS maps it.
- Sort keys are **UTC**; `work_date` is the **IST** calendar date. Convert before showing times (the `DEVICE_UTC_OFFSET` zone, +05:30 by default).
- Each item carries `direction` (IN/OUT) and `state` (Check-In/Check-Out). Pairing IN and OUT into a daily record, night shifts and
  missed punches are HRMS logic; the receiver only stores counted punches (60-second duplicate rule already applied).
- Punches rejected as duplicates are not in the table (on the database backends they go to the application log).

---

## 8. Operate

**Check it is healthy**
```
curl http://essl-integration.asmadiya.net:<port>/iclock/ping          # OK
node set-device.js --list                                              # devices, direction, last seen
```
Each device should show "last seen" within about 30 seconds (bookkeeping is written at most every 30 s per device).

**Log lines to know** (CloudWatch Logs)
| Line | Meaning |
|---|---|
| `PUNCH` | A punch was stored |
| `DUP` / `DUPLICATE` | Rejected by the 60 s rule |
| `RELAY user/template A -> B` | A user or face is being copied to another device |
| `CHANGE op=114 ...` | A device logged an enrollment; it was asked to upload |
| `SEND` / `RESULT ... Return=0` | Command delivered / device accepted it. `-1004` = the device does not support that command |
| `IGNORED unregistered device` | `REGISTERED_ONLY` blocked an unknown serial: register it if it is yours |
| `REQUEST FAILED` | A storage error. The device got HTTP 500 and will retry; investigate if it repeats |

**Webhook health:** `GET /api/webhook/events?status=dead` should be empty; a growing list means the HRMS endpoint is rejecting or unreachable. Log lines: `WEBHOOK retry n/m ...`, `WEBHOOK GAVE UP ...`, `webhook: could not queue ...`.

**Suggested alarms:** no `PUNCH` and no device contact for more than 15 minutes during working hours; `REQUEST FAILED` count above zero for
5 minutes; target group unhealthy; DynamoDB throttling.

**Routine tasks**
- Add a user on every device: `node add-user.js --pin=7 --name="Name"` (names are limited to 17 characters).
- Add a device: section 5.
- Change the duplicate window: set `DUPLICATE_PUNCH_SECONDS` and redeploy. It applies to new punches only.
- Roll out a new version: push a new tag, update the task definition, wait for healthy, then stop the old task. Rollback is the previous tag.

**Day-one verification checklist**
1. `curl .../iclock/ping` returns `OK` from the site network.
2. Both devices show in `set-device.js --list` with recent "last seen".
3. Punch once on each device: a `PUNCH` line appears and an item is in `essl-punches` with the right `direction`.
4. Punch twice within a minute: only one is stored.
5. Enroll a face on one device: within about a minute, the other device has it (`RELAY template` then `Return=0`).
6. The HRMS role can query a day and cannot read `essl-face-templates`.

---

## 9. Lambda option (not tested)

If it must be Lambda: container image with the AWS Lambda Web Adapter, an ALB (HTTP listener on the device port, Lambda target),
`STORAGE=dynamodb`, memory 256 MB, no VPC needed for DynamoDB. Caveats found in the code:
- The receiver refreshes device directions with a timer and keeps small in-memory caches (`lastTouch`, `seeded`). A frozen Lambda
  does not run timers, so a newly registered device may take until the next invocation to be picked up. Acceptable, but test it.
- About 40 invocations per minute from two devices; cost is low but never idle.
- ALB request size limit (1 MB) is far above the largest request seen (about 5 KB for a punch backlog).

---

## 10. Troubleshooting (things we actually hit)

| Symptom | Cause | Fix |
|---|---|---|
| Devices stop sending; "last seen" grows | The receiver's address changed (a laptop on DHCP moved networks) | Stable address (NLB EIP / domain). Devices keep their punches and resend when reconnected. |
| "Verification failed" / "illegal access" on the second punch only | Anti-passback on that device | Turn it off in the device menu. Check with the log: code `34` entries after each punch. |
| Many punches one second apart | Device saves repeats (duplicate period unset) | Handled by the 60 s rule; nothing to do |
| Handshake over TCP 4370 returns `6001`, library cannot read the device | The device expects its vendor SDK handshake | Not needed: use push mode (this receiver) |
| New device gets no users | Not registered, or `REGISTERED_ONLY=1` | `set-device.js --sn=... --direction=...`, wait a minute |
| A command returns `-1004` | The firmware does not support that command | Expected for table queries; remove or replace the command |
| Device times differ from real time | Manual clock drifted | Fix in the device menu; recheck monthly |
| HTTP 500 to devices | Storage unreachable (permissions, table name, region) | Check the task role has `essl-receiver-rw`, `AWS_REGION`, `DYNAMODB_TABLE_PREFIX` |

---

## 11. Known limits and open items

- Not deployed or load-tested on AWS. Local emulators only (DynamoDB: floci; Aurora: PostgreSQL 16 container).
- No authentication beyond network allow-listing and serial registration; the device protocol offers none.
- Deletes are not synced: removing a user or face on one device does not remove it from the others.
- Face templates are only copied between devices of the same family (AiFace Mars, face algorithm 36.1). A different model may reject them.
- The access time schedule and unlock combination cannot be read back from the devices over this channel; `access-config.js` can write defaults
  (prepared, not applied on real devices as of writing).
- The `AccGroup` command (access group time zones) is not implemented because its field names could not be confirmed.
- The `essl-integration.asmadiya.net` record, the NLB and the ECS service do not exist yet.

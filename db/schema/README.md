# Database schemas

One canonical schema file per database. Run the one for the database you chose (`STORAGE=`), once, before the first start. Every file is safe to run again.

| `STORAGE` | File | How to apply |
|---|---|---|
| `postgres` (Aurora PostgreSQL) | [`postgres.sql`](postgres.sql) | `psql "host=<endpoint> user=<admin> dbname=postgres" -f db/schema/postgres.sql` (needs `psql`: it uses `\gexec` and `\connect`) |
| `mysql` (MySQL 8 / Aurora MySQL) | [`mysql.sql`](mysql.sql) | `mysql -h <endpoint> -u <admin> -p < db/schema/mysql.sql` |
| `mongodb` | [`mongodb.js`](mongodb.js) | `mongosh "mongodb://user:pass@host:27017/?replicaSet=rs0" db/schema/mongodb.js` |
| `dynamodb` | [`dynamodb.json`](dynamodb.json) + [`dynamodb-create.mjs`](dynamodb-create.mjs) | `AWS_REGION=ap-south-1 TEMPLATES_KMS_KEY_ARN=<key> node db/schema/dynamodb-create.mjs` |
| `files`, and `WEBHOOK=yes` | none | nothing to create |

- **PostgreSQL and MySQL** create the database if it is missing, then the tables, two views for the HRMS and a read-only role.
- **MongoDB** creates the collections (with warn-only validators), the indexes (named exactly as the code names them), and a read-only role with a view that hides the raw line.
- **DynamoDB** is plain JSON (the `CreateTable` inputs), so nothing here needs CloudFormation. `infra/dynamodb.yaml` holds the same tables as a template, plus the IAM policies.
- **Upgrading an older PostgreSQL install:** `db/002_add_raw_lines.sql`, `db/003_deleted_users.sql`, `db/004_webhook.sql` and `db/005_command_unanswered.sql` bring a database made with the first script up to date. Both routes end in the same structure.
- **Upgrading an existing PostgreSQL or MySQL install for the `unanswered` column** (commands re-sent when a device does not answer): run its schema file again (it adds the column when missing), or for PostgreSQL `db/005_command_unanswered.sql`. Until then the receiver keeps working but cannot re-send unanswered commands, and logs once an hour that the upgrade is missing. MongoDB and DynamoDB need nothing.

## What is stored (same data, five shapes)

| Entity | PostgreSQL | MySQL | MongoDB | DynamoDB | Holds |
|---|---|---|---|---|---|
| Devices | `attendance.devices` | `devices` | `devices` | `essl-devices` | serial (key), name, direction IN/OUT, last IP, model, firmware, last seen. DynamoDB also keeps the command-id counter here |
| Punches | `attendance.punches` | `punches` | `punches` | `essl-punches` | one row per **counted** punch: device, user PIN, time (UTC; IST date kept for DynamoDB `work_date` and MongoDB `work_date`), direction, state, method. Unique on device + user + time, so a re-send is harmless |
| Users on devices | `attendance.device_users` | `device_users` | `device_users` | `essl-device-users` | per device: PIN, name, privilege, card number, group, and `raw_line` (what the device reported, **can include a device password**) |
| Biometric templates | `biometric.face_templates` | `face_templates` | `face_templates` | `essl-face-templates` | per device, user, type, finger/index: version, base64 template, short hash, raw line. **Personal data: keep it away from the HRMS** |
| Command queue | `attendance.command_queue` | `command_queue` | `command_queue` | `essl-command-queue` | commands waiting for a device: command text, status, device return code, how many deliveries went unanswered, source, the caller's `reference`. A unique "in flight" key stops the same command being queued twice |
| Deleted-user markers | `attendance.deleted_users` | `deleted_users` | `deleted_users` | `essl-command-queue` (reserved partition `__tombstones__`) | PINs deleted through the API; expire after 24 h |
| Webhook outbox | `attendance.webhook_events` | `webhook_events` | `webhook_events` | `essl-command-queue` (reserved partition `__events__`) | events waiting for the HRMS; delivered ones are deleted, dead ones are kept |

## What the HRMS may read
The HRMS gets a read-only role (PostgreSQL, MySQL, MongoDB) or policy (DynamoDB) that sees **punches, devices and users**, plus two views in PostgreSQL / MySQL (`v_punches`, `v_daily_attendance`) and a `hrms_users` view in MongoDB. It never sees templates, the command queue, the deleted markers, the outbox or the raw line:

| Database | How `raw_line` is hidden |
|---|---|
| PostgreSQL, MySQL | column-level grant on `device_users` that leaves `raw_line` out |
| MongoDB | the role is granted a view (`hrms_users`) that projects `raw` away |
| DynamoDB | the policy allows reading device-users only with a named attribute list (`ProjectionExpression`) that leaves `raw_line` out |

Card numbers **are** readable by the HRMS role (the column / attribute is in the list): remove `card_number` from the grant if the HRMS should not have them.

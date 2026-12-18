# DynamoDB design (receiver + HRMS)

Template: `infra/dynamodb.yaml` (CloudFormation, not deployed). The Aurora script
`db/schema/postgres.sql` (and the other files in `db/schema/`) are the alternative stores; nothing here replaces them. `db/schema/dynamodb.json` holds these tables as plain JSON, for creating them without CloudFormation.

## Tables

| Table | Key (PK / SK) | Purpose | Who may read |
|---|---|---|---|
| `essl-punches` | `employee_pin` / `punch_key` | One item per verification | receiver, HRMS |
| `essl-devices` | `serial_number` | Device registry + `cmd_seq` counter | receiver, HRMS |
| `essl-device-users` | `serial_number` / `user_pin` | Users on each device | receiver, HRMS |
| `essl-command-queue` | `serial_number` / `cmd_id` | Commands sent to devices | receiver only |
| `essl-face-templates` | `serial_number` / `template_key` | Biometric templates, own KMS key | receiver only |

All on-demand billing, point-in-time recovery, deletion protection, `Retain` on stack delete.

## Access patterns

| Need | How |
|---|---|
| Write a punch, ignore re-sends | `PutItem` with `attribute_not_exists(employee_pin)` (key holds time + serial) |
| Punches of one employee in a date range | Query `essl-punches`, PK = pin, SK between `2026-11-01T00:00:00Z` and `2026-11-30T23:59:59Z~` |
| Everyone's punches for one IST day | Query GSI `by_work_date`, PK = `2026-11-27` |
| Recent punches from one device | Query GSI `by_device`, PK = serial, newest first |
| New punches as events (HRMS) | DynamoDB Stream on `essl-punches` (NEW_IMAGE) |
| Device poll: "any command for me?" | Query GSI `open_commands`, PK = serial (sparse: only pending/sent) |
| Issue a command ID | `UpdateItem ... ADD cmd_seq 1` on the device item, `ReturnValues=UPDATED_NEW` |
| Don't queue the same thing twice | `PutItem` lock item `cmd_id = KEY#<dedupe_key>` with `attribute_not_exists`; delete it when the command finishes |

## Item shapes

`essl-punches`
```json
{ "employee_pin": "4", "punch_key": "2026-11-27T04:16:54Z#TBS2262800809",
  "serial_number": "TBS2262800809", "direction": "OUT", "state": "Check-Out", "state_code": 1,
  "verify_method": "face", "verify_code": 15, "device_status": 255, "workcode": "0",
  "work_date": "2026-11-27", "date_key": "2026-11-27T04:16:54Z#4#TBS2262800809",
  "received_at": "2026-11-27T04:16:55Z" }
```
Device times are local time with no zone on the wire (`DEVICE_UTC_OFFSET`, default `+05:30` IST): convert to UTC before building the keys,
and derive `work_date` from the local time (so a 00:30 IST punch belongs to its IST day, not the previous UTC day).

`essl-command-queue`
```json
{ "serial_number": "TBS2262800817", "cmd_id": "000000000022",
  "command": "DATA UPDATE BIODATA ...", "source": "relay", "status": "pending",
  "open_serial": "TBS2262800817", "queued_at": "2026-11-27T04:20:00Z" }
```
When the device reports a result, set `status`, `return_code`, REMOVE `open_serial`, set `expires_at`
(now + 30 days) and delete the dedupe lock. The device-side command ID is the numeric part of `cmd_id`.

## Access control

* `essl-receiver-rw` policy: read/write on all five tables + the template KMS key. For the receiver's role.
* `essl-hrms-read` policy: Query/GetItem on punches, devices, device-users and read of the punch stream.
  It has no access to the command queue, face templates, or the KMS key. For the HRMS role.
* Neither policy is attached by the stack; attach them to the real roles.

## Things to know

* `employee_pin` is the device user ID, not an HRMS employee ID. The HRMS must map it.
* `by_work_date` partitions by day: fine for a few devices; shard the key (`2026-11-27#0..9`) if volume ever grows a lot.
* Item size is no concern: a face template is about 0.4 KB (limit 400 KB).
* Biometric data: face templates are encrypted with their own CMK. Keep that key's policy separate from the HRMS.
* The receiver's DynamoDB backend is `storage/dynamo.js`; see `docs/storage.md`.

## Deleted-user markers
The management API's delete leaves a short-lived marker so the relay does not copy the user back. In DynamoDB it is an item in the command-queue table
with `serial_number = __tombstones__`, `cmd_id = DEL#<pin>` and the TTL attribute `expires_at`. No extra table is needed.

## HRMS access to device-users
`raw_line` in the device-users table is what the device reported for a user and can include a device password. The `essl-hrms-read` policy therefore allows reading
that table only with the attributes `serial_number, user_pin, name, privilege, card_number, group_no, updated_at` (IAM condition `dynamodb:Attributes`), which
means the HRMS must name those attributes in its `ProjectionExpression` (and `dynamodb:Select` must be `SPECIFIC_ATTRIBUTES`). A read of the whole item is refused.
The PostgreSQL and MySQL equivalents are column-level grants that leave out `raw_line`.

## Webhook events and command references
- The webhook outbox lives in the command-queue table under the reserved partition `serial_number = __events__`, sort key `cmd_id = EV#<event id>`, with
  `status` (`pending` or `dead`), `attempts`, `next_attempt` (epoch ms, also a short lease while a delivery is in progress), `body` and `last_error`.
  Delivered events are deleted; dead ones get `expires_at` (30 days) so DynamoDB's TTL removes them. No extra table is needed.
- A command item written through the API may carry a `reference` (the caller's own id) and always has `source` (`api`, `relay`, `manual`).

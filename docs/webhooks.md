# Webhooks

The receiver tells another system (the HRMS) when something happens, instead of that system having to ask.

| Event | When |
|---|---|
| `punch.created` | A punch was counted and stored. Repeats rejected by the duplicate window (default 60 s) send nothing |
| `command.completed` | A device reported the result of a command that came **through the API** (add / update / delete user, template download). Commands the receiver creates for itself (the relay) are not reported |
| `webhook.test` | You asked for it: `POST /api/webhook/test` |

## Turn it on
```
WEBHOOK_URL=https://hrms.example.com/hooks/essl
WEBHOOK_SECRET=<at least 16 random characters>          the HRMS verifies the signature with the same value
WEBHOOK_EVENTS=command.completed,punch.created           optional; this is the default
```
Off unless both URL and secret are set. A short secret or a bad URL keeps it off and logs why (`WEBHOOK NOT ENABLED: ...`).
Use `https://`. Plain `http://` to anything but localhost logs a warning, because punches would cross the network readable.
The other settings (`WEBHOOK_TIMEOUT_MS`, `WEBHOOK_MAX_ATTEMPTS`, `WEBHOOK_BACKOFF_SECONDS`, `WEBHOOK_POLL_SECONDS`) are in `.env.example`.

## What arrives
`POST <WEBHOOK_URL>` with `Content-Type: application/json` and these headers:

| Header | Value |
|---|---|
| `X-Essl-Event` | the event type |
| `X-Essl-Event-Id` | the event id (same as `id` in the body) |
| `X-Essl-Delivery-Attempt` | 1 for the first try, 2 for the first retry, ... |
| `X-Essl-Signature` | `t=<unix seconds>,v1=<hex>` |

Answer with any **2xx** to say "received". Anything else, or no answer within 5 seconds, counts as a failure and is retried.

### `punch.created`
```json
{ "id": "6b0f...", "type": "punch.created", "createdAt": "2026-11-27T04:30:01.120Z",
  "data": {
    "device": { "serial": "TBS2262800817", "name": "Main gate entry", "direction": "IN", "address": "203.0.113.5:4370" },
    "punch":  { "employeePin": "5", "time": "2026-11-27 10:00:00", "timeUtc": "2026-11-27T04:30:00Z",
                "direction": "IN", "state": "Check-In", "stateCode": 0, "verify": "face", "workcode": "0" } } }
```
`time` is the device's local time (IST). `employeePin` is the device user ID: the HRMS maps it to its employee.

Card numbers: `user.created` and `user.updated` carry `cardSet` (yes / no) only. Set `WEBHOOK_INCLUDE_CARD=1` to add `"card": "<number>"` to the user, and the old and new
number (`changes.card.from` / `.to`) to `user.updated`. Leave it off unless the HRMS needs the number: a card number can be cloned.

`biometric.enrolled` is also sent for fingerprints (`template.typeName` is `fingerprint`, `template.type` is 1). `template.wireFormat` says how the device sent it:
`biodata` (newer, has a `version`) or `fp` (older `FP PIN=` lines, `version` is `null`). The template data is never in the event. Not verified on a real fingerprint device.

### `command.completed`
```json
{ "id": "a41c...", "type": "command.completed", "createdAt": "2026-11-27T04:31:09.004Z",
  "data": {
    "device":  { "serial": "TBS2262800817", "name": "Main gate entry", "direction": "IN", "address": "203.0.113.5:4370" },
    "command": { "id": 42, "type": "DATA UPDATE USERINFO", "status": "done", "returnCode": 0, "unanswered": 0,
                 "reference": "hrms-req-001", "queuedAt": "2026-11-27T04:31:05.1Z", "doneAt": "2026-11-27T04:31:09.0Z" } } }
```
- `status` is `done` (return code 0) or `failed`: either a device refusal (`returnCode` such as `-1004`, "not supported"), or
  `returnCode: null` with `"error": "no answer from the device"` when the device took the command `COMMAND_MAX_ATTEMPTS` times and never answered.
  The HRMS can simply call the API again for that one. `unanswered` counts the deliveries that got no answer before the result.
- `reference` is the value the HRMS passed in the API call (`"reference": "hrms-req-001"` in the body, or `?reference=` on DELETE). It lets the HRMS match
  the result to its own request without remembering command ids. Up to 64 printable characters.
- The command text is **not** sent (it can contain a device password). `type` names the kind of command.
- `done` means the device accepted the command, for example "user added". It does not mean the person's face is enrolled.
- If a device never reports (switched off, power cut), no event is sent for that command.

## Verify the signature
Sign = HMAC-SHA256 of `"<t>.<raw body>"` using the secret, hex encoded. Verify against the **raw bytes** you received (not re-serialised JSON),
compare in constant time, and reject a timestamp that is more than a few minutes old (replay).

Node.js:
```js
import { createHmac, timingSafeEqual } from 'node:crypto';
export function verify(secret, header, rawBody, toleranceSeconds = 300) {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header || '');
  if (!m || Math.abs(Date.now() / 1000 - Number(m[1])) > toleranceSeconds) return false;
  const want = createHmac('sha256', secret).update(`${m[1]}.${rawBody}`).digest();
  return timingSafeEqual(want, Buffer.from(m[2], 'hex'));
}
```
Python:
```python
import hmac, hashlib, re, time
def verify(secret: str, header: str, raw_body: bytes, tolerance=300) -> bool:
    m = re.fullmatch(r"t=(\d+),v1=([0-9a-f]{64})", header or "")
    if not m or abs(time.time() - int(m[1])) > tolerance: return False
    want = hmac.new(secret.encode(), m[1].encode() + b"." + raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(want, m[2])
```
`webhook.js` in this repository exports the same `sign` and `verify` functions.

## Delivery guarantees
- **At least once.** An event is saved before it is sent, so a restart or an outage at the HRMS does not lose it. The same event can still arrive twice
  (for example if the HRMS processed it but the answer was lost), so **ignore an event id you have already handled**.
- **Retries:** after a failure the sender waits 5 s, 30 s, 2 min, 10 min, 1 h, 6 h, 24 h (the last wait repeats) and tries again, up to
  `WEBHOOK_MAX_ATTEMPTS` (default 8) tries in all. That is about a day and a half of retrying.
- **Dead list:** after the last try the event is kept as `dead` and never sent again on its own.
  `GET /api/webhook/events?status=dead` lists them (id, type, attempts, last error). Delivered events are deleted. DynamoDB and MongoDB remove dead
  events after 30 days; files and PostgreSQL keep them until you delete them.
- **Order is not guaranteed**, especially across retries. Use `createdAt` or the timestamps in the data.
- **Several receiver instances** share the work: an event being delivered is leased for about 35 s so two instances do not send it at once.
- **Not backfilled:** punches stored before the webhook was switched on are not sent. Read those from the database.
- **If saving the event itself fails** (storage trouble at that instant) the punch or result is still stored, the problem is logged
  (`webhook: could not queue ...`), and that one event is not sent.

## API helpers
| Call | Does |
|---|---|
| `POST /api/webhook/test` | Queues a `webhook.test` event: a quick way for the HRMS developers to see a signed delivery |
| `GET /api/webhook/events?status=dead|pending&limit=50` | Events waiting or given up on |

Both answer `409` if the webhook is not enabled.

## `user.id_changed`
Sent when `POST /api/users/{pin}/change-id` is accepted: `{oldPin, newPin, oldIdRemoved, reference, requestedAt, devices}`. Punches before the change stay under `oldPin`; link both IDs to the same employee.

## Webhook-only mode (`WEBHOOK=yes`)
No database is used: state lives in memory and the HRMS receives everything by webhook. Needs `WEBHOOK_URL` and a 16+ character `WEBHOOK_SECRET` (the receiver refuses to start without them). After a start the receiver asks each device for its users and faces once, and holds back user events for 120 seconds so they are not reported as new. Single instance only; queued commands and undelivered events are lost on restart.

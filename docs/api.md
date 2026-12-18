# Management API

Add, update and delete users on the devices, and pull face / fingerprint templates into the database.
It never talks to a device directly: each call **queues commands**; the devices collect them on their next poll
(a few seconds) and report a result. Check the outcome with `GET /api/commands/{serial}/{id}`.

## Turn it on
```
API_PORT=8082
API_PASSWORD=<at least 16 characters, random>        # API_KEY works as an alias
API_HOST=127.0.0.1                                    # default; use 0.0.0.0 only inside a private network
```
Off unless **both** are set. It listens on its **own port**, so the public device port never exposes it. Put the password in the
environment (task definition secret, `.env` file with mode 600), never in the repo.

Send the password as `Authorization: Bearer <password>`, or HTTP Basic with any user name:
`curl -u api:<password> http://host:8082/api/devices`. Wrong or missing password: `401`.
Use HTTPS in front of it (a load balancer or reverse proxy) if it crosses any network you do not control.

## Calls
| Call | What it does |
|---|---|
| `GET /api/health` | Detailed health for operators: storage ok and latency, version, uptime, relay, devices seen / silent, webhook pending / dead, warnings. `200` when storage answers (`ok` or `degraded`), `503` when it does not. The public `GET /health` on the device port says only ok / unavailable |
| `GET /api/devices` | Every device the receiver knows, including ones nobody has named: serial, name, direction, `assigned`, `registered`, address (from `DEVICES`), model, firmware, user count, ip last seen from, last seen. `?unassigned=1` lists only the ones still waiting for a name or direction |
| `PUT /api/devices/{device}` `{name?, direction?}` | **Name a device / set IN or OUT.** Takes effect immediately (a device with a direction is registered). A serial that has not connected yet can be set up in advance |
| `GET /api/users[?includeCard=1]` , `GET /api/users/{pin}[?includeCard=1]` | Users per device: name, privilege, isAdmin, whether a card is set (`cardSet`), template types. The card **number** is added only with `includeCard=1`. **No passwords, no template data** |
| `POST /api/users` `{pin, name?, card?, devices?}` | **Add where missing.** A device that already has the user answers `exists` and gets nothing |
| `PUT /api/users/{pin}` `{name?, card?, devices?, upsert?}` | **Update where present.** Other fields (privilege, group, password) are kept. Missing user: `missing`, or added with `upsert: true` |
| `DELETE /api/users/{pin}?devices=a,b&force=1&allowAdmin=1` | **Delete.** Sends `DATA DEL_USER`. Refuses administrators unless `allowAdmin=1`. Without `force=1` only devices that hold the user are told |
| `POST /api/users/{pin}/change-id` `{newPin, deleteOld?, allowAdmin?, devices?, reference?}` | **Change a user's ID.** The device cannot rename an ID, so the user, faces and fingerprints are copied to `newPin`. The old ID stays unless `deleteOld: true`, and then its delete is the last command queued. Refuses a `newPin` that already exists. Old punches are never rewritten. |
| `POST /api/devices/{device}/sync` `{types?, includeData?, wait?, reference?}` | **Ask the device for everything it holds and wait for the answer:** all its users and its biodata (face `9`, fingerprint `1`). See "Sync" below |
| `GET /api/devices/{device}/biodata[?includeData=1]` | The receiver's stored copy of a device's users and biodata. No waiting; may be older than the device |
| `POST /api/devices/{serial}/templates/download` `{types?}` | Ask one device to upload its templates (default `[9]` = face; `1` = fingerprint) |
| `POST /api/templates/download` `{types?, devices?}` | Same for every registered device |
| `GET /api/devices/{serial}/templates` | What is stored: pin, type, hash. Metadata only |
| `GET /api/devices/{serial}/templates/{key}` | One template **with its data** (sensitive), key like `5:9:0:0` URL-encoded |
| `GET /api/commands/{serial}/{id}` | `pending`, `sent`, `done` or `failed` with the device's return code, and `unanswered` (deliveries the device never answered). `failed` with `returnCode: null` adds `"error": "no answer from the device"`. The command text is not shown |

## Naming devices for a frontend
A device's serial number identifies the hardware but not its role or place, so a person has to name it once. A frontend does that in two calls:
1. `GET /api/devices?unassigned=1` shows devices that have connected and are waiting.
2. `PUT /api/devices/{serial}` with `{"name":"Main gate entry","direction":"IN"}` names it. Until a device has a direction it is not "registered"
   (its data is then ignored once any device is registered, unless `REGISTERED_ONLY=0`).

## Naming devices in calls
A call names a device by its **address**, as listed in the `DEVICES` environment variable (see `.env.example`), or by its serial number.
- **Public IP:** `ip:port`, for example `203.0.113.5:4371`. The port is required: one organisation's devices share one public IP and the port tells them apart.
- **Local IP** (10.x, 172.16-31.x, 192.168.x): just `ip`, for example `192.168.1.20`. The port is optional.
- **`DEVICES` set:** `devices` is optional and defaults to every device in it.
- **`DEVICES` not set:** `devices` is **required** on every call (body field `devices`, or `?devices=a,b` on DELETE).
- An address that is not in `DEVICES` is accepted only if exactly one known device connects from that IP; several devices on one IP give `409`
  (list them in `DEVICES` with their serials, or pass the serial). The port is a **label**: the devices connect out to the receiver, which never
  sees their port and cannot dial them, so an unlisted port can never be verified.
Path forms (`/api/devices/{device}/...`, `/api/commands/{device}/{id}`) take the same names, URL-encoded (`203.0.113.5%3A4371`).
Add/update/delete return `202` when something was queued and `200` when nothing needed doing; the body has one result per device
(`queued` + `commandId`, `exists`, `missing`, `unchanged`, `already-queued`, `refused`, `not-present`).

## Sync: get everything from a device
`POST /api/devices/{device}/sync` asks the device for **all of its users** (one command) and its templates of each type you name (default `[9]`, faces;
add `1` for fingerprints), then waits for the device to answer and returns what it sent. The device answers on its next poll, a few seconds later.

Body (all optional): `types` (list of template types), `includeData` (default `true`: include each template's data), `includeCard` (default `false`: add each user's card number), `wait` (seconds to wait, 1 to 120, default 30), `reference`.

```json
{ "device": { "serial": "TBS2262800817", "direction": "IN" }, "complete": true, "syncedAt": "2026-11-27T10:00:05Z",
  "commands": [ { "id": 41, "what": "users", "status": "done", "returnCode": 0 }, { "id": 42, "what": "face templates", "status": "done", "returnCode": 0 } ],
  "users": [ { "pin": "1", "name": "Asha Rao", "privilege": 0, "isAdmin": false, "cardSet": false, "group": 1,
               "templates": [ { "key": "1:9:0:0", "type": 9, "typeName": "face" } ] } ],
  "templates": [ { "key": "1:9:0:0", "pin": "1", "type": 9, "typeName": "face", "hash": "34f2cff1aa", "valid": true, "duress": false,
                  "version": "36.1", "format": "0", "wireFormat": "biodata", "data": "<base64 template>" } ],
  "summary": { "users": 1, "administrators": 0, "faces": 1, "fingerprints": 0, "templates": 1 } }
```
- **Exactly what the device returned.** The answer contains only users and templates the device reported during this sync, so something deleted on the device
  is not listed even if the receiver still has an old saved copy. `GET .../biodata` is that saved copy.
- **Status:** `200` when the device answered; `202` with `"complete": false` if it did not in time (switched off, or slow). The commands stay queued; read the result later with `GET .../biodata`.
- **A refused part** (for example the device does not support the fingerprint query, `-1004`) comes back as a `warnings` entry, and the rest is still returned.
- **Biodata is sensitive.** `includeData` is on by default because that is what the call is for; pass `"includeData": false` for metadata (key, type, hash). Passwords and raw device lines are never returned.
- **Fingerprints** (`types: [1]`) come in two shapes depending on the device's age, and both are returned the same way (`typeName: "fingerprint"`, key `pin:1:<finger 0-9>:<index>`):
  newer devices use `BIODATA` lines (`wireFormat: "biodata"`, with a `version` such as `10.0`); older devices use `FP PIN= FID= Size= Valid= TMP=` lines (`wireFormat: "fp"`, `version: null`).
  Neither is verified on a real fingerprint device: the AiFace Mars has no reader.
- **Side effects:** the users and templates found are also saved, and with the relay on, anything another device lacks is copied to it, exactly as when an enrollment is noticed.
  With a webhook on, each of the sync's commands also produces a `command.completed` event. Fingerprints are untested: the AiFace Mars has no fingerprint reader.

**`reference`:** every call that queues a command (add, update, delete, template download) accepts an optional `reference`: your own id for the
request, 1 to 64 printable characters (body field, or `?reference=` on DELETE). It is stored with the command, returned by
`GET /api/commands/...` and included in the `command.completed` webhook, so you can match the result to your request. If an identical command is still in
flight the call answers `already-queued` and the new reference is not attached.

**Webhook helpers:** `POST /api/webhook/test` queues a `webhook.test` event; `GET /api/webhook/events?status=dead|pending&limit=` lists events waiting or given up on.
Both answer `409` unless `WEBHOOK_URL` and `WEBHOOK_SECRET` are set. See [webhooks.md](webhooks.md).

**Card numbers.** Every read (users, sync, stored copy) shows only `cardSet` (yes or no) unless you pass `includeCard` (`?includeCard=1`, or `"includeCard": true` for sync),
which adds `"card": "<number>"` (or `null`). A card number can be cloned like a key: ask for it only when you need it, and keep the API on https. The database has the number too
(see the read-only roles). Cards you set with `POST` / `PUT` are sent to the device.

Rules: pin 1 to 9 digits; name up to 17 characters with no tab, line break or `=`; card digits only; API-created users are always normal users
(privilege 0). Templates downloaded from a device are stored by the receiver automatically as they arrive.

## Changing a user's ID
Punches already recorded keep the old ID (nothing in the history is rewritten); new punches arrive under the new one. The webhook event `user.id_changed` (`{oldPin, newPin, oldIdRemoved, devices}`) tells the HRMS to link the two. It is sent when the request is accepted: confirm each device's result with `command.completed` or `GET /api/commands/{serial}/{id}`. Safest order: call without `deleteOld`, check the commands are `done`, then `DELETE` the old ID. The ID must be 1-14 letters or digits, and `001` and `1` are different IDs.

## Delete and the relay
The relay copies users between devices, so a plain delete on one device would be copied back. A delete therefore leaves a
24-hour marker: the relay and uploads ignore that PIN until it expires or the user is added again through `POST /api/users`.
The receiver's own saved copy of that user (and their templates) on the targeted devices is removed at the same time.

## Examples
```
curl -u api:$API_PASSWORD -X POST localhost:8082/api/users -H 'Content-Type: application/json' -d '{"pin":"7","name":"A Person"}'
curl -u api:$API_PASSWORD -X PUT  localhost:8082/api/users/7 -H 'Content-Type: application/json' -d '{"name":"A. Person"}'
curl -u api:$API_PASSWORD -X DELETE localhost:8082/api/users/7
curl -u api:$API_PASSWORD localhost:8082/api/commands/TBS2262800817/42
curl -u api:$API_PASSWORD -X POST localhost:8082/api/devices/TBS2262800817/templates/download -H 'Content-Type: application/json' -d '{"types":[9,1]}'
```

## Limits
- A delete reaches a device only while the device is connected and polling. If it is off, the command waits in the queue.
- Fingerprint download (`types:[1]`) is untested: the AiFace Mars has no fingerprint reader. Face (`9`) is tested on real devices.
- A command the device **refused** (a `failed` result with a return code, for example `-1004`) is not retried: it needs a person to look at it.
- A command the device took but **never answered** (it lost power or network, or the reply was lost) is handed out again after
  `COMMAND_TIMEOUT_SECONDS` (default 300). After `COMMAND_MAX_ATTEMPTS` (default 3) unanswered deliveries it is marked `failed` with
  `returnCode: null`, its in-flight lock is released (an identical call is queued again instead of answering `already-queued`), and
  `command.completed` is sent. Every command this receiver sends is safe to run twice. A device that is off is not counted against:
  the check runs when the device polls. An answer that arrives after giving up still records the real result.

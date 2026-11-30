-- essl_attendance: webhook outbox (events waiting to be delivered to the HRMS) and the caller's reference on a command.
-- Additive and idempotent; run after 003.
--   psql "host=<aurora-endpoint> user=<admin> dbname=essl_attendance" -f db/004_webhook.sql
BEGIN;
ALTER TABLE attendance.command_queue ADD COLUMN IF NOT EXISTS reference text;

CREATE TABLE IF NOT EXISTS attendance.webhook_events (
    id               text        PRIMARY KEY,
    type             text        NOT NULL,
    body             text        NOT NULL,                       -- the JSON sent to the HRMS
    status           text        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'dead')),
    attempts         integer     NOT NULL DEFAULT 0,
    next_attempt_at  timestamptz NOT NULL DEFAULT now(),         -- also used as a short lease while a delivery is in progress
    last_error       text,
    created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS webhook_events_due ON attendance.webhook_events (next_attempt_at) WHERE status = 'pending';
-- delivered events are deleted; 'dead' ones stay until you remove them. Not granted to essl_hrms_reader.
COMMIT;

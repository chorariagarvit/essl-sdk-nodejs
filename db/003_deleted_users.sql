-- essl_attendance: short-lived markers for users that were just deleted through the API, so the relay does not copy
-- them back from another device before that device has processed its own delete. Additive and idempotent; run after 002.
--   psql "host=<aurora-endpoint> user=<admin> dbname=essl_attendance" -f db/003_deleted_users.sql
BEGIN;
CREATE TABLE IF NOT EXISTS attendance.deleted_users (
    user_pin    text        PRIMARY KEY,
    deleted_at  timestamptz NOT NULL DEFAULT now(),
    expires_at  timestamptz NOT NULL
);
-- not granted to essl_hrms_reader: the HRMS does not need it
COMMIT;

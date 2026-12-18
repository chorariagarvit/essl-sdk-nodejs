-- essl_attendance: count of unanswered deliveries on each command (re-send, then give up; see COMMAND_TIMEOUT_SECONDS).
-- Additive and idempotent; run after 004. (Running db/schema/postgres.sql again does the same.)
--   psql "host=<aurora-endpoint> user=<admin> dbname=essl_attendance" -f db/005_command_unanswered.sql
ALTER TABLE attendance.command_queue ADD COLUMN IF NOT EXISTS unanswered integer NOT NULL DEFAULT 0;

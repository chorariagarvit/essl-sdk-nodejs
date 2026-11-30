-- essl_attendance: the relay re-sends a user/template to another device exactly as the first device reported it,
-- so keep that original line. Additive and idempotent; run after 001 (connect to essl_attendance).
--   psql "host=<aurora-endpoint> user=<admin> dbname=essl_attendance" -f db/002_add_raw_lines.sql
BEGIN;
ALTER TABLE attendance.device_users   ADD COLUMN IF NOT EXISTS raw_line text;
ALTER TABLE biometric.face_templates  ADD COLUMN IF NOT EXISTS raw_line text;

-- The HRMS role must never see raw_line (it can contain a device password): take back the whole-table grant, give back the safe columns.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'essl_hrms_reader') THEN
        REVOKE SELECT ON attendance.device_users FROM essl_hrms_reader;
        GRANT SELECT (serial_number, user_pin, name, privilege, card_number, group_no, updated_at) ON attendance.device_users TO essl_hrms_reader;
    END IF;
END
$$;
COMMIT;

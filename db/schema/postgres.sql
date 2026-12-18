-- essl_attendance: the complete, current schema for the eSSL push receiver (STORAGE=postgres). Amazon Aurora PostgreSQL / PostgreSQL 13+.
-- One file, safe to run more than once (everything is guarded). For a NEW install run only this file.
--
-- Run with psql, connected to any existing database (e.g. "postgres") as a user with CREATEDB:
--   psql "host=<aurora-endpoint> user=<admin> dbname=postgres" -f db/schema/postgres.sql
--
-- An install made earlier with db/001..003 is brought up to date by running db/002, db/003 and db/004 (each is additive and re-runnable).
-- Both routes end in exactly the same structure.
--
-- CREATE DATABASE cannot run inside a transaction or DO block, so the "only if it does not
-- exist" check is done with psql's \gexec. This file therefore needs psql (not a GUI client).

-- 1) Create the database only if it does not exist yet -----------------------------------
SELECT 'CREATE DATABASE essl_attendance ENCODING ''UTF8'''
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'essl_attendance')
\gexec

-- 2) Everything below runs inside the new (or existing) database -------------------------
\connect essl_attendance

SET client_min_messages = warning;
BEGIN;

CREATE SCHEMA IF NOT EXISTS attendance;   -- punches, devices, users, command queue, HRMS views
CREATE SCHEMA IF NOT EXISTS biometric;    -- face templates: keep apart, do NOT share with the HRMS

-- Devices ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS attendance.devices (
    serial_number  text        PRIMARY KEY,                         -- e.g. TBS2262800817
    name           text,
    direction      text        NOT NULL DEFAULT 'UNKNOWN'
                               CHECK (direction IN ('IN', 'OUT', 'UNKNOWN')),
    ip_address     inet,
    model          text,                                            -- e.g. ZAM230-NF50VA
    firmware       text,                                            -- e.g. Ver1.3.9
    user_count     integer,
    log_count      integer,
    last_seen_at   timestamptz,
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now()
);

-- Punches (one row per accepted verification) --------------------------------------------
-- Device timestamps are local time with no zone on the wire (DEVICE_UTC_OFFSET, default +05:30 IST); stored as timestamptz (UTC).
CREATE TABLE IF NOT EXISTS attendance.punches (
    id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, -- monotonic: use as a sync cursor
    serial_number  text        NOT NULL REFERENCES attendance.devices (serial_number),
    user_pin       text        NOT NULL,                            -- device user ID (1-9 digits)
    punched_at     timestamptz NOT NULL,
    direction      text        NOT NULL DEFAULT 'UNKNOWN'
                               CHECK (direction IN ('IN', 'OUT', 'UNKNOWN')),
    state_code     smallint,                                        -- SDK: 0 Check-In, 1 Check-Out
    state          text,                                            -- 'Check-In' / 'Check-Out'
    verify_method  text,                                            -- face / card / password / fingerprint
    verify_code    smallint,                                        -- raw device code (15 face, 4 card)
    device_status  smallint,                                        -- raw status sent by the device (0 / 255)
    workcode       text,
    received_at    timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT punches_unique UNIQUE (serial_number, user_pin, punched_at)  -- makes re-sends harmless
);
CREATE INDEX IF NOT EXISTS punches_punched_at_idx ON attendance.punches (punched_at);
CREATE INDEX IF NOT EXISTS punches_user_time_idx  ON attendance.punches (user_pin, punched_at);

-- Users as held by each device ----------------------------------------------------------
CREATE TABLE IF NOT EXISTS attendance.device_users (
    serial_number  text        NOT NULL REFERENCES attendance.devices (serial_number),
    user_pin       text        NOT NULL,
    name           text,                                            -- device limit: 17 characters
    privilege      smallint    NOT NULL DEFAULT 0,
    card_number    text,
    group_no       smallint    NOT NULL DEFAULT 1,
    updated_at     timestamptz NOT NULL DEFAULT now(),
    raw_line       text,                                            -- as the device reported it (can hold a device password): NOT readable by the HRMS role
    PRIMARY KEY (serial_number, user_pin)
);

-- Command queue: what the receiver sends to a device when it polls /iclock/getrequest -----
CREATE TABLE IF NOT EXISTS attendance.command_queue (
    id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, -- this is the device-side command ID (C:<id>)
    serial_number  text        NOT NULL REFERENCES attendance.devices (serial_number),
    command        text        NOT NULL,
    dedupe_key     text,                                            -- e.g. user:5 / bio:4:9:0:0
    source         text        NOT NULL DEFAULT 'manual',           -- manual / relay
    status         text        NOT NULL DEFAULT 'pending'
                               CHECK (status IN ('pending', 'sent', 'done', 'failed')),
    return_code    integer,                                         -- 0 = ok, -1004 = unsupported; NULL on a failed command = the device never answered
    unanswered     integer     NOT NULL DEFAULT 0,                  -- times it was handed out with no answer (re-sent until COMMAND_MAX_ATTEMPTS)
    queued_at      timestamptz NOT NULL DEFAULT now(),
    sent_at        timestamptz,
    done_at        timestamptz,
    reference      text                                             -- the caller's own id for the request (returned in the status call and the webhook)
);
-- (an install made before this column existed gets it when this file is run again)
ALTER TABLE attendance.command_queue ADD COLUMN IF NOT EXISTS unanswered integer NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS command_queue_poll_idx ON attendance.command_queue (serial_number, status);
-- Never queue the same thing twice while it is still in flight:
CREATE UNIQUE INDEX IF NOT EXISTS command_queue_inflight_uq
    ON attendance.command_queue (serial_number, dedupe_key)
    WHERE dedupe_key IS NOT NULL AND status IN ('pending', 'sent');

-- Face templates (biometric data: personal and sensitive) ---------------------------------
CREATE TABLE IF NOT EXISTS biometric.face_templates (
    serial_number  text        NOT NULL REFERENCES attendance.devices (serial_number),
    user_pin       text        NOT NULL,
    bio_type       smallint    NOT NULL,                            -- 9 = visible-light face
    bio_no         smallint    NOT NULL DEFAULT 0,
    bio_index      smallint    NOT NULL DEFAULT 0,
    valid          boolean     NOT NULL DEFAULT true,
    major_version  integer,
    minor_version  integer,
    template       text        NOT NULL,                            -- base64, as sent by the device
    template_hash  text        NOT NULL,                            -- short hash, to compare devices
    updated_at     timestamptz NOT NULL DEFAULT now(),
    raw_line       text,                                            -- the template line exactly as the device sent it (the relay resends it)
    PRIMARY KEY (serial_number, user_pin, bio_type, bio_no, bio_index)
);

-- Users removed through the API: a short-lived marker so the relay does not copy them back -------
CREATE TABLE IF NOT EXISTS attendance.deleted_users (
    user_pin    text        PRIMARY KEY,
    deleted_at  timestamptz NOT NULL DEFAULT now(),
    expires_at  timestamptz NOT NULL
);

-- Webhook outbox: events waiting to be delivered to the HRMS (delivered ones are deleted) -------
CREATE TABLE IF NOT EXISTS attendance.webhook_events (
    id               text        PRIMARY KEY,
    type             text        NOT NULL,
    body             text        NOT NULL,                          -- the JSON sent to the HRMS
    status           text        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'dead')),
    attempts         integer     NOT NULL DEFAULT 0,
    next_attempt_at  timestamptz NOT NULL DEFAULT now(),            -- also a short lease while a delivery is in progress
    last_error       text,
    created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS webhook_events_due ON attendance.webhook_events (next_attempt_at) WHERE status = 'pending';

-- Views for the HRMS (read-only, no biometric data) -------------------------------------
-- The zone below ('Asia/Kolkata') must match the receiver's DEVICE_UTC_OFFSET (default +05:30). If the devices run in another zone,
-- change it in both views to that zone's name (e.g. 'Asia/Dubai'). The *_ist column names are kept as they are, so HRMS queries keep working.
CREATE OR REPLACE VIEW attendance.v_punches AS
SELECT p.id,
       p.user_pin                                  AS employee_code,
       p.punched_at,
       (p.punched_at AT TIME ZONE 'Asia/Kolkata')  AS punched_at_ist,
       p.direction,
       p.state,
       p.verify_method,
       p.serial_number,
       COALESCE(d.name, d.serial_number)           AS device_name
FROM attendance.punches p
JOIN attendance.devices d USING (serial_number);

-- First IN and last OUT per employee per local calendar day (simple daily summary).
CREATE OR REPLACE VIEW attendance.v_daily_attendance AS
SELECT p.user_pin                                              AS employee_code,
       (p.punched_at AT TIME ZONE 'Asia/Kolkata')::date        AS work_date,
       min(p.punched_at) FILTER (WHERE p.direction = 'IN')     AS first_in,
       max(p.punched_at) FILTER (WHERE p.direction = 'OUT')    AS last_out,
       count(*)                                                AS punch_count
FROM attendance.punches p
GROUP BY p.user_pin, (p.punched_at AT TIME ZONE 'Asia/Kolkata')::date;

-- Read-only role for the HRMS: can read punches/devices/users and the views, never biometric --
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'essl_hrms_reader') THEN
        CREATE ROLE essl_hrms_reader NOLOGIN;   -- grant it to the HRMS login role, no password here
    END IF;
END
$$;

DO $$
BEGIN
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO essl_hrms_reader', current_database());
END
$$;
GRANT USAGE ON SCHEMA attendance TO essl_hrms_reader;
GRANT SELECT ON attendance.v_punches, attendance.v_daily_attendance,
               attendance.punches, attendance.devices
      TO essl_hrms_reader;
-- device_users: every column EXCEPT raw_line, which holds what the device reported, including a device password.
-- Not granted: biometric.*, command_queue, deleted_users, webhook_events.
GRANT SELECT (serial_number, user_pin, name, privilege, card_number, group_no, updated_at) ON attendance.device_users TO essl_hrms_reader;
REVOKE ALL ON SCHEMA biometric FROM essl_hrms_reader;

COMMIT;

-- To give the HRMS login read access:   GRANT essl_hrms_reader TO <hrms_login_role>;

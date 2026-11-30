-- essl_attendance: storage for the eSSL AiFace Mars push receiver, shared with the HRMS app.
-- Target: Amazon Aurora PostgreSQL. Safe to run more than once (everything is guarded).
--
-- Run with psql, connected to any existing database (e.g. "postgres") as a user with CREATEDB:
--   psql "host=<aurora-endpoint> user=<admin> dbname=postgres" -f db/001_create_essl_attendance.sql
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
-- Device timestamps are local IST (+05:30) with no zone on the wire; stored as timestamptz.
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
    return_code    integer,                                         -- 0 = ok, -1004 = unsupported
    queued_at      timestamptz NOT NULL DEFAULT now(),
    sent_at        timestamptz,
    done_at        timestamptz
);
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
    PRIMARY KEY (serial_number, user_pin, bio_type, bio_no, bio_index)
);

-- Views for the HRMS (read-only, no biometric data) -------------------------------------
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

-- First IN and last OUT per employee per IST calendar day (simple daily summary).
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
-- device_users: every column except raw_line (added by 002), which holds what the device reported, including a device password
GRANT SELECT (serial_number, user_pin, name, privilege, card_number, group_no, updated_at) ON attendance.device_users TO essl_hrms_reader;
REVOKE ALL ON SCHEMA biometric FROM essl_hrms_reader;

COMMIT;

-- To give the HRMS login read access:   GRANT essl_hrms_reader TO <hrms_login_role>;

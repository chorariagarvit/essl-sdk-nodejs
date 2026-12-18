-- essl_attendance for MySQL 8 / Amazon Aurora MySQL 3. Safe to run more than once.
--   mysql -h <endpoint> -u <admin> -p < db/schema/mysql.sql
-- Creates the database only if it does not exist, then every table, two views for the HRMS and a read-only role.
-- All times are stored in UTC (DATETIME(3)); the views add the IST columns. Serial numbers and user IDs use a binary ASCII
-- collation so they compare exactly like the other backends.

CREATE DATABASE IF NOT EXISTS essl_attendance CHARACTER SET utf8mb4;
USE essl_attendance;

CREATE TABLE IF NOT EXISTS devices (
    serial_number  VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    name           VARCHAR(60)  NULL,
    direction      ENUM('IN','OUT','UNKNOWN') NOT NULL DEFAULT 'UNKNOWN',
    ip_address     VARCHAR(45)  NULL,
    model          VARCHAR(60)  NULL,
    firmware       VARCHAR(40)  NULL,
    user_count     INT NULL,
    log_count      INT NULL,
    last_seen_at   DATETIME(3)  NULL,
    created_at     DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at     DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    PRIMARY KEY (serial_number)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS punches (
    id             BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    serial_number  VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    user_pin       VARCHAR(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    punched_at     DATETIME(3) NOT NULL,                               -- UTC
    direction      ENUM('IN','OUT','UNKNOWN') NOT NULL DEFAULT 'UNKNOWN',
    state_code     SMALLINT NULL,                                      -- 0 Check-In, 1 Check-Out
    state          VARCHAR(20) NULL,
    verify_method  VARCHAR(20) NULL,
    verify_code    SMALLINT NULL,
    device_status  SMALLINT NULL,
    workcode       VARCHAR(20) NULL,
    received_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    UNIQUE KEY punches_unique (serial_number, user_pin, punched_at),   -- makes re-sends harmless
    KEY punches_punched_at_idx (punched_at),
    KEY punches_user_time_idx (user_pin, punched_at),
    CONSTRAINT fk_punches_device FOREIGN KEY (serial_number) REFERENCES devices (serial_number)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS device_users (
    serial_number  VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    user_pin       VARCHAR(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    name           VARCHAR(60) NULL,
    privilege      SMALLINT NOT NULL DEFAULT 0,
    card_number    VARCHAR(24) NULL,
    group_no       SMALLINT NOT NULL DEFAULT 1,
    raw_line       TEXT NULL,                                          -- as the device reported it (may hold a device password)
    updated_at     DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    PRIMARY KEY (serial_number, user_pin),
    CONSTRAINT fk_users_device FOREIGN KEY (serial_number) REFERENCES devices (serial_number)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Face templates: biometric personal data. Do not grant this table to the HRMS.
CREATE TABLE IF NOT EXISTS face_templates (
    serial_number  VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    user_pin       VARCHAR(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    bio_type       SMALLINT NOT NULL,                                  -- 9 = visible-light face
    bio_no         SMALLINT NOT NULL DEFAULT 0,
    bio_index      SMALLINT NOT NULL DEFAULT 0,
    valid          TINYINT(1) NOT NULL DEFAULT 1,
    major_version  INT NULL,
    minor_version  INT NULL,
    template       MEDIUMTEXT NOT NULL,                                -- base64, as sent by the device
    template_hash  VARCHAR(16) NOT NULL,
    raw_line       MEDIUMTEXT NULL,
    updated_at     DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    PRIMARY KEY (serial_number, user_pin, bio_type, bio_no, bio_index),
    CONSTRAINT fk_templates_device FOREIGN KEY (serial_number) REFERENCES devices (serial_number)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS command_queue (
    id             BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,            -- also the device-side command id (C:<id>)
    serial_number  VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    command        TEXT NOT NULL,
    dedupe_key     VARCHAR(190) NULL,
    open_key       VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,   -- set only while pending/sent: the unique index is the in-flight lock
    source         VARCHAR(20) NOT NULL DEFAULT 'manual',
    reference      VARCHAR(64) NULL,
    status         ENUM('pending','sent','done','failed') NOT NULL DEFAULT 'pending',
    return_code    INT NULL,                       -- NULL on a failed command = the device never answered
    unanswered     INT NOT NULL DEFAULT 0,         -- times it was handed out with no answer (re-sent until COMMAND_MAX_ATTEMPTS)
    queued_at      DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    sent_at        DATETIME(3) NULL,
    done_at        DATETIME(3) NULL,
    PRIMARY KEY (id),
    UNIQUE KEY command_queue_inflight (open_key),
    KEY command_queue_poll_idx (serial_number, status, id),
    CONSTRAINT fk_queue_device FOREIGN KEY (serial_number) REFERENCES devices (serial_number)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
-- An install made before the unanswered column existed gets it when this file is run again (MySQL 8 has no ADD COLUMN IF NOT EXISTS).
SET @have_unanswered := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'command_queue' AND COLUMN_NAME = 'unanswered');
SET @add_unanswered := IF(@have_unanswered = 0, 'ALTER TABLE command_queue ADD COLUMN unanswered INT NOT NULL DEFAULT 0 AFTER return_code', 'DO 0');
PREPARE add_unanswered FROM @add_unanswered; EXECUTE add_unanswered; DEALLOCATE PREPARE add_unanswered;

CREATE TABLE IF NOT EXISTS deleted_users (
    user_pin    VARCHAR(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    deleted_at  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    expires_at  DATETIME(3) NOT NULL,
    PRIMARY KEY (user_pin)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS webhook_events (
    id               VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    type             VARCHAR(40) NOT NULL,
    body             MEDIUMTEXT NOT NULL,
    status           ENUM('pending','dead') NOT NULL DEFAULT 'pending',
    attempts         INT NOT NULL DEFAULT 0,
    next_attempt_at  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    last_error       TEXT NULL,
    created_at       DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    KEY webhook_events_due (status, next_attempt_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Views for the HRMS: no biometric data, no passwords.
-- '+05:30' below (4 places) must match the receiver's DEVICE_UTC_OFFSET. If the devices run in another zone, change all four.
-- The *_ist column names are kept as they are, so HRMS queries keep working.
CREATE OR REPLACE VIEW v_punches AS
SELECT p.id, p.user_pin AS employee_code, p.punched_at,
       CONVERT_TZ(p.punched_at, '+00:00', '+05:30') AS punched_at_ist,
       p.direction, p.state, p.verify_method, p.serial_number,
       COALESCE(d.name, d.serial_number) AS device_name
FROM punches p JOIN devices d ON d.serial_number = p.serial_number;

CREATE OR REPLACE VIEW v_daily_attendance AS
SELECT user_pin AS employee_code,
       DATE(CONVERT_TZ(punched_at, '+00:00', '+05:30')) AS work_date,
       MIN(CASE WHEN direction = 'IN'  THEN punched_at END) AS first_in,
       MAX(CASE WHEN direction = 'OUT' THEN punched_at END) AS last_out,
       COUNT(*) AS punch_count
FROM punches GROUP BY user_pin, DATE(CONVERT_TZ(punched_at, '+00:00', '+05:30'));

-- Read-only role for the HRMS: punches, devices, users and the views. Never templates, the queue or the webhook outbox.
-- Grant it to the HRMS login:  GRANT essl_hrms_reader TO 'hrms'@'%';   (then SET DEFAULT ROLE ... or have it SET ROLE)
CREATE ROLE IF NOT EXISTS essl_hrms_reader;
GRANT SELECT ON essl_attendance.v_punches          TO essl_hrms_reader;
GRANT SELECT ON essl_attendance.v_daily_attendance TO essl_hrms_reader;
GRANT SELECT ON essl_attendance.punches            TO essl_hrms_reader;
GRANT SELECT ON essl_attendance.devices            TO essl_hrms_reader;
-- device_users: every column EXCEPT raw_line, which holds what the device reported, including a device password
GRANT SELECT (serial_number, user_pin, name, privilege, card_number, group_no, updated_at) ON essl_attendance.device_users TO essl_hrms_reader;

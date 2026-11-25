-- Grants for the login roles. Requires plop_app and plop_reader to exist
-- (scripts/db/setup.sql, since roles are server-wide).
--
-- plop_app:    the server: reads and writes every table except the migration records.
-- plop_reader: read-only access, including tables added later.

-- +goose Up
REVOKE ALL ON SCHEMA plop FROM PUBLIC;
GRANT USAGE ON SCHEMA plop TO plop_app, plop_reader;

GRANT SELECT, INSERT, UPDATE, DELETE ON
    plop.users, plop.sessions, plop.payloads, plop.desktops, plop.pairing_codes
    TO plop_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA plop
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO plop_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA plop
    GRANT USAGE, SELECT ON SEQUENCES TO plop_app;

GRANT SELECT ON ALL TABLES IN SCHEMA plop TO plop_reader;
ALTER DEFAULT PRIVILEGES IN SCHEMA plop
    GRANT SELECT ON TABLES TO plop_reader;

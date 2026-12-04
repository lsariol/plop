-- Plop's roles, database and access, run by a superuser; safe to run again.
--
--   psql -U postgres -f scripts/db/setup.sql \
--        -v migrator_password=... -v app_password=... -v reader_password=...
--
-- Passwords are needed only for roles that don't exist yet. Use letters and digits:
-- they go into connection strings. An existing plop schema and its tables are
-- handed to plop_owner, so a database set up with a single login role can move over.

\set ON_ERROR_STOP on
SET client_min_messages = warning;

SELECT NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'plop_owner')    AS need_owner,
       NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'plop_migrator') AS need_migrator,
       NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'plop_app')      AS need_app,
       NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'plop_reader')   AS need_reader,
       NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'plop_db')    AS need_db,
       current_setting('is_superuser') = 'on' AS is_superuser
\gset

-- 1. Preconditions, before anything changes.

\if :is_superuser
\else
DO $$ BEGIN RAISE EXCEPTION 'Run this as a superuser (psql -U postgres, or your superuser).'; END $$;
\endif

\if :need_migrator
\if :{?migrator_password}
\else
DO $$ BEGIN RAISE EXCEPTION 'plop_migrator doesn''t exist: pass its password with -v migrator_password=... Nothing was changed.'; END $$;
\endif
\endif

\if :need_app
\if :{?app_password}
\else
DO $$ BEGIN RAISE EXCEPTION 'plop_app doesn''t exist: pass its password with -v app_password=... Nothing was changed.'; END $$;
\endif
\endif

\if :need_reader
\if :{?reader_password}
\else
DO $$ BEGIN RAISE EXCEPTION 'plop_reader doesn''t exist: pass its password with -v reader_password=... Nothing was changed.'; END $$;
\endif
\endif

-- 2. Roles.

\if :need_owner
\echo 'Creating plop_owner'
CREATE ROLE plop_owner NOLOGIN;
\else
-- Nothing logs in as the owner; its old password (if any) goes too.
ALTER ROLE plop_owner NOLOGIN PASSWORD NULL;
\endif

\if :need_migrator
\echo 'Creating plop_migrator'
CREATE ROLE plop_migrator LOGIN PASSWORD :'migrator_password';
\else
ALTER ROLE plop_migrator LOGIN;
\endif

\if :need_app
\echo 'Creating plop_app'
CREATE ROLE plop_app LOGIN PASSWORD :'app_password';
\else
ALTER ROLE plop_app LOGIN;
\endif

\if :need_reader
\echo 'Creating plop_reader'
CREATE ROLE plop_reader LOGIN PASSWORD :'reader_password';
\else
ALTER ROLE plop_reader LOGIN;
\endif

-- The migrator acts as the owner, so what the migrations create belongs to plop_owner.
GRANT plop_owner TO plop_migrator;
ALTER ROLE plop_migrator SET role = 'plop_owner';

-- 3. The database.

\if :need_db
\echo 'Creating plop_db'
CREATE DATABASE plop_db OWNER plop_owner;
\else
ALTER DATABASE plop_db OWNER TO plop_owner;
\endif

REVOKE ALL ON DATABASE plop_db FROM PUBLIC;
GRANT CONNECT ON DATABASE plop_db TO plop_migrator, plop_app, plop_reader;

-- 4. Inside the database: the schema and its tables belong to the owner, and nobody
--    else may create in public. Sequences tied to a table move with it.

\connect plop_db
DO $$
DECLARE
  t record;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'plop') THEN
    ALTER SCHEMA plop OWNER TO plop_owner;
    FOR t IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'plop' AND c.relkind IN ('r', 'p') LOOP
      EXECUTE format('ALTER TABLE plop.%I OWNER TO plop_owner', t.relname);
    END LOOP;
    -- The running release keeps working until the next one's migrations take over.
    GRANT USAGE ON SCHEMA plop TO plop_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA plop TO plop_app;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA plop TO plop_app;
  END IF;
END $$;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

\echo
\echo 'Done. Check: every row below matches its "want".'
\echo
SELECT c.relname AS plop_table, pg_get_userbyid(c.relowner) AS owner, 'plop_owner' AS want
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'plop' AND c.relkind IN ('r', 'p')
 ORDER BY c.relname;
\connect postgres
SELECT r.rolname AS role, r.rolcanlogin AS can_login,
       coalesce((SELECT string_agg(b.rolname, ', ') FROM pg_auth_members m JOIN pg_roles b ON b.oid = m.roleid
                  WHERE m.member = r.oid), '') AS member_of,
       coalesce(array_to_string(r.rolconfig, '; '), '') AS settings,
       CASE r.rolname
         WHEN 'plop_owner'    THEN 'NOLOGIN'
         WHEN 'plop_migrator' THEN 'LOGIN, member of plop_owner, role=plop_owner'
         ELSE 'LOGIN'
       END AS want
  FROM pg_roles r
 WHERE r.rolname IN ('plop_owner', 'plop_migrator', 'plop_app', 'plop_reader')
 ORDER BY r.rolname;
SELECT datname AS database, pg_get_userbyid(datdba) AS owner, array_to_string(datacl, ' ') AS access,
       'owner plop_owner; c (connect) for migrator, app, reader' AS want
  FROM pg_database WHERE datname = 'plop_db';

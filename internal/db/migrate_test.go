package db

import (
	"context"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
)

// freshSchema drops the plop schema in the test database and creates the login roles.
func freshSchema(t *testing.T) (*pgxpool.Pool, string) {
	t.Helper()
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("TEST_DATABASE_URL not set — skipping database tests")
	}
	ctx := context.Background()
	pool, err := New(ctx, dsn)
	if err != nil {
		t.Fatalf("connect test db: %v", err)
	}
	t.Cleanup(pool.Close)
	if _, err := pool.Exec(ctx, `DROP SCHEMA IF EXISTS plop CASCADE`); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `DO $$ BEGIN
		IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'plop_app') THEN CREATE ROLE plop_app; END IF;
		IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'plop_reader') THEN CREATE ROLE plop_reader; END IF;
	END $$`); err != nil {
		t.Fatal(err)
	}
	return pool, dsn
}

func appliedVersions(t *testing.T, pool *pgxpool.Pool) []int64 {
	t.Helper()
	rows, err := pool.Query(context.Background(),
		`SELECT version_id FROM plop.goose_db_version WHERE is_applied ORDER BY version_id`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []int64
	for rows.Next() {
		var v int64
		if err := rows.Scan(&v); err != nil {
			t.Fatal(err)
		}
		out = append(out, v)
	}
	return out
}

// allVersions is every migration this build has, after goose's version 0.
func allVersions(t *testing.T) string {
	t.Helper()
	names, err := fs.Glob(migrationsFS, "migrations/*.sql")
	if err != nil {
		t.Fatal(err)
	}
	versions := []int64{0}
	for i := range names {
		versions = append(versions, int64(i+1))
	}
	return fmt.Sprint(versions)
}

func TestMigrateFreshDatabase(t *testing.T) {
	pool, dsn := freshSchema(t)
	if err := Migrate(context.Background(), dsn, slog.Default()); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	if got, want := fmt.Sprint(appliedVersions(t, pool)), allVersions(t); got != want {
		t.Errorf("applied versions = %s, want %s", got, want)
	}
}

// A database from the old runner keeps its data: its four migrations are adopted and only new ones run.
func TestMigrateAdoptsOldRunnerRecords(t *testing.T) {
	pool, dsn := freshSchema(t)
	ctx := context.Background()

	if _, err := pool.Exec(ctx, `CREATE SCHEMA plop;
		CREATE TABLE plop.schema_migrations (filename TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`); err != nil {
		t.Fatal(err)
	}
	old := []string{"001_create_users.sql", "002_create_sessions.sql", "003_create_payloads.sql", "004_add_desktop_pairing.sql"}
	for i, name := range old {
		sql, err := fs.ReadFile(migrationsFS, fmt.Sprintf("migrations/0000%d%s", i+1, name[3:]))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, string(sql)); err != nil {
			t.Fatalf("old migration %s: %v", name, err)
		}
		if _, err := pool.Exec(ctx, `INSERT INTO plop.schema_migrations (filename) VALUES ($1)`, name); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := pool.Exec(ctx, `INSERT INTO plop.users (username, password_hash) VALUES ('kept', 'x')`); err != nil {
		t.Fatal(err)
	}

	for run := 1; run <= 2; run++ {
		if err := Migrate(ctx, dsn, slog.Default()); err != nil {
			t.Fatalf("migrate (run %d): %v", run, err)
		}
	}

	if got, want := fmt.Sprint(appliedVersions(t, pool)), allVersions(t); got != want {
		t.Errorf("applied versions = %s, want %s", got, want)
	}
	var users int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM plop.users`).Scan(&users); err != nil || users != 1 {
		t.Errorf("users = %d, %v; existing data must survive", users, err)
	}
	var canWrite bool
	if err := pool.QueryRow(ctx, `SELECT has_table_privilege('plop_app', 'plop.payloads', 'INSERT')`).Scan(&canWrite); err != nil || !canWrite {
		t.Errorf("plop_app can't write payloads (%v): the grants migration didn't run", err)
	}
	var legacyKept bool
	if err := pool.QueryRow(ctx, `SELECT to_regclass('plop.schema_migrations') IS NOT NULL`).Scan(&legacyKept); err != nil || !legacyKept {
		t.Error("plop.schema_migrations was removed; an older release still reads it after a rollback")
	}
}

// Raw tokens written by an earlier release are replaced by their hashes, and that release can still add rows.
func TestMigrationClearsRawTokens(t *testing.T) {
	pool, dsn := freshSchema(t)
	ctx := context.Background()
	if err := Migrate(ctx, dsn, slog.Default()); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO plop.users (username, password_hash) VALUES ('kept', 'x');
		INSERT INTO plop.sessions (token, token_hash, username, expires_at) VALUES
			('raw-a', encode(sha256('raw-a'), 'hex'), 'kept', now() + interval '1 day'),
			('raw-b', NULL, 'kept', now() + interval '1 day');
		INSERT INTO plop.desktops (id, user_id, name, token, token_hash) VALUES
			('d', 'kept', 'pc', 'raw-c', encode(sha256('raw-c'), 'hex'))`); err != nil {
		t.Fatal(err)
	}
	sql, err := fs.ReadFile(migrationsFS, "migrations/00010_clear_raw_tokens.sql")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, string(sql)); err != nil {
		t.Fatal(err)
	}
	var right int
	if err := pool.QueryRow(ctx, `
		SELECT count(*) FROM (SELECT token, token_hash FROM plop.sessions UNION ALL SELECT token, token_hash FROM plop.desktops) t
		 WHERE token = token_hash
		   AND token_hash IN (SELECT encode(sha256(convert_to(raw, 'UTF8')), 'hex') FROM unnest(ARRAY['raw-a', 'raw-b', 'raw-c']) raw)`,
	).Scan(&right); err != nil || right != 3 {
		t.Errorf("%d of 3 tokens are kept only as their hash (%v)", right, err)
	}
}

func TestMigrationsGrantEveryTable(t *testing.T) {
	pool, dsn := freshSchema(t)
	ctx := context.Background()
	if err := Migrate(ctx, dsn, slog.Default()); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	var missing []string
	if err := pool.QueryRow(ctx, `
		SELECT coalesce(array_agg(c.relname::text), '{}')
		  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
		 WHERE n.nspname = 'plop' AND c.relkind = 'r' AND c.relname <> 'goose_db_version'
		   AND NOT (has_table_privilege('plop_app', c.oid, 'SELECT')
		        AND has_table_privilege('plop_app', c.oid, 'INSERT')
		        AND has_table_privilege('plop_app', c.oid, 'UPDATE')
		        AND has_table_privilege('plop_app', c.oid, 'DELETE')
		        AND has_table_privilege('plop_reader', c.oid, 'SELECT'))`,
	).Scan(&missing); err != nil || len(missing) > 0 {
		t.Errorf("tables without their grants: %v (%v)", missing, err)
	}
}

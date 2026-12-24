package db

import (
	"context"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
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

// migrateTo stops at a version, to put in what an earlier release left.
func migrateTo(t *testing.T, dsn string, version int64) {
	t.Helper()
	cfg, err := pgx.ParseConfig(dsn)
	if err != nil {
		t.Fatal(err)
	}
	cfg.RuntimeParams["search_path"] = "plop, public"
	db := stdlib.OpenDB(*cfg)
	defer db.Close()
	if _, err := db.Exec("CREATE SCHEMA IF NOT EXISTS plop"); err != nil {
		t.Fatal(err)
	}
	provider, err := newProvider(db)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.UpTo(context.Background(), version); err != nil {
		t.Fatal(err)
	}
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
	if err := pool.QueryRow(ctx, `SELECT has_table_privilege('plop_app', 'plop.users', 'INSERT')`).Scan(&canWrite); err != nil || !canWrite {
		t.Errorf("plop_app can't write users (%v): the grants migration didn't run", err)
	}
	var legacyKept bool
	if err := pool.QueryRow(ctx, `SELECT to_regclass('plop.schema_migrations') IS NOT NULL`).Scan(&legacyKept); err != nil || !legacyKept {
		t.Error("plop.schema_migrations was removed; an older release still reads it after a rollback")
	}
}

// Raw tokens written by an earlier release are replaced by their hashes.
func TestMigrationClearsRawTokens(t *testing.T) {
	pool, dsn := freshSchema(t)
	ctx := context.Background()
	migrateTo(t, dsn, 9)
	if _, err := pool.Exec(ctx, `
		INSERT INTO plop.users (username, password_hash) VALUES ('kept', 'x');
		INSERT INTO plop.sessions (token, token_hash, username, expires_at) VALUES
			('raw-a', encode(sha256('raw-a'), 'hex'), 'kept', now() + interval '1 day'),
			('raw-b', NULL, 'kept', now() + interval '1 day');
		INSERT INTO plop.desktops (id, user_id, name, token, token_hash) VALUES
			('d', 'kept', 'pc', 'raw-c', encode(sha256('raw-c'), 'hex'))`); err != nil {
		t.Fatal(err)
	}
	migrateTo(t, dsn, 10)
	var right int
	if err := pool.QueryRow(ctx, `
		SELECT count(*) FROM (SELECT token, token_hash FROM plop.sessions UNION ALL SELECT token, token_hash FROM plop.desktops) t
		 WHERE token = token_hash
		   AND token_hash IN (SELECT encode(sha256(convert_to(raw, 'UTF8')), 'hex') FROM unnest(ARRAY['raw-a', 'raw-b', 'raw-c']) raw)`,
	).Scan(&right); err != nil || right != 3 {
		t.Errorf("%d of 3 tokens are kept only as their hash (%v)", right, err)
	}
}

// A database that has been in use since the first release keeps its users and all of protocol v1.
func TestMigrationDropsTheOlderAPI(t *testing.T) {
	pool, dsn := freshSchema(t)
	ctx := context.Background()
	migrateTo(t, dsn, 12)
	if _, err := pool.Exec(ctx, `
		INSERT INTO plop.users (username, password_hash) VALUES ('kept', 'x'), ('older', 'y');
		INSERT INTO plop.sessions (token, token_hash, username, expires_at) VALUES ('t', 't', 'kept', now() + interval '1 day');
		INSERT INTO plop.desktops (id, user_id, name, token, token_hash, is_default) VALUES ('d', 'kept', 'pc', 'u', 'u', true);
		INSERT INTO plop.pairing_codes (code, user_id, expires_at) VALUES ('c', 'older', now() + interval '1 day');
		INSERT INTO plop.payloads (id, expires_at, text, user_id, desktop_id) VALUES
			('p', now() + interval '1 day', 'hello', 'kept', 'd'), ('q', now(), 'bye', 'older', NULL);

		INSERT INTO plop.accounts (id, username) VALUES (decode(repeat('aa', 16), 'hex'), 'kept');
		INSERT INTO plop.devices (account_id, id, kind, platform, name, state, sign_pub, enc_pub, key_no, key_sig, capabilities, created_at, last_seen_at)
			SELECT decode(repeat('aa', 16), 'hex'), decode(repeat(d, 16), 'hex'), 'web', 'ios', 'phone', 'trusted', 's', 'e', 1, 'k', '{}', now(), now()
			  FROM unnest(ARRAY['b1', 'b2']) d;
		INSERT INTO plop.device_sessions (token_hash, account_id, signin, device_id, cookie, expires_at)
			SELECT id, account_id, false, id, true, now() + interval '1 day' FROM plop.devices;
		INSERT INTO plop.transfers (account_id, id, sender_id, destination_id, key_no, signature, manifest_hash, content_hash, chunks, bytes,
			direct, policy, hold_seconds, state, created_at, ready_at)
			VALUES (decode(repeat('aa', 16), 'hex'), decode(repeat('cc', 16), 'hex'), decode(repeat('b1', 16), 'hex'), decode(repeat('b2', 16), 'hex'),
			1, 's', 'm', 'c', 0, 0, false, 'queue', 86400, 'ready', now(), now())`); err != nil {
		t.Fatal(err)
	}
	if err := Migrate(ctx, dsn, slog.Default()); err != nil {
		t.Fatalf("migrate: %v", err)
	}

	var tables []string
	if err := pool.QueryRow(ctx, `SELECT array_agg(tablename::text ORDER BY tablename) FROM pg_tables WHERE schemaname = 'plop'`).Scan(&tables); err != nil {
		t.Fatal(err)
	}
	want := []string{"accounts", "device_sessions", "devices", "goose_db_version", "invites", "pairing_messages", "pairings",
		"push_subscriptions", "statements", "tags", "transfer_chunks", "transfers", "users"}
	if fmt.Sprint(tables) != fmt.Sprint(want) {
		t.Errorf("tables = %v\nwant     %v", tables, want)
	}
	var users, devices, sessions, transfers int
	if err := pool.QueryRow(ctx, `
		SELECT (SELECT count(*) FROM plop.users WHERE password_hash IN ('x', 'y')),
		       (SELECT count(*) FROM plop.devices WHERE state = 'trusted' AND default_destination IS NULL),
		       (SELECT count(*) FROM plop.device_sessions),
		       (SELECT count(*) FROM plop.transfers WHERE state = 'ready' AND NOT pushed)`,
	).Scan(&users, &devices, &sessions, &transfers); err != nil || users != 2 || devices != 2 || sessions != 2 || transfers != 1 {
		t.Errorf("left: %d users, %d devices, %d sessions, %d transfers (%v); want 2, 2, 2 and 1", users, devices, sessions, transfers, err)
	}
}

// v0.6.0 reads and writes accounts as before once tags are there, since a rollback runs it on the newer schema.
func TestMigrationAddsTagsBesideV060(t *testing.T) {
	pool, dsn := freshSchema(t)
	ctx := context.Background()
	account, first, second := []byte("account-account-"), []byte("device-1-device-"), []byte("device-2-device-")
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
	}
	// As v0.6.0 writes them.
	addAccount := func(id []byte, username string) {
		t.Helper()
		exec(`INSERT INTO plop.users (username, password_hash) VALUES ($1, 'x')`, username)
		exec(`INSERT INTO plop.accounts (id, username) VALUES ($1, $2) ON CONFLICT (username) DO NOTHING`, id, username)
	}
	migrateTo(t, dsn, 16)
	addAccount(account, "kept")
	for _, id := range [][]byte{first, second} {
		exec(`INSERT INTO plop.devices (account_id, id, kind, platform, name, state, sign_pub, enc_pub, key_no, key_sig, capabilities, created_at, last_seen_at)
			VALUES ($1, $2, 'web', 'ios', 'phone', 'trusted', 's', 'e', 1, 'k', '{}', now(), now())`, account, id)
	}
	exec(`UPDATE plop.accounts SET default_destination = $2, hold_seconds = 60 WHERE id = $1`, account, second)
	exec(`INSERT INTO plop.statements (account_id, kind, by_id, subject_id, by_sign_pub, issued_at, sig, received_at, keep_received)
		VALUES ($1, 'approval', $2, $3, 's', 1, 's', now(), false)`, account, first, second)

	if err := Migrate(ctx, dsn, slog.Default()); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	var hold, revision, forgotten, devices, statements int
	var to []byte
	if err := pool.QueryRow(ctx, `
		SELECT hold_seconds, default_destination, tags_revision, tags_forgotten,
		       (SELECT count(*) FROM plop.devices WHERE state = 'trusted'), (SELECT count(*) FROM plop.statements)
		  FROM plop.accounts WHERE id = $1`, account,
	).Scan(&hold, &to, &revision, &forgotten, &devices, &statements); err != nil {
		t.Fatal(err)
	}
	if hold != 60 || string(to) != string(second) || revision != 0 || forgotten != 0 || devices != 2 || statements != 1 {
		t.Errorf("after the migration: hold %d, default %q, revisions %d and %d, %d devices, %d statements",
			hold, to, revision, forgotten, devices, statements)
	}

	// v0.6.0 again, beside tags made by the newer release.
	exec(`INSERT INTO plop.tags (account_id, id, name, lower_name, pinned, state, revision, changed_at)
		VALUES ($1, $2, 'Work', 'work', false, 'live', 1, now())`, account, first)
	exec(`INSERT INTO plop.tags (account_id, id, name, lower_name, pinned, state, merged_into, revision, changed_at)
		VALUES ($1, $2, 'Job', 'job', false, 'merged', $3, 2, now())`, account, second, first)
	addAccount([]byte("another-another-"), "new")
	exec(`UPDATE plop.accounts SET reset_at = now(), reset_code_hash = 'c', reset_code_expires_at = now() WHERE id = $1`, account)
	exec(`DELETE FROM plop.devices WHERE account_id = $1`, account)
	exec(`DELETE FROM plop.users WHERE username = 'kept'`)
	var accounts, tags int
	if err := pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM plop.accounts), (SELECT count(*) FROM plop.tags)`).Scan(&accounts, &tags); err != nil || accounts != 1 || tags != 0 {
		t.Errorf("after deleting a user: %d accounts, %d tags (%v), want 1 and 0", accounts, tags, err)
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

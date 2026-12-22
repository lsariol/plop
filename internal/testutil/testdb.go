package testutil

import (
	"context"
	"crypto/rand"
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/lsariol/plop/internal/db"
)

// createRoles makes the login roles the grants migration needs, which setup.sql creates on a real server.
const createRoles = `DO $$ BEGIN
	PERFORM pg_advisory_xact_lock(7311202612);
	IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'plop_app') THEN CREATE ROLE plop_app; END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'plop_reader') THEN CREATE ROLE plop_reader; END IF;
END $$`

func testDSN(t *testing.T) string {
	t.Helper()
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("TEST_DATABASE_URL not set — skipping database tests")
	}
	return dsn
}

// NewTestDB migrates TEST_DATABASE_URL and empties plop's tables after each test; it skips when unset.
func NewTestDB(t *testing.T) *pgxpool.Pool {
	t.Helper()
	dsn := testDSN(t)

	ctx := context.Background()
	pool, err := db.New(ctx, dsn)
	if err != nil {
		t.Fatalf("connect test db: %v", err)
	}

	if _, err := pool.Exec(ctx, createRoles); err != nil {
		pool.Close()
		t.Fatalf("create test roles: %v", err)
	}
	if err := db.Migrate(ctx, dsn, slog.Default()); err != nil {
		pool.Close()
		t.Fatalf("run migrations: %v", err)
	}

	t.Cleanup(func() {
		_, _ = pool.Exec(ctx, `
			TRUNCATE plop.pairing_codes, plop.desktops, plop.payloads,
			         plop.sessions, plop.users
			CASCADE
		`)
		pool.Close()
	})

	return pool
}

// databases bounds the tests with their own database, whose pools share the server's connections.
var databases = make(chan struct{}, 8)

// template is a migrated database that NewDatabase copies, which is much quicker than migrating each.
var template struct {
	sync.Mutex
	name  string
	users int
}

// NewDatabase returns a migrated database of the test's own, beside TEST_DATABASE_URL's, so tests can
// run in parallel. It skips when the variable is unset.
func NewDatabase(t *testing.T) *pgxpool.Pool {
	t.Helper()
	dsn := testDSN(t)
	u, err := url.Parse(dsn)
	if err != nil || u.Scheme == "" {
		t.Fatal("TEST_DATABASE_URL must be a postgres:// address")
	}
	databases <- struct{}{}
	t.Cleanup(func() { <-databases })

	ctx := context.Background()
	admin, err := pgx.Connect(ctx, dsn)
	if err != nil {
		t.Fatalf("connect test db: %v", err)
	}
	t.Cleanup(func() { admin.Close(ctx) })
	base := strings.TrimPrefix(u.Path, "/")

	template.Lock()
	template.users++
	if template.name == "" {
		name := base + "_" + strings.ToLower(rand.Text())
		if err := makeTemplate(ctx, admin, *u, name); err != nil {
			template.Unlock()
			t.Fatalf("prepare a test database: %v", err)
		}
		template.name = name
	}
	source := template.name
	template.Unlock()
	t.Cleanup(func() {
		template.Lock()
		defer template.Unlock()
		if template.users--; template.users == 0 {
			dropDatabase(ctx, admin, template.name)
			template.name = ""
		}
	})

	name := base + "_" + strings.ToLower(rand.Text())
	if _, err := admin.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %q TEMPLATE %q`, name, source)); err != nil {
		t.Fatalf("create a test database: %v", err)
	}
	t.Cleanup(func() { dropDatabase(ctx, admin, name) })
	own := *u
	own.Path = "/" + name
	pool, err := db.New(ctx, own.String())
	if err != nil {
		t.Fatalf("connect the test's database: %v", err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func makeTemplate(ctx context.Context, admin *pgx.Conn, u url.URL, name string) error {
	if _, err := admin.Exec(ctx, createRoles); err != nil {
		return err
	}
	if _, err := admin.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %q`, name)); err != nil {
		return err
	}
	u.Path = "/" + name
	return db.Migrate(ctx, u.String(), slog.New(slog.DiscardHandler))
}

func dropDatabase(ctx context.Context, admin *pgx.Conn, name string) {
	admin.Exec(ctx, fmt.Sprintf(`DROP DATABASE IF EXISTS %q WITH (FORCE)`, name))
}

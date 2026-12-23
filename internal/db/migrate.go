package db

import (
	"context"
	"database/sql"
	"embed"
	"fmt"
	"io/fs"
	"log/slog"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
	"github.com/pressly/goose/v3/database"
	"github.com/pressly/goose/v3/lock"
)

//go:embed migrations/*.sql
var migrationsFS embed.FS

// migrationsTable is goose's record of applied migrations, in the plop schema.
const migrationsTable = "plop.goose_db_version"

// legacyLockID serialises adopting the old runner's records between instances.
const legacyLockID = 7_311_202_611

// Migrate applies pending migrations as the migrator role, under an advisory lock.
func Migrate(ctx context.Context, connString string, log *slog.Logger) error {
	cfg, err := pgx.ParseConfig(connString)
	if err != nil {
		return fmt.Errorf("database: DATABASE_MIGRATOR_URL isn't a valid connection string: %w", err)
	}
	cfg.RuntimeParams["search_path"] = "plop, public"
	db := stdlib.OpenDB(*cfg)
	defer db.Close()

	// goose writes its version table into the schema, so the schema must exist first.
	if _, err := db.ExecContext(ctx, "CREATE SCHEMA IF NOT EXISTS plop"); err != nil {
		return fmt.Errorf("database: preparing migrations as DATABASE_MIGRATOR_URL: %w", err)
	}
	if err := adoptLegacy(ctx, db, log); err != nil {
		return err
	}

	provider, err := newProvider(db)
	if err != nil {
		return err
	}
	results, err := provider.Up(ctx)
	for _, r := range results {
		log.Info("migration applied", "migration", r.Source.Path, "duration_ms", r.Duration.Milliseconds())
	}
	if err != nil {
		return fmt.Errorf("database: applying migrations: %w", err)
	}
	return nil
}

func newProvider(db *sql.DB) (*goose.Provider, error) {
	fsys, err := fs.Sub(migrationsFS, "migrations")
	if err != nil {
		return nil, fmt.Errorf("migrations: %w", err)
	}
	locker, err := lock.NewPostgresSessionLocker()
	if err != nil {
		return nil, fmt.Errorf("goose: %w", err)
	}
	provider, err := goose.NewProvider(goose.DialectPostgres, db, fsys,
		goose.WithTableName(migrationsTable),
		goose.WithSessionLocker(locker),
	)
	if err != nil {
		return nil, fmt.Errorf("database: preparing migrations: %w", err)
	}
	return provider, nil
}

// adoptLegacy copies the old runner's records into goose's table once, keeping the old table for a rollback.
func adoptLegacy(ctx context.Context, db *sql.DB, log *slog.Logger) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("database: adopting old migration records: %w", err)
	}
	defer tx.Rollback()

	if _, err := tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock($1)", legacyLockID); err != nil {
		return fmt.Errorf("database: adopting old migration records: %w", err)
	}
	var hasLegacy, hasGoose bool
	err = tx.QueryRowContext(ctx, `SELECT to_regclass('plop.schema_migrations') IS NOT NULL,
	                                      to_regclass('plop.goose_db_version') IS NOT NULL`).Scan(&hasLegacy, &hasGoose)
	if err != nil {
		return fmt.Errorf("database: adopting old migration records: %w", err)
	}
	if !hasLegacy || hasGoose {
		return nil
	}

	rows, err := tx.QueryContext(ctx, "SELECT filename FROM plop.schema_migrations")
	if err != nil {
		return fmt.Errorf("database: reading old migration records: %w", err)
	}
	var versions []int64
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			rows.Close()
			return fmt.Errorf("database: reading old migration records: %w", err)
		}
		v, err := goose.NumericComponent(name)
		if err != nil {
			rows.Close()
			return fmt.Errorf("database: old migration record %q: %w", name, err)
		}
		versions = append(versions, v)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return fmt.Errorf("database: reading old migration records: %w", err)
	}

	store, err := database.NewStore(goose.DialectPostgres, migrationsTable)
	if err != nil {
		return fmt.Errorf("goose: %w", err)
	}
	if err := store.CreateVersionTable(ctx, tx); err != nil {
		return fmt.Errorf("database: creating the migrations table: %w", err)
	}
	for _, v := range append([]int64{0}, versions...) {
		if err := store.Insert(ctx, tx, database.InsertRequest{Version: v}); err != nil {
			return fmt.Errorf("database: recording migration %d: %w", v, err)
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("database: adopting old migration records: %w", err)
	}
	log.Info("old migration records adopted", "count", len(versions))
	return nil
}

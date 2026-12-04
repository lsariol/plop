package db

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// maxConns caps the pool; sparkdb's connections are shared by every project.
const maxConns = 10

func New(ctx context.Context, dbURL string) (*pgxpool.Pool, error) {
	cfg, err := pgxpool.ParseConfig(dbURL)
	if err != nil {
		return nil, fmt.Errorf("database: parse the connection string: %w: check DATABASE_URL", err)
	}
	cfg.MaxConns = maxConns

	// Unqualified table names resolve to the plop schema on every connection.
	cfg.AfterConnect = func(ctx context.Context, conn *pgx.Conn) error {
		if _, err := conn.Exec(ctx, "SET search_path TO plop, public"); err != nil {
			return fmt.Errorf("database: set search_path: %w", err)
		}
		return nil
	}

	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, fmt.Errorf("database: create the pool: %w", err)
	}

	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("database: unreachable: %w: check DATABASE_URL and that Postgres is up", err)
	}

	return pool, nil
}

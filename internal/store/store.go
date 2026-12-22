package store

import (
	"context"
	"errors"
	"log/slog"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

var ErrNotFound = errors.New("not found")

// DB is a pool or a transaction.
type DB interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

type Store struct {
	pool       *pgxpool.Pool
	payloadDir string
	log        *slog.Logger
}

func New(pool *pgxpool.Pool, payloadDir string, log *slog.Logger) *Store {
	go dummyHash() // warm the lazily built hash so the first unknown-user login isn't slower
	return &Store{
		pool:       pool,
		payloadDir: payloadDir,
		log:        log,
	}
}

package store

import (
	"errors"
	"log/slog"

	"github.com/jackc/pgx/v5/pgxpool"
)

var ErrNotFound = errors.New("not found")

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

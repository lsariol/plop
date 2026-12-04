package store

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"golang.org/x/crypto/bcrypt"
	"sync"
)

// ErrUserExists is returned by CreateUser when the username is already taken.
var ErrUserExists = errors.New("username already taken")

// dummyHash is compared against when a login names a user that does not exist,
// so unknown and known usernames take the same time and can't be told apart.
var dummyHash = sync.OnceValue(func() []byte {
	h, _ := bcrypt.GenerateFromPassword([]byte("plop-dummy-password"), bcryptCost)
	return h
})

const bcryptCost = 12

func (s *Store) CreateUser(ctx context.Context, username, password string) error {
	hash, err := bcrypt.GenerateFromPassword([]byte(password), bcryptCost)
	if err != nil {
		return fmt.Errorf("bcrypt: hash password: %w", err)
	}

	// Usernames are case-sensitive keys, so refuse ones that differ from an
	// existing account only by case (Alice vs alice).
	var taken bool
	if err := s.pool.QueryRow(ctx,
		`SELECT EXISTS(SELECT 1 FROM users WHERE lower(username) = lower($1))`,
		username,
	).Scan(&taken); err != nil {
		return fmt.Errorf("database: check username: %w", err)
	}
	if taken {
		return ErrUserExists
	}

	_, err = s.pool.Exec(ctx,
		`INSERT INTO users (username, password_hash) VALUES ($1, $2)`,
		username, string(hash),
	)
	if err != nil {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "23505" {
			return ErrUserExists
		}
		return fmt.Errorf("database: insert user: %w", err)
	}
	return nil
}

func (s *Store) UpdatePassword(ctx context.Context, username, newHash string) error {
	_, err := s.pool.Exec(ctx,
		`UPDATE users SET password_hash = $1 WHERE username = $2`,
		newHash, username,
	)
	if err != nil {
		return fmt.Errorf("database: update password: %w", err)
	}
	return nil
}

// DeleteUser deletes a user with their sessions, desktops, pairing codes and
// payloads, then removes the payloads' files. Files it can't remove are left to
// the orphan sweep.
func (s *Store) DeleteUser(ctx context.Context, username string) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("database: delete user: %w", err)
	}
	defer tx.Rollback(ctx)

	rows, err := tx.Query(ctx, `DELETE FROM payloads WHERE user_id = $1 RETURNING id`, username)
	if err != nil {
		return fmt.Errorf("database: delete user's payloads: %w", err)
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return fmt.Errorf("database: delete user's payloads: %w", err)
		}
		ids = append(ids, id)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return fmt.Errorf("database: delete user's payloads: %w", err)
	}
	// Payloads uploaded meanwhile go with the user: the foreign key cascades.
	if _, err := tx.Exec(ctx, `DELETE FROM users WHERE username = $1`, username); err != nil {
		return fmt.Errorf("database: delete user: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("database: delete user: %w", err)
	}

	for _, id := range ids {
		if err := os.RemoveAll(filepath.Join(s.payloadDir, id)); err != nil {
			s.log.Warn("deleted user's payload files not removed, sweep will retry", "id", id, "err", fmt.Errorf("disk: %w", err))
		}
	}
	return nil
}

func (s *Store) Authenticate(ctx context.Context, username, password string) (bool, error) {
	var hash string
	err := s.pool.QueryRow(ctx,
		`SELECT password_hash FROM users WHERE username = $1`,
		username,
	).Scan(&hash)
	if errors.Is(err, pgx.ErrNoRows) {
		bcrypt.CompareHashAndPassword(dummyHash(), []byte(password))
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("database: query user: %w", err)
	}
	err = bcrypt.CompareHashAndPassword([]byte(hash), []byte(password))
	return err == nil, nil
}

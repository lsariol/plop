package store

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sync"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"golang.org/x/crypto/bcrypt"
)

// ErrUserExists is returned by CreateUser when the username is already taken.
var ErrUserExists = errors.New("username already taken")

// dummyHash makes a login for an unknown user cost as much as for a known one.
var dummyHash = sync.OnceValue(func() []byte {
	h, _ := bcrypt.GenerateFromPassword([]byte("plop-dummy-password"), bcryptCost)
	return h
})

const bcryptCost = 12

var usernamePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_.-]{1,39}$`)

// UsernameProblem says why a new username is unacceptable, or "".
func UsernameProblem(username string) string {
	if !usernamePattern.MatchString(username) {
		return "username must be 2–40 characters: lowercase letters, numbers, dots, dashes or underscores"
	}
	return ""
}

// PasswordProblem says why a new password is unacceptable, including over bcrypt's 72 bytes, or "".
func PasswordProblem(pw string) string {
	switch {
	case len(pw) < 8:
		return "password must be at least 8 characters"
	case len(pw) > 72:
		return "password must be at most 72 bytes"
	}
	return ""
}

// HashPassword returns the bcrypt hash a password is stored as.
func HashPassword(password string) (string, error) {
	hash, err := bcrypt.GenerateFromPassword([]byte(password), bcryptCost)
	if err != nil {
		return "", fmt.Errorf("bcrypt: hash password: %w", err)
	}
	return string(hash), nil
}

func (s *Store) CreateUser(ctx context.Context, username, password string) error {
	hash, err := HashPassword(password)
	if err != nil {
		return err
	}
	return InsertUser(ctx, s.pool, username, hash)
}

// InsertUser adds a user, or returns ErrUserExists.
func InsertUser(ctx context.Context, db DB, username, passwordHash string) error {
	// Refuse names that differ from an existing one only by case.
	var taken bool
	if err := db.QueryRow(ctx,
		`SELECT EXISTS(SELECT 1 FROM users WHERE lower(username) = lower($1))`,
		username,
	).Scan(&taken); err != nil {
		return fmt.Errorf("database: check username: %w", err)
	}
	if taken {
		return ErrUserExists
	}

	_, err := db.Exec(ctx,
		`INSERT INTO users (username, password_hash) VALUES ($1, $2)`,
		username, passwordHash,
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

// DeleteUser deletes a user and everything theirs, then their files, leaving failures to the orphan sweep.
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

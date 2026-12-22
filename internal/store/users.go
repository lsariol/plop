package store

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"golang.org/x/crypto/bcrypt"
)

// ErrUserExists is returned by CreateUser when the username is already taken.
var ErrUserExists = errors.New("username already taken")

// dummyHash makes a login for an unknown user, or one without a password, cost as much as for others.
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

// UpdatePassword replaces the password whose hash is oldHash; if it changed meanwhile, changed is false.
func (s *Store) UpdatePassword(ctx context.Context, username, oldHash, newHash string) (changed bool, err error) {
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if changed, err = lockPassword(ctx, tx, username, oldHash, "FOR NO KEY UPDATE"); err != nil || !changed {
			return err
		}
		return SetPassword(ctx, tx, username, newHash, nil, time.Now())
	})
	return changed, err
}

// SetPassword saves a password and notes for v1's clients when it changed, and which of their devices did it.
func SetPassword(ctx context.Context, tx pgx.Tx, username, passwordHash string, device []byte, now time.Time) error {
	if _, err := tx.Exec(ctx, `UPDATE users SET password_hash = $1 WHERE username = $2`, passwordHash, username); err != nil {
		return fmt.Errorf("database: update password: %w", err)
	}
	if _, err := tx.Exec(ctx,
		`UPDATE accounts SET password_changed_at = $2, password_changed_by = $3 WHERE username = $1`, username, now, device,
	); err != nil {
		return fmt.Errorf("database: note the password change: %w", err)
	}
	return nil
}

// HoldPassword reports whether passwordHash is still the user's, and keeps it so until tx ends. Checking a
// password takes a while, and what it allows mustn't happen once it was changed or reset.
func HoldPassword(ctx context.Context, tx pgx.Tx, username, passwordHash string) (bool, error) {
	return lockPassword(ctx, tx, username, passwordHash, "FOR SHARE")
}

func lockPassword(ctx context.Context, tx pgx.Tx, username, passwordHash, lock string) (bool, error) {
	err := tx.QueryRow(ctx,
		`SELECT 1 FROM users WHERE username = $1 AND password_hash = $2 `+lock, username, passwordHash).Scan(new(int))
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("database: check the password again: %w", err)
	}
	return true, nil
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
	hash, err := s.CheckPassword(ctx, username, password)
	return hash != "", err
}

// CheckPassword returns the hash the password matches, or "" if it's wrong. A user without a password
// after a reset has an empty hash, which nothing matches.
func (s *Store) CheckPassword(ctx context.Context, username, password string) (hash string, err error) {
	err = s.pool.QueryRow(ctx,
		`SELECT password_hash FROM users WHERE username = $1`,
		username,
	).Scan(&hash)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return "", fmt.Errorf("database: query user: %w", err)
	}
	if hash == "" {
		bcrypt.CompareHashAndPassword(dummyHash(), []byte(password))
		return "", nil
	}
	if bcrypt.CompareHashAndPassword([]byte(hash), []byte(password)) != nil {
		return "", nil
	}
	return hash, nil
}

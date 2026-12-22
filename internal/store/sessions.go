package store

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
)

// HashToken returns the hex SHA-256 under which a session or desktop token is looked up.
func HashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func (s *Store) CreateSession(ctx context.Context, username string, ttl time.Duration) (string, error) {
	return createSession(ctx, s.pool, username, ttl)
}

// SignIn starts a session for a user whose password was checked, or returns "" if it changed meanwhile.
func (s *Store) SignIn(ctx context.Context, username, passwordHash string, ttl time.Duration) (token string, err error) {
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		held, err := HoldPassword(ctx, tx, username, passwordHash)
		if err != nil || !held {
			return err
		}
		token, err = createSession(ctx, tx, username, ttl)
		return err
	})
	return token, err
}

func createSession(ctx context.Context, db DB, username string, ttl time.Duration) (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("crypto/rand: generate token: %w", err)
	}
	token := hex.EncodeToString(b)

	// The token column only satisfies older releases; it holds the hash too.
	_, err := db.Exec(ctx,
		`INSERT INTO sessions (token, token_hash, username, expires_at)
         VALUES ($1, $1, $2, now() + $3::interval)`,
		HashToken(token), username, ttl.String(),
	)
	if err != nil {
		return "", fmt.Errorf("database: insert session: %w", err)
	}
	return token, nil
}

// SessionUser returns the user a valid, unexpired session token belongs to.
func (s *Store) SessionUser(ctx context.Context, token string) (string, error) {
	var username string
	err := s.pool.QueryRow(ctx,
		`SELECT username FROM sessions WHERE token_hash = $1 AND expires_at > now()`,
		HashToken(token),
	).Scan(&username)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", fmt.Errorf("database: look up session: %w", err)
	}
	return username, nil
}

func (s *Store) DeleteSession(ctx context.Context, token string) error {
	_, err := s.pool.Exec(ctx,
		`DELETE FROM sessions WHERE token_hash = $1`,
		HashToken(token),
	)
	if err != nil {
		return fmt.Errorf("database: delete session: %w", err)
	}
	return nil
}

// DeleteUserSessions signs a user out everywhere, after a password change.
func (s *Store) DeleteUserSessions(ctx context.Context, username string) error {
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		return EndSignIns(ctx, tx, username)
	})
}

// EndSignIns ends what a user's old password alone could have started: browser sessions, and in v1 sign-ins
// and devices still waiting for approval.
func EndSignIns(ctx context.Context, tx pgx.Tx, username string) error {
	if _, err := tx.Exec(ctx, `DELETE FROM sessions WHERE username = $1`, username); err != nil {
		return fmt.Errorf("database: end the user's sessions: %w", err)
	}
	if _, err := tx.Exec(ctx,
		`DELETE FROM device_sessions s USING accounts a
         WHERE a.id = s.account_id AND a.username = $1 AND s.signin`,
		username,
	); err != nil {
		return fmt.Errorf("database: end the user's v1 sign-ins: %w", err)
	}
	if _, err := tx.Exec(ctx,
		`DELETE FROM devices d USING accounts a
         WHERE a.id = d.account_id AND a.username = $1 AND d.state = 'pending'`,
		username,
	); err != nil {
		return fmt.Errorf("database: remove the user's waiting devices: %w", err)
	}
	return nil
}

func (s *Store) DeleteExpiredSessions(ctx context.Context) error {
	_, err := s.pool.Exec(ctx, `DELETE FROM sessions WHERE expires_at < now()`)
	if err != nil {
		return fmt.Errorf("database: delete expired sessions: %w", err)
	}
	return nil
}

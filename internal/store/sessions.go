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
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("crypto/rand: generate token: %w", err)
	}
	token := hex.EncodeToString(b)

	_, err := s.pool.Exec(ctx,
		`INSERT INTO sessions (token, token_hash, username, expires_at)
         VALUES ($1, $2, $3, now() + $4::interval)`,
		token, HashToken(token), username, ttl.String(),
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

// DeleteUserSessions signs a user out everywhere.
func (s *Store) DeleteUserSessions(ctx context.Context, username string) error {
	if _, err := s.pool.Exec(ctx, `DELETE FROM sessions WHERE username = $1`, username); err != nil {
		return fmt.Errorf("database: delete user's sessions: %w", err)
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

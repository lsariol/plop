package store

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// CreatePairingCode issues a new single-use code for the user and invalidates
// any of their earlier unused codes, so only the most recent code works. A code
// that collides with an existing one (any user's) is never overwritten; a fresh
// one is generated instead.
func (s *Store) CreatePairingCode(ctx context.Context, userID string) (string, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return "", fmt.Errorf("database: begin pairing code: %w", err)
	}
	defer tx.Rollback(ctx)

	if _, err := tx.Exec(ctx, `DELETE FROM pairing_codes WHERE user_id = $1`, userID); err != nil {
		return "", fmt.Errorf("database: revoke old pairing codes: %w", err)
	}

	expiresAt := time.Now().Add(15 * time.Minute)
	for attempt := 0; attempt < 5; attempt++ {
		code := generateCode(8)
		tag, err := tx.Exec(ctx,
			`INSERT INTO pairing_codes (code, user_id, expires_at)
			 VALUES ($1, $2, $3)
			 ON CONFLICT (code) DO NOTHING`,
			code, userID, expiresAt,
		)
		if err != nil {
			return "", fmt.Errorf("database: insert pairing code: %w", err)
		}
		if tag.RowsAffected() == 1 {
			if err := tx.Commit(ctx); err != nil {
				return "", fmt.Errorf("database: commit pairing code: %w", err)
			}
			return code, nil
		}
	}
	return "", errors.New("database: no unique pairing code after 5 tries; try again")
}

// PairDesktop uses a pairing code to pair a desktop and returns the desktop's
// user and token. The code is spent only if the desktop is created.
func (s *Store) PairDesktop(ctx context.Context, code, name string) (userID, token string, err error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return "", "", fmt.Errorf("database: pair desktop: %w", err)
	}
	defer tx.Rollback(ctx)

	err = tx.QueryRow(ctx,
		`DELETE FROM pairing_codes
         WHERE code = $1 AND expires_at > now()
         RETURNING user_id`,
		strings.ReplaceAll(strings.ToUpper(strings.TrimSpace(code)), " ", ""),
	).Scan(&userID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", "", ErrNotFound
	}
	if err != nil {
		return "", "", fmt.Errorf("database: consume pairing code: %w", err)
	}
	if token, err = createDesktop(ctx, tx, userID, name); err != nil {
		return "", "", err
	}
	if err := tx.Commit(ctx); err != nil {
		return "", "", fmt.Errorf("database: pair desktop: %w", err)
	}
	return userID, token, nil
}

// Desktop identifies a paired desktop and the user it belongs to.
type Desktop struct {
	ID     string
	UserID string
}

// CreateDesktop pairs a desktop and returns its token. A user's first desktop
// becomes their default.
func (s *Store) CreateDesktop(ctx context.Context, userID, name string) (string, error) {
	return createDesktop(ctx, s.pool, userID, name)
}

// execer is a pool or a transaction.
type execer interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

func createDesktop(ctx context.Context, db execer, userID, name string) (string, error) {
	id := uuid.New().String()
	token := generateToken(32)
	_, err := db.Exec(ctx,
		`INSERT INTO desktops (id, user_id, name, token, token_hash, is_default)
         VALUES ($1, $2, $3, $4, $5,
                 NOT EXISTS (SELECT 1 FROM desktops WHERE user_id = $2 AND is_default))`,
		id, userID, name, token, HashToken(token),
	)
	if err != nil {
		return "", fmt.Errorf("database: insert desktop: %w", err)
	}
	return token, nil
}

// AuthenticateDesktop returns the desktop a token belongs to.
func (s *Store) AuthenticateDesktop(ctx context.Context, token string) (Desktop, error) {
	var d Desktop
	err := s.pool.QueryRow(ctx,
		`SELECT id, user_id FROM desktops WHERE token_hash = $1`,
		HashToken(token),
	).Scan(&d.ID, &d.UserID)
	if errors.Is(err, pgx.ErrNoRows) {
		return Desktop{}, ErrNotFound
	}
	if err != nil {
		return Desktop{}, fmt.Errorf("database: authenticate desktop: %w", err)
	}
	return d, nil
}

type DesktopInfo struct {
	ID         string     `json:"id"`
	Name       string     `json:"name"`
	CreatedAt  time.Time  `json:"created_at"`
	IsDefault  bool       `json:"is_default"`
	LastSeenAt *time.Time `json:"last_seen_at"`
	Online     bool       `json:"online"`
}

func (s *Store) GetUserDesktops(ctx context.Context, userID string) ([]DesktopInfo, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT id, name, created_at, is_default, last_seen_at FROM desktops
         WHERE user_id = $1 ORDER BY created_at ASC`,
		userID,
	)
	if err != nil {
		return nil, fmt.Errorf("database: query desktops: %w", err)
	}
	defer rows.Close()

	var list []DesktopInfo
	for rows.Next() {
		var d DesktopInfo
		if err := rows.Scan(&d.ID, &d.Name, &d.CreatedAt, &d.IsDefault, &d.LastSeenAt); err != nil {
			return nil, fmt.Errorf("database: scan desktop: %w", err)
		}
		list = append(list, d)
	}
	return list, rows.Err()
}

// DefaultDesktop returns the user's default desktop ID, or "" if they have none.
func (s *Store) DefaultDesktop(ctx context.Context, userID string) (string, error) {
	var id string
	err := s.pool.QueryRow(ctx,
		`SELECT id FROM desktops WHERE user_id = $1 AND is_default`, userID,
	).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", fmt.Errorf("database: query default desktop: %w", err)
	}
	return id, nil
}

// DesktopBelongsTo reports whether desktopID is one of userID's desktops.
func (s *Store) DesktopBelongsTo(ctx context.Context, desktopID, userID string) (bool, error) {
	var ok bool
	err := s.pool.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM desktops WHERE id = $1 AND user_id = $2)`, desktopID, userID,
	).Scan(&ok)
	if err != nil {
		return false, fmt.Errorf("database: check desktop owner: %w", err)
	}
	return ok, nil
}

// SetDefaultDesktop makes desktopID the user's default.
func (s *Store) SetDefaultDesktop(ctx context.Context, desktopID, userID string) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("database: set default desktop: %w", err)
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx,
		`UPDATE desktops SET is_default = false WHERE user_id = $1 AND is_default`, userID,
	); err != nil {
		return fmt.Errorf("database: set default desktop: %w", err)
	}
	tag, err := tx.Exec(ctx,
		`UPDATE desktops SET is_default = true WHERE id = $1 AND user_id = $2`, desktopID, userID,
	)
	if err != nil {
		return fmt.Errorf("database: set default desktop: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("database: set default desktop: %w", err)
	}
	return nil
}

// TouchDesktop records that a desktop was just connected.
func (s *Store) TouchDesktop(ctx context.Context, desktopID string) error {
	if _, err := s.pool.Exec(ctx, `UPDATE desktops SET last_seen_at = now() WHERE id = $1`, desktopID); err != nil {
		return fmt.Errorf("database: record desktop seen: %w", err)
	}
	return nil
}

// DeleteDesktop revokes a desktop. Payloads waiting for it are canceled (their
// files go in the next cleanup), and if it was the default the oldest remaining
// desktop takes over.
func (s *Store) DeleteDesktop(ctx context.Context, desktopID, userID string) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("database: delete desktop: %w", err)
	}
	defer tx.Rollback(ctx)

	if _, err := tx.Exec(ctx,
		`UPDATE payloads SET status = 'canceled', acked = true, finished_at = now(), text = '', last_error = 'desktop revoked'
         WHERE desktop_id = $1 AND user_id = $2 AND status = 'queued'`,
		desktopID, userID,
	); err != nil {
		return fmt.Errorf("database: cancel the desktop's payloads: %w", err)
	}
	var wasDefault bool
	err = tx.QueryRow(ctx,
		`DELETE FROM desktops WHERE id = $1 AND user_id = $2 RETURNING is_default`,
		desktopID, userID,
	).Scan(&wasDefault)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return fmt.Errorf("database: delete desktop: %w", err)
	}
	if wasDefault {
		if _, err := tx.Exec(ctx,
			`UPDATE desktops SET is_default = true
             WHERE id = (SELECT id FROM desktops WHERE user_id = $1 ORDER BY created_at, id LIMIT 1)`,
			userID,
		); err != nil {
			return fmt.Errorf("database: choose a new default desktop: %w", err)
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("database: delete desktop: %w", err)
	}
	return nil
}

func (s *Store) DeleteExpiredPairingCodes(ctx context.Context) error {
	_, err := s.pool.Exec(ctx, `DELETE FROM pairing_codes WHERE expires_at < now()`)
	if err != nil {
		return fmt.Errorf("database: delete expired pairing codes: %w", err)
	}
	return nil
}

// codeChars excludes visually ambiguous characters (0/O, 1/I/L).
const codeChars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

func generateCode(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic("crypto/rand unavailable: " + err.Error())
	}
	for i := range b {
		b[i] = codeChars[int(b[i])%len(codeChars)]
	}
	return string(b)
}

func generateToken(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic("crypto/rand unavailable: " + err.Error())
	}
	return hex.EncodeToString(b)
}

package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
)

// Transfer is what the sender sees of a payload: destination and status, not contents.
type Transfer struct {
	ID          string         `json:"id"`
	Status      string         `json:"status"`
	DesktopID   string         `json:"desktop_id,omitempty"`
	DesktopName string         `json:"desktop_name,omitempty"`
	CreatedAt   time.Time      `json:"created_at"`
	ExpiresAt   time.Time      `json:"expires_at"`
	FinishedAt  *time.Time     `json:"finished_at,omitempty"`
	LastError   string         `json:"last_error,omitempty"`
	Tags        []string       `json:"tags"`
	Files       []TransferFile `json:"files"`
}

// TransferFile is one file of a transfer, by name and size.
type TransferFile struct {
	Name string `json:"name"`
	Size int64  `json:"size"`
}

const transferColumns = `p.id, p.status, COALESCE(p.desktop_id, ''), COALESCE(d.name, ''), p.created_at,
       p.expires_at, p.finished_at, COALESCE(p.last_error, ''), p.tags, p.files`

func scanTransfer(row pgx.Row) (Transfer, error) {
	var t Transfer
	var filesJSON []byte
	if err := row.Scan(&t.ID, &t.Status, &t.DesktopID, &t.DesktopName, &t.CreatedAt,
		&t.ExpiresAt, &t.FinishedAt, &t.LastError, &t.Tags, &filesJSON); err != nil {
		return Transfer{}, err
	}
	var files []File
	if err := json.Unmarshal(filesJSON, &files); err != nil {
		return Transfer{}, fmt.Errorf("json: files of %s: %w", t.ID, err)
	}
	t.Files = make([]TransferFile, len(files))
	for i, f := range files {
		t.Files[i] = TransferFile{Name: f.Name, Size: f.Size}
	}
	if t.Tags == nil {
		t.Tags = []string{}
	}
	return t, nil
}

// GetTransfer returns one of the user's transfers.
func (s *Store) GetTransfer(ctx context.Context, id, userID string) (Transfer, error) {
	t, err := scanTransfer(s.pool.QueryRow(ctx,
		`SELECT `+transferColumns+`
         FROM payloads p LEFT JOIN desktops d ON d.id = p.desktop_id
         WHERE p.id = $1 AND p.user_id = $2`, id, userID))
	if errors.Is(err, pgx.ErrNoRows) {
		return Transfer{}, ErrNotFound
	}
	if err != nil {
		return Transfer{}, fmt.Errorf("database: get transfer: %w", err)
	}
	return t, nil
}

// TransferByKey returns the transfer an upload with this idempotency key made.
func (s *Store) TransferByKey(ctx context.Context, key, userID string) (Transfer, error) {
	t, err := scanTransfer(s.pool.QueryRow(ctx,
		`SELECT `+transferColumns+`
         FROM payloads p LEFT JOIN desktops d ON d.id = p.desktop_id
         WHERE p.idempotency_key = $1 AND p.user_id = $2`, key, userID))
	if errors.Is(err, pgx.ErrNoRows) {
		return Transfer{}, ErrNotFound
	}
	if err != nil {
		return Transfer{}, fmt.Errorf("database: find transfer by key: %w", err)
	}
	return t, nil
}

// ListTransfers returns the user's most recent transfers, newest first.
func (s *Store) ListTransfers(ctx context.Context, userID string, limit int) ([]Transfer, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT `+transferColumns+`
         FROM payloads p LEFT JOIN desktops d ON d.id = p.desktop_id
         WHERE p.user_id = $1
         ORDER BY p.created_at DESC
         LIMIT $2`, userID, limit)
	if err != nil {
		return nil, fmt.Errorf("database: list transfers: %w", err)
	}
	defer rows.Close()
	list := []Transfer{}
	for rows.Next() {
		t, err := scanTransfer(rows)
		if err != nil {
			return nil, fmt.Errorf("database: list transfers: %w", err)
		}
		list = append(list, t)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("database: list transfers: %w", err)
	}
	return list, nil
}

// CancelTransfer stops a queued transfer, leaving its files to cleanup; anything else is ErrNotFound.
func (s *Store) CancelTransfer(ctx context.Context, id, userID string) error {
	tag, err := s.pool.Exec(ctx,
		`UPDATE payloads SET status = 'canceled', acked = true, finished_at = now(), text = '',
                             last_error = 'canceled by the sender'
         WHERE id = $1 AND user_id = $2 AND status = 'queued'`, id, userID)
	if err != nil {
		return fmt.Errorf("database: cancel transfer: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	s.removeFiles(ctx, id)
	return nil
}

package store

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// UploadedFile represents a single file coming in from a multipart upload.
// Reader is the raw stream — SavePayload writes it to disk and then closes it.
type UploadedFile struct {
	Name     string
	MimeType string
	Reader   io.Reader
}

// File is the metadata stored in Postgres after the file has been written to disk.
type File struct {
	Name     string `json:"name"`
	MimeType string `json:"mime_type"`
	Size     int64  `json:"size"`
	SHA256   string `json:"sha256,omitempty"` // hex; empty for payloads stored before checksums
}

// Manifest lists exactly what a payload's download holds, so the desktop can
// tell a complete delivery from a damaged one.
type Manifest struct {
	Files []File `json:"files"`
}

// Payload is the full payload model, matching the payloads table.
type Payload struct {
	ID        string
	CreatedAt time.Time
	ExpiresAt time.Time
	UserID    string
	Text      string
	Tags      []string
	Files     []File
	Acked     bool
	DesktopID string // the desktop it's for; "" lets any of the user's desktops take it
	// IdempotencyKey makes a retried upload return the payload it already made.
	IdempotencyKey string
}

// ErrDuplicate means an upload's idempotency key was already used; nothing new was stored.
var ErrDuplicate = errors.New("upload already received")

type PendingMsg struct {
	Payloads []PayloadReadyMsg `json:"payloads"`
}

type AckMsg struct {
	ID      string `json:"id"`
	Success bool   `json:"success"`
	Error   string `json:"error,omitempty"`
}

type PayloadReadyMsg struct {
	ID        string   `json:"id"`
	Text      string   `json:"text,omitempty"`
	Tags      []string `json:"tags,omitempty"`
	FileCount int      `json:"file_count"`
}

// sanitizeName strips directory components from a filename using cross-platform
// logic: backslashes are normalized to slashes before path.Base is applied, so
// Windows-style paths like "..\evil" are safe on Linux servers too.
func sanitizeName(raw string) string {
	name := path.Base(strings.ReplaceAll(raw, "\\", "/"))
	if name == "." || name == "" || name == "/" {
		return "upload"
	}
	return name
}

// PayloadWriter writes a payload's files to disk incrementally, so a streaming
// upload never has to hold a whole request in memory. Call Commit to record the
// payload, or Abort to discard everything written so far.
type PayloadWriter struct {
	s     *Store
	id    string
	dir   string
	used  map[string]struct{}
	files []File
}

func (s *Store) NewPayloadWriter(id string) (*PayloadWriter, error) {
	dir := filepath.Join(s.payloadDir, id, "files")
	if err := os.MkdirAll(dir, 0750); err != nil {
		return nil, fmt.Errorf("disk: create payload dir: %w", err)
	}
	return &PayloadWriter{s: s, id: id, dir: dir, used: make(map[string]struct{})}, nil
}

// uniqueName sanitizes name and, if it is already taken, appends " (n)" before
// the extension.
func (w *PayloadWriter) uniqueName(raw string) string {
	name := sanitizeName(raw)
	if _, taken := w.used[name]; taken {
		ext := filepath.Ext(name)
		base := name[:len(name)-len(ext)]
		for i := 1; ; i++ {
			candidate := fmt.Sprintf("%s (%d)%s", base, i, ext)
			if _, taken := w.used[candidate]; !taken {
				name = candidate
				break
			}
		}
	}
	w.used[name] = struct{}{}
	return name
}

// SetText writes the message text as message.txt so it lands in the desktop ZIP.
// An empty text writes nothing.
func (w *PayloadWriter) SetText(text string) error {
	if text == "" {
		return nil
	}
	name := w.uniqueName("message.txt")
	n, sum, err := writeFile(filepath.Join(w.dir, name), strings.NewReader(text))
	if err != nil {
		return fmt.Errorf("disk: write message file: %w", err)
	}
	w.files = append(w.files, File{
		Name:     name,
		MimeType: "text/plain; charset=utf-8",
		Size:     n,
		SHA256:   sum,
	})
	return nil
}

// AddFile streams r to disk under a sanitized, de-duplicated name.
func (w *PayloadWriter) AddFile(name, mimeType string, r io.Reader) error {
	name = w.uniqueName(name)
	n, sum, err := writeFile(filepath.Join(w.dir, name), r)
	if err != nil {
		return fmt.Errorf("disk: write file %s: %w", name, err)
	}
	w.files = append(w.files, File{Name: name, MimeType: mimeType, Size: n, SHA256: sum})
	return nil
}

// Commit records the payload row. On failure everything written is removed.
func (w *PayloadWriter) Commit(ctx context.Context, p Payload) error {
	p.ID = w.id
	p.Files = w.files

	// tags is NOT NULL in the schema — coerce nil to an empty array
	if p.Tags == nil {
		p.Tags = []string{}
	}

	filesJSON, err := json.Marshal(p.Files)
	if err != nil {
		w.Abort()
		return fmt.Errorf("json: encode file list: %w", err)
	}
	_, err = w.s.pool.Exec(ctx,
		`INSERT INTO payloads (id, expires_at, text, tags, files, user_id, desktop_id, idempotency_key)
         VALUES ($1, $2, $3, $4, $5, $6, NULLIF($7, ''), NULLIF($8, ''))`,
		p.ID, p.ExpiresAt, p.Text, p.Tags, filesJSON, p.UserID, p.DesktopID, p.IdempotencyKey,
	)
	if err != nil {
		w.Abort()
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.ConstraintName == "idx_payloads_idempotency" {
			return ErrDuplicate
		}
		return fmt.Errorf("database: insert payload: %w", err)
	}
	return nil
}

// Abort removes the payload directory and everything written to it.
func (w *PayloadWriter) Abort() {
	os.RemoveAll(filepath.Join(w.s.payloadDir, w.id))
}

func (s *Store) SavePayload(ctx context.Context, p Payload, uploads []UploadedFile) error {
	w, err := s.NewPayloadWriter(p.ID)
	if err != nil {
		return err
	}
	if err := w.SetText(p.Text); err != nil {
		w.Abort()
		return err
	}
	for _, u := range uploads {
		if err := w.AddFile(u.Name, u.MimeType, u.Reader); err != nil {
			w.Abort()
			return err
		}
	}
	return w.Commit(ctx, p)
}

// forDesktop matches payloads a desktop may take: its own, or untargeted ones of
// its user. $2 is the user and $3 the desktop.
const forDesktop = `user_id = $2 AND (desktop_id = $3 OR desktop_id IS NULL)`

// stillPaired guards a desktop's writes against a revocation in flight.
const stillPaired = `EXISTS (SELECT 1 FROM desktops WHERE id = $3 AND user_id = $2)`

// GetPayload returns a payload the desktop can still download: queued and not expired.
func (s *Store) GetPayload(ctx context.Context, id string, d Desktop) (Payload, error) {
	var p Payload
	var filesJSON []byte
	var desktopID *string
	err := s.pool.QueryRow(ctx,
		`SELECT id, created_at, expires_at, user_id, text, tags, files, acked, desktop_id
         FROM payloads
         WHERE id = $1 AND `+forDesktop+` AND status = 'queued' AND expires_at > now()`,
		id, d.UserID, d.ID,
	).Scan(&p.ID, &p.CreatedAt, &p.ExpiresAt, &p.UserID, &p.Text, &p.Tags, &filesJSON, &p.Acked, &desktopID)
	if desktopID != nil {
		p.DesktopID = *desktopID
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return Payload{}, ErrNotFound
	}
	if err != nil {
		return Payload{}, fmt.Errorf("database: query payload: %w", err)
	}
	if err := json.Unmarshal(filesJSON, &p.Files); err != nil {
		return Payload{}, fmt.Errorf("database: payload %s has unreadable files: %w", id, err)
	}
	return p, nil
}

// PayloadStatus returns where a payload stands: queued, delivered, failed, expired or canceled.
func (s *Store) PayloadStatus(ctx context.Context, id, userID string) (string, error) {
	var status string
	err := s.pool.QueryRow(ctx,
		`SELECT status FROM payloads WHERE id = $1 AND user_id = $2`, id, userID,
	).Scan(&status)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", fmt.Errorf("database: query payload status: %w", err)
	}
	return status, nil
}

// MarkDelivered records a delivery by desktop d, which then owns the payload, and
// removes its files. It's safe to repeat: newly is false when the payload was
// already delivered. A payload that is missing, not for d, expired, failed or
// canceled is ErrNotFound.
func (s *Store) MarkDelivered(ctx context.Context, id string, d Desktop) (newly bool, err error) {
	userID := d.UserID
	tag, err := s.pool.Exec(ctx,
		`UPDATE payloads SET status = 'delivered', acked = true, finished_at = now(), text = '', desktop_id = $3
         WHERE id = $1 AND `+forDesktop+` AND status = 'queued' AND `+stillPaired,
		id, d.UserID, d.ID,
	)
	if err != nil {
		return false, fmt.Errorf("database: mark payload delivered: %w", err)
	}
	if tag.RowsAffected() == 0 {
		status, err := s.PayloadStatus(ctx, id, userID)
		if err != nil {
			return false, err
		}
		if status != "delivered" {
			return false, ErrNotFound
		}
		return false, nil
	}
	s.removeFiles(ctx, id)
	return true, nil
}

// maxAttempts is how many failed deliveries a payload gets before it's given up on.
const maxAttempts = 5

// RecordFailure notes a failed delivery. After maxAttempts the payload is marked
// failed and its files removed; until then it stays queued for another try.
func (s *Store) RecordFailure(ctx context.Context, id string, d Desktop, reason string) (status string, err error) {
	if len(reason) > 500 {
		reason = reason[:500]
	}
	err = s.pool.QueryRow(ctx,
		`UPDATE payloads SET
             attempts = attempts + 1,
             last_error = $4,
             status = CASE WHEN attempts + 1 >= $5 THEN 'failed' ELSE status END,
             acked = attempts + 1 >= $5,
             finished_at = CASE WHEN attempts + 1 >= $5 THEN now() END,
             text = CASE WHEN attempts + 1 >= $5 THEN '' ELSE text END
         WHERE id = $1 AND `+forDesktop+` AND status = 'queued' AND `+stillPaired+`
         RETURNING status`,
		id, d.UserID, d.ID, reason, maxAttempts,
	).Scan(&status)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", fmt.Errorf("database: record failed delivery: %w", err)
	}
	if status == "failed" {
		s.removeFiles(ctx, id)
	}
	return status, nil
}

// removeFiles deletes a finished payload's directory and records that it's gone.
// A failure is left for the cleanup loop to retry.
func (s *Store) removeFiles(ctx context.Context, id string) {
	if err := os.RemoveAll(filepath.Join(s.payloadDir, id)); err != nil {
		s.log.Warn("payload files not removed, will retry", "id", id, "err", fmt.Errorf("disk: %w", err))
		return
	}
	if _, err := s.pool.Exec(ctx,
		`UPDATE payloads SET files_removed_at = now() WHERE id = $1 AND files_removed_at IS NULL`, id,
	); err != nil {
		s.log.Warn("payload files removal not recorded, will retry", "id", id, "err", fmt.Errorf("database: %w", err))
	}
}

// PendingPayloads lists what desktop d should download, oldest first.
func (s *Store) PendingPayloads(ctx context.Context, d Desktop) ([]PayloadReadyMsg, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT id, text, tags, files FROM payloads
         WHERE status = 'queued' AND expires_at > now() AND user_id = $1
           AND (desktop_id = $2 OR desktop_id IS NULL)
         ORDER BY created_at ASC
         LIMIT 200`,
		d.UserID, d.ID,
	)
	if err != nil {
		return nil, fmt.Errorf("database: query pending payloads: %w", err)
	}
	defer rows.Close()

	var result []PayloadReadyMsg
	for rows.Next() {
		var (
			id        string
			text      string
			tags      []string
			filesJSON []byte
		)
		if err := rows.Scan(&id, &text, &tags, &filesJSON); err != nil {
			return nil, fmt.Errorf("database: scan pending payload: %w", err)
		}
		var files []File
		if err := json.Unmarshal(filesJSON, &files); err != nil {
			return nil, fmt.Errorf("database: payload %s has unreadable files: %w", id, err)
		}
		result = append(result, PayloadReadyMsg{
			ID:        id,
			Text:      text,
			Tags:      tags,
			FileCount: len(files),
		})
	}
	return result, rows.Err()
}

// writeFile streams r into a new file and returns its size and hex SHA-256.
func writeFile(dst string, r io.Reader) (int64, string, error) {
	f, err := os.OpenFile(dst, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0640)
	if err != nil {
		return 0, "", err
	}
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(f, h), r)
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return n, "", err
	}
	return n, hex.EncodeToString(h.Sum(nil)), nil
}

// PendingUsage returns how many undelivered payloads a user has and the total
// size in bytes of their files. Used to enforce per-user quotas.
func (s *Store) PendingUsage(ctx context.Context, userID string) (count int, bytes int64, err error) {
	err = s.pool.QueryRow(ctx,
		`SELECT count(DISTINCT p.id), COALESCE(sum((f->>'size')::bigint), 0)
         FROM payloads p
         LEFT JOIN LATERAL jsonb_array_elements(p.files) AS f ON true
         WHERE p.user_id = $1 AND p.status = 'queued'`,
		userID,
	).Scan(&count, &bytes)
	if err != nil {
		return 0, 0, fmt.Errorf("database: query pending usage: %w", err)
	}
	return count, bytes, nil
}

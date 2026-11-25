package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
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
}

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
		return nil, fmt.Errorf("create payload dir: %w", err)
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
	data := []byte(text)
	if err := os.WriteFile(filepath.Join(w.dir, name), data, 0640); err != nil {
		return fmt.Errorf("write message file: %w", err)
	}
	w.files = append(w.files, File{
		Name:     name,
		MimeType: "text/plain; charset=utf-8",
		Size:     int64(len(data)),
	})
	return nil
}

// AddFile streams r to disk under a sanitized, de-duplicated name.
func (w *PayloadWriter) AddFile(name, mimeType string, r io.Reader) error {
	name = w.uniqueName(name)
	n, err := writeFile(filepath.Join(w.dir, name), r)
	if err != nil {
		return fmt.Errorf("write file %s: %w", name, err)
	}
	w.files = append(w.files, File{Name: name, MimeType: mimeType, Size: n})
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
		return fmt.Errorf("marshal files: %w", err)
	}
	_, err = w.s.pool.Exec(ctx,
		`INSERT INTO payloads (id, expires_at, text, tags, files, user_id)
         VALUES ($1, $2, $3, $4, $5, $6)`,
		p.ID, p.ExpiresAt, p.Text, p.Tags, filesJSON, p.UserID,
	)
	if err != nil {
		w.Abort()
		return fmt.Errorf("insert payload: %w", err)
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

func (s *Store) GetPayload(ctx context.Context, id, userID string) (Payload, error) {
	var p Payload
	var filesJSON []byte
	err := s.pool.QueryRow(ctx,
		`SELECT id, created_at, expires_at, user_id, text, tags, files, acked
         FROM payloads WHERE id = $1 AND user_id = $2`,
		id, userID,
	).Scan(&p.ID, &p.CreatedAt, &p.ExpiresAt, &p.UserID, &p.Text, &p.Tags, &filesJSON, &p.Acked)
	if errors.Is(err, pgx.ErrNoRows) {
		return Payload{}, ErrNotFound
	}
	if err != nil {
		return Payload{}, fmt.Errorf("query payload: %w", err)
	}
	if err := json.Unmarshal(filesJSON, &p.Files); err != nil {
		return Payload{}, fmt.Errorf("unmarshal files: %w", err)
	}
	return p, nil
}

func (s *Store) AckPayload(ctx context.Context, id, userID string) error {
	tag, err := s.pool.Exec(ctx,
		`DELETE FROM payloads WHERE id = $1 AND user_id = $2`,
		id, userID,
	)
	if err != nil {
		return fmt.Errorf("delete payload row: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	// Best-effort disk cleanup — don't fail the ack if removal fails.
	if removeErr := os.RemoveAll(filepath.Join(s.payloadDir, id)); removeErr != nil {
		slog.Warn("delete payload dir", "id", id, "error", removeErr)
	}
	return nil
}

func (s *Store) PendingPayloads(ctx context.Context, userID string) ([]PayloadReadyMsg, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT id, text, tags, files FROM payloads
         WHERE acked = false AND expires_at > now() AND user_id = $1
         ORDER BY created_at ASC`,
		userID,
	)
	if err != nil {
		return nil, fmt.Errorf("query pending payloads: %w", err)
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
			return nil, fmt.Errorf("scan pending payload: %w", err)
		}
		var files []File
		if err := json.Unmarshal(filesJSON, &files); err != nil {
			return nil, fmt.Errorf("unmarshal files: %w", err)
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

// UserPayloadIDs returns all payload IDs belonging to username regardless of ack state.
// Used before deleting the user so their payload directories can be removed from disk.
func (s *Store) UserPayloadIDs(ctx context.Context, username string) ([]string, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT id FROM payloads WHERE user_id = $1`,
		username,
	)
	if err != nil {
		return nil, fmt.Errorf("query user payloads: %w", err)
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, fmt.Errorf("scan payload id: %w", err)
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

func (s *Store) DeleteExpiredPayloads(ctx context.Context) error {
	rows, err := s.pool.Query(ctx,
		`DELETE FROM payloads
         WHERE expires_at < now() AND acked = false
         RETURNING id`,
	)
	if err != nil {
		return fmt.Errorf("delete expired payloads: %w", err)
	}
	defer rows.Close()

	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return fmt.Errorf("scan expired id: %w", err)
		}
		if err := os.RemoveAll(filepath.Join(s.payloadDir, id)); err != nil {
			slog.Warn("failed to remove expired payload dir", "id", id, "error", err)
			// log and continue — don't let one bad directory block the rest
		}
	}
	return rows.Err()
}

// writeFile streams an io.Reader to disk
func writeFile(dst string, r io.Reader) (int64, error) {
	f, err := os.Create(dst)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	return io.Copy(f, r)
}

// PendingUsage returns how many payloads a user currently has stored on the
// server (delivered payloads are deleted, so these are undelivered ones) and
// the total size in bytes of their files. Used to enforce per-user quotas.
func (s *Store) PendingUsage(ctx context.Context, userID string) (count int, bytes int64, err error) {
	err = s.pool.QueryRow(ctx,
		`SELECT count(DISTINCT p.id), COALESCE(sum((f->>'size')::bigint), 0)
         FROM payloads p
         LEFT JOIN LATERAL jsonb_array_elements(p.files) AS f ON true
         WHERE p.user_id = $1`,
		userID,
	).Scan(&count, &bytes)
	if err != nil {
		return 0, 0, fmt.Errorf("query pending usage: %w", err)
	}
	return count, bytes, nil
}

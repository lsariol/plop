package store

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/google/uuid"
)

const (
	// expiryGrace lets a download that started just before expiry finish before
	// the payload's files are removed.
	expiryGrace = 30 * time.Minute
	// receiptTTL is how long a finished payload's row is kept, without its files.
	receiptTTL = 7 * 24 * time.Hour
	// orphanGrace keeps the sweep away from uploads still being written.
	orphanGrace = time.Hour
	// cleanupBatch bounds the files removed in one pass.
	cleanupBatch = 500
)

// StartCleanup runs the cleanup passes now and then every interval until ctx ends.
func (s *Store) StartCleanup(ctx context.Context, interval time.Duration) {
	go func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			s.cleanupOnce(ctx)
			select {
			case <-ctx.Done():
				s.log.Info("cleanup stopped")
				return
			case <-ticker.C:
			}
		}
	}()
}

func (s *Store) cleanupOnce(parent context.Context) {
	passes := []struct {
		name string
		run  func(context.Context) error
	}{
		{"expire payloads", s.ExpirePayloads},
		{"remove finished files", s.RemoveFinishedFiles},
		{"delete old receipts", s.DeleteOldReceipts},
		{"sweep orphaned files", s.SweepOrphans},
		{"delete expired sessions", s.DeleteExpiredSessions},
		{"delete expired pairing codes", s.DeleteExpiredPairingCodes},
	}
	for _, p := range passes {
		if parent.Err() != nil {
			return
		}
		ctx, cancel := context.WithTimeout(parent, time.Minute)
		if err := p.run(ctx); err != nil {
			s.log.Error("cleanup pass failed", "pass", p.name, "err", err)
		}
		cancel()
	}
}

// ExpirePayloads marks queued payloads past their expiry (plus a grace period
// for downloads in progress) as expired. Their files go in RemoveFinishedFiles.
func (s *Store) ExpirePayloads(ctx context.Context) error {
	tag, err := s.pool.Exec(ctx,
		`UPDATE payloads SET status = 'expired', acked = true, finished_at = now(), text = ''
         WHERE status = 'queued' AND expires_at < $1`,
		time.Now().Add(-expiryGrace),
	)
	if err != nil {
		return fmt.Errorf("database: expire payloads: %w", err)
	}
	if n := tag.RowsAffected(); n > 0 {
		s.log.Info("payloads expired", "count", n)
	}
	return nil
}

// RemoveFinishedFiles removes the files of payloads that are no longer queued,
// retrying any that an earlier attempt couldn't remove.
func (s *Store) RemoveFinishedFiles(ctx context.Context) error {
	rows, err := s.pool.Query(ctx,
		`SELECT id FROM payloads
         WHERE status <> 'queued' AND files_removed_at IS NULL
         LIMIT $1`, cleanupBatch)
	if err != nil {
		return fmt.Errorf("database: list finished payloads: %w", err)
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return fmt.Errorf("database: list finished payloads: %w", err)
		}
		ids = append(ids, id)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return fmt.Errorf("database: list finished payloads: %w", err)
	}
	for _, id := range ids {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		s.removeFiles(ctx, id)
	}
	return nil
}

// DeleteOldReceipts deletes finished payload rows once receiptTTL has passed.
func (s *Store) DeleteOldReceipts(ctx context.Context) error {
	_, err := s.pool.Exec(ctx,
		`DELETE FROM payloads
         WHERE finished_at < $1 AND files_removed_at IS NOT NULL`,
		time.Now().Add(-receiptTTL),
	)
	if err != nil {
		return fmt.Errorf("database: delete old receipts: %w", err)
	}
	return nil
}

// SweepOrphans removes payload directories that no row claims: left by a crash
// between writing files and recording them, or by a deleted account.
func (s *Store) SweepOrphans(ctx context.Context) error {
	entries, err := os.ReadDir(s.payloadDir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("disk: read %s: %w", s.payloadDir, err)
	}
	if len(entries) == 0 {
		return nil
	}

	rows, err := s.pool.Query(ctx, `SELECT id FROM payloads WHERE files_removed_at IS NULL`)
	if err != nil {
		return fmt.Errorf("database: list payloads with files: %w", err)
	}
	claimed := make(map[string]struct{})
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return fmt.Errorf("database: list payloads with files: %w", err)
		}
		claimed[id] = struct{}{}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return fmt.Errorf("database: list payloads with files: %w", err)
	}

	cutoff := time.Now().Add(-orphanGrace)
	for _, e := range entries {
		// Only payload directories, named by their UUID, are ever removed.
		if _, ok := claimed[e.Name()]; ok || !e.IsDir() || uuid.Validate(e.Name()) != nil {
			continue
		}
		info, err := e.Info()
		if err != nil || info.ModTime().After(cutoff) {
			continue
		}
		if err := os.RemoveAll(filepath.Join(s.payloadDir, e.Name())); err != nil {
			s.log.Warn("orphaned payload files not removed, will retry", "dir", e.Name(), "err", fmt.Errorf("disk: %w", err))
			continue
		}
		s.log.Info("orphaned payload files removed", "dir", e.Name())
	}
	return nil
}

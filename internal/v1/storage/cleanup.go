package storage

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/lsariol/plop/internal/protocol"
)

const (
	// recordTTL is how long a finished transfer's record is kept.
	recordTTL = 7 * 24 * time.Hour
	// waitingTTL is how long a device may wait for approval.
	waitingTTL = 24 * time.Hour
	// strayAge keeps the sweep away from chunks still being written.
	strayAge = time.Hour
	// cleanupBatch bounds the transfers handled in one pass.
	cleanupBatch = 500
)

// ExpireTransfers ends transfers whose time ran out.
func (s *Store) ExpireTransfers(ctx context.Context) (ended []Transfer, err error) {
	err = s.inTx(ctx, "expire transfers", func(tx pgx.Tx) error {
		// Skipping locked rows can't deadlock with a revocation; the next pass gets them.
		due, err := collectTransfers(tx.Query(ctx,
			`SELECT `+transferColumns+` FROM transfers
              WHERE state IN ('open', 'ready') AND expires_at <= $1
              ORDER BY expires_at LIMIT $2 FOR UPDATE SKIP LOCKED`, s.now(), cleanupBatch))
		if err != nil {
			return err
		}
		for _, t := range due {
			if t, err = s.finishOne(ctx, tx, t, Expired, ""); err != nil {
				return err
			}
			ended = append(ended, t)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return ended, nil
}

// RemoveFinishedContent deletes files left behind by transfers that ended.
func (s *Store) RemoveFinishedContent(ctx context.Context) error {
	left, err := collectTransfers(s.pool.Query(ctx,
		`SELECT `+transferColumns+` FROM transfers WHERE finished_at IS NOT NULL AND content_removed_at IS NULL LIMIT $1`, cleanupBatch))
	if err != nil {
		return dbError("list finished transfers", err)
	}
	s.RemoveContent(ctx, left...)
	return nil
}

// RemoveWaitingDevices drops devices nobody approved, and returns the accounts they were in.
func (s *Store) RemoveWaitingDevices(ctx context.Context) ([]protocol.ID, error) {
	accounts, err := collectIDs(s.pool.Query(ctx,
		`DELETE FROM devices WHERE state = 'pending' AND created_at <= $1 RETURNING account_id`, s.now().Add(-waitingTTL)))
	return accounts, dbError("remove waiting devices", err)
}

// DeleteExpired deletes the records whose time is over, and defaults whose device was removed.
func (s *Store) DeleteExpired(ctx context.Context) error {
	now := s.now()
	for _, pass := range []struct {
		what, sql string
		before    time.Time
	}{
		{"old transfers", `DELETE FROM transfers WHERE finished_at <= $1 AND content_removed_at IS NOT NULL`, now.Add(-recordTTL)},
		{"expired sessions", `DELETE FROM device_sessions WHERE expires_at <= $1`, now},
		{"signed-out devices' push subscriptions", `DELETE FROM push_subscriptions p WHERE NOT EXISTS (
             SELECT 1 FROM device_sessions s
              WHERE s.account_id = p.account_id AND s.device_id = p.device_id AND NOT s.signin AND s.expires_at > $1)`, now},
		{"expired pairings", `DELETE FROM pairings WHERE expires_at <= $1`, now},
		{"old pairing messages", `DELETE FROM pairing_messages m WHERE NOT EXISTS (
             SELECT 1 FROM pairing_messages o
              WHERE o.account_id = m.account_id AND o.device_id = m.device_id AND o.created_at > $1)`, now.Add(-pairingTTL)},
		{"expired invites", `DELETE FROM invites WHERE expires_at <= $1`, now},
	} {
		if _, err := s.pool.Exec(ctx, pass.sql, pass.before); err != nil {
			return dbError("delete "+pass.what, err)
		}
	}
	// v0.5.0 revokes devices without clearing the defaults that name them, so a rollback can leave some.
	for _, sql := range []string{
		`UPDATE devices d SET default_destination = NULL FROM devices r
          WHERE r.account_id = d.account_id AND r.id = d.default_destination AND r.state = 'revoked'`,
		`UPDATE accounts a SET default_destination = NULL FROM devices r
          WHERE r.account_id = a.id AND r.id = a.default_destination AND r.state = 'revoked'`,
	} {
		if _, err := s.pool.Exec(ctx, sql); err != nil {
			return dbError("clear the defaults that name a removed device", err)
		}
	}
	return nil
}

// SweepFolders removes the chunks of transfers that ended or whose account is gone.
func (s *Store) SweepFolders(ctx context.Context) error {
	// Folders first: one is only ever made for a transfer that's already in the database.
	entries, err := os.ReadDir(s.dir)
	if errors.Is(err, fs.ErrNotExist) || (err == nil && len(entries) == 0) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("disk: list the transfers' folders: %w", err)
	}
	unfinished, err := collectTransfers(s.pool.Query(ctx, `SELECT `+transferColumns+` FROM transfers WHERE state IN ('open', 'ready')`))
	if err != nil {
		return dbError("list unfinished transfers", err)
	}
	keep := make(map[string]bool, len(unfinished))
	for _, t := range unfinished {
		keep[filepath.Base(s.transferDir(t.Account, t.ID))] = true
	}
	for _, e := range entries {
		if _, _, ours := parseTransferDir(e.Name()); !ours || keep[e.Name()] {
			continue
		}
		if err := os.RemoveAll(filepath.Join(s.dir, e.Name())); err != nil {
			s.log.Warn("orphaned chunks not removed, will retry", "dir", e.Name(), "err", fmt.Errorf("disk: %w", err))
		}
	}
	return nil
}

// SweepStrays removes files in unfinished transfers' folders that no record claims, left by a crash.
func (s *Store) SweepStrays(ctx context.Context) error {
	entries, err := os.ReadDir(s.dir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("disk: list the transfers' folders: %w", err)
	}
	for _, e := range entries {
		if account, id, ours := parseTransferDir(e.Name()); ours {
			if err := s.sweepTransfer(ctx, account, id); err != nil {
				return err
			}
		}
	}
	return nil
}

// RemoveOlderSends deletes what the API before v1 left beside the transfers: folders named by a UUID, holding only "files".
func (s *Store) RemoveOlderSends() error {
	// A Root can't be led outside by a symbolic link.
	root, err := os.OpenRoot(filepath.Dir(s.dir))
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("disk: open the payload folder: %w", err)
	}
	defer root.Close()
	entries, err := fs.ReadDir(root.FS(), ".")
	if err != nil {
		return fmt.Errorf("disk: list the payload folder: %w", err)
	}
	removed := 0
	var failed []error
	for _, e := range entries {
		id, err := uuid.Parse(e.Name())
		if err != nil || id.String() != e.Name() || !e.IsDir() {
			continue
		}
		inside, err := fs.ReadDir(root.FS(), e.Name())
		if err == nil && (len(inside) > 1 || len(inside) == 1 && inside[0].Name() != "files") {
			continue // not one of its sends
		}
		if err == nil {
			err = root.RemoveAll(e.Name())
		}
		if err != nil {
			failed = append(failed, err)
			continue
		}
		removed++
	}
	if removed > 0 {
		s.log.Info("sends of the older API removed", "count", removed)
	}
	if err := errors.Join(failed...); err != nil {
		return fmt.Errorf("disk: remove the older API's sends: %w", err)
	}
	return nil
}

func (s *Store) sweepTransfer(ctx context.Context, account, id protocol.ID) error {
	return s.inTx(ctx, "sweep a transfer", func(tx pgx.Tx) error {
		// The lock keeps a new copy of a chunk from taking a stray's name meanwhile.
		t, err := s.lockTransfer(ctx, tx, account, id)
		var refused *Refusal
		if errors.As(err, &refused) || (err == nil && t.final()) {
			return nil // SweepFolders takes the whole folder
		}
		if err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT n FROM transfer_chunks WHERE account_id = $1 AND transfer_id = $2`, account[:], id[:])
		if err != nil {
			return err
		}
		stored, err := pgx.CollectRows(rows, pgx.RowTo[int64])
		if err != nil {
			return err
		}
		claimed := make(map[string]bool, len(stored))
		for _, n := range stored {
			claimed[strconv.FormatInt(n, 10)] = true
		}
		dir := s.transferDir(account, id)
		files, err := os.ReadDir(dir)
		if errors.Is(err, fs.ErrNotExist) {
			return nil // gone since it was listed
		}
		if err != nil {
			s.log.Warn("transfer's folder not swept, will retry", "transfer_id", id.String(), "err", fmt.Errorf("disk: %w", err))
			return nil
		}
		for _, f := range files {
			info, err := f.Info()
			if err != nil || claimed[f.Name()] || (strings.HasSuffix(f.Name(), tempSuffix) && s.now().Sub(info.ModTime()) < strayAge) {
				continue
			}
			if err := os.Remove(filepath.Join(dir, f.Name())); err != nil {
				s.log.Warn("stray chunk not removed, will retry", "transfer_id", id.String(), "err", fmt.Errorf("disk: %w", err))
			}
		}
		return nil
	})
}

package storage

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/lsariol/plop/internal/protocol"
)

// MaxChunk is the largest sealed chunk the server takes.
const MaxChunk = 16<<20 + 64<<10

// tempSuffix marks a chunk still being written.
const tempSuffix = ".tmp"

// transferDir is where a transfer's chunks are, each named by its number.
func (s *Store) transferDir(account, id protocol.ID) string {
	return filepath.Join(s.dir, hex.EncodeToString(account[:])+"-"+hex.EncodeToString(id[:]))
}

func (s *Store) chunkPath(t Transfer, n int64) string {
	return filepath.Join(s.transferDir(t.Account, t.ID), strconv.FormatInt(n, 10))
}

// PutChunk stores one sealed chunk, and returns once it would survive a crash. t is the transfer as it
// was read for this request, and size what the client says is coming, or -1. A chunk that's already
// here or with the destination is read and dropped; stored is then false.
func (s *Store) PutChunk(ctx context.Context, t Transfer, n int64, body io.Reader, size int64, digest []byte) (_ Transfer, stored bool, err error) {
	if n < 0 || n >= t.Chunks {
		return t, false, Refuse(InvalidRequest, "This transfer has no such chunk.")
	}
	if size > MaxChunk {
		return t, false, Refuse(TooLarge, "A chunk is at most 16 MiB and 64 KiB.")
	}
	// Checked here to refuse before the upload, and again under lock before it counts.
	if there, err := s.admitChunk(ctx, t.Account, t.ID, n, max(size, minSealedChunk), nil); err != nil {
		return t, false, err
	} else if there {
		_, err := io.Copy(io.Discard, body)
		return t, false, readError(err)
	}

	temp, size, sum, err := s.writeTemp(t, n, body)
	if err != nil {
		return t, false, err
	}
	defer os.Remove(temp) // once renamed, there's nothing left to remove
	if size < minSealedChunk {
		return t, false, Refuse(InvalidRequest, "This is too short to be a sealed chunk.")
	}
	if !bytes.Equal(sum, digest) {
		return t, false, Refuse(DigestMismatch, "The chunk doesn't match its Content-Digest.")
	}

	there, err := s.admitChunk(ctx, t.Account, t.ID, n, size, func(tx pgx.Tx, reserved int64) error {
		if _, err := tx.Exec(ctx,
			`INSERT INTO transfer_chunks (account_id, transfer_id, n, size, sha256) VALUES ($1, $2, $3, $4, $5)`,
			t.Account[:], t.ID[:], n, size, sum,
		); err != nil {
			return err
		}
		t, err = scanTransfer(tx.QueryRow(ctx,
			`UPDATE transfers SET stored_chunks = stored_chunks + 1, stored_bytes = stored_bytes + $3,
                    uploaded_bytes = uploaded_bytes + $3, reserved_bytes = $4, expires_at = $5
              WHERE account_id = $1 AND id = $2 RETURNING `+transferColumns,
			t.Account[:], t.ID[:], size, reserved, s.now().Add(idleTime(t.policy))))
		if err != nil {
			return err
		}
		// Before the commit: a chunk with a row always has its file, and the row's lock keeps others out.
		if err := os.Rename(temp, s.chunkPath(t, n)); err != nil {
			return s.diskError("store a chunk", err)
		}
		err := syncDir(filepath.Dir(temp))
		if t.Stored == 1 {
			err = errors.Join(err, syncDir(s.dir), syncDir(filepath.Dir(s.dir))) // the folder itself may be new
		}
		return s.diskError("store a chunk", err)
	})
	return t, err == nil && !there, err
}

// admitChunk decides whether a chunk may be stored: there reports it needn't be. With a store function
// the decision is made under lock, and the function runs in the same transaction.
func (s *Store) admitChunk(ctx context.Context, account, id protocol.ID, n, size int64, store func(tx pgx.Tx, reserved int64) error) (there bool, err error) {
	err = s.inTx(ctx, "store the chunk", func(tx pgx.Tx) error {
		t, err := scanTransfer(tx.QueryRow(ctx,
			`SELECT `+transferColumns+` FROM transfers WHERE account_id = $1 AND id = $2`, account[:], id[:]))
		if errors.Is(err, pgx.ErrNoRows) {
			return Refuse(NotFound, "There's no such transfer.")
		}
		if err != nil {
			return err
		}
		var policy Policy
		// The rest reserved their room when they were created.
		sharesQuota := t.policy == Relay || t.Direct
		if store != nil {
			if sharesQuota {
				if policy, err = lockAccount(ctx, tx, account); err != nil {
					return err
				}
			}
			if t, err = s.lockTransfer(ctx, tx, account, id); err != nil {
				return err
			}
		} else if sharesQuota {
			if policy, err = accountPolicy(ctx, tx, account, ""); err != nil {
				return err
			}
		}

		if t.State != Open || t.Overdue(s.now()) {
			return wrongState(t)
		}
		if err := tx.QueryRow(ctx,
			`SELECT received @> $3::bigint OR EXISTS (
                    SELECT 1 FROM transfer_chunks WHERE account_id = $1 AND transfer_id = $2 AND n = $3)
               FROM transfers WHERE account_id = $1 AND id = $2`, account[:], id[:], n,
		).Scan(&there); err != nil || there {
			return err
		}
		if t.uploadedBytes+size > t.Bytes {
			return Refuse(TooLarge, "The chunks come to more than the transfer announced.")
		}
		reserved := t.reservedBytes
		if sharesQuota {
			if reserved, err = s.reserveChunk(ctx, tx, t, policy, size); err != nil {
				return err
			}
		}
		if store == nil {
			return nil
		}
		return store(tx, reserved)
	})
	return there, err
}

// reserveChunk returns what a relayed or direct transfer holds of the quota once this chunk is stored:
// under Relay its chunks at this moment, otherwise all it announced, from its first chunk on.
func (s *Store) reserveChunk(ctx context.Context, tx pgx.Tx, t Transfer, p Policy, size int64) (int64, error) {
	want := t.Bytes
	if t.policy == Relay {
		want = t.storedBytes + size
	}
	if want <= t.reservedBytes {
		return t.reservedBytes, nil
	}
	if want-t.reservedBytes > p.PendingBytes {
		return 0, Refuse(TooLarge, "This is more than the account can keep on the server.")
	}
	used, err := s.usage(ctx, tx, t.Account)
	if err != nil {
		return 0, err
	}
	if used.Bytes+want-t.reservedBytes > p.PendingBytes {
		return 0, quotaFull(Policy{Name: t.policy}, "The server is full until something waiting is delivered.")
	}
	return want, nil
}

// writeTemp streams a chunk to disk beside its place, hashing it on the way, and syncs it.
func (s *Store) writeTemp(t Transfer, n int64, body io.Reader) (path string, size int64, sum []byte, err error) {
	dir := s.transferDir(t.Account, t.ID)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return "", 0, nil, s.diskError("create a transfer's folder", err)
	}
	f, err := os.CreateTemp(dir, strconv.FormatInt(n, 10)+"-*"+tempSuffix)
	if errors.Is(err, fs.ErrNotExist) { // only a transfer that ended loses its folder
		return "", 0, nil, Refuse(WrongState, "This transfer has ended.")
	}
	if err != nil {
		return "", 0, nil, s.diskError("create a chunk", err)
	}
	from, h := &clientReader{r: body}, sha256.New()
	size, err = io.Copy(io.MultiWriter(f, h), from)
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		os.Remove(f.Name())
		if from.err != nil {
			return "", 0, nil, readError(from.err)
		}
		return "", 0, nil, s.diskError("write a chunk", err)
	}
	return f.Name(), size, h.Sum(nil), nil
}

// clientReader remembers a failure to read from the client, to tell it from one to write to disk.
type clientReader struct {
	r   io.Reader
	err error
}

func (c *clientReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	if err != nil && err != io.EOF {
		c.err = err
	}
	return n, err
}

func readError(err error) error {
	var tooLarge *http.MaxBytesError
	switch {
	case err == nil:
		return nil
	case errors.As(err, &tooLarge):
		return Refuse(TooLarge, "A chunk is at most 16 MiB and 64 KiB.")
	}
	return Refuse(InvalidRequest, "The chunk's upload was cut short.")
}

// diskError logs a failing disk and asks the client to try later, since only that can help it.
func (s *Store) diskError(what string, err error) error {
	if err == nil {
		return nil
	}
	s.log.Error("chunk storage failed", "doing", what, "err", fmt.Errorf("disk: %w: check PAYLOAD_DIR's space and owner", err))
	return &Refusal{Code: Unavailable, Message: "The server can't store files right now.", RetryAfter: time.Minute}
}

// syncDir makes new names in a folder durable. Windows, used only in development, can't.
func syncDir(dir string) error {
	if runtime.GOOS == "windows" {
		return nil
	}
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

// Chunk is a stored chunk, open for reading.
type Chunk struct {
	*os.File
	Size   int64
	SHA256 []byte
}

// ErrNoFile is OpenChunk's answer for a chunk with a record but no file: just deleted, or lost.
var ErrNoFile = errors.New("disk: the chunk has no file")

// OpenChunk opens a stored chunk for the destination.
func (s *Store) OpenChunk(ctx context.Context, t Transfer, n int64) (c Chunk, err error) {
	if t.final() {
		return c, wrongState(t)
	}
	if n < 0 || n >= t.Chunks {
		return c, Refuse(InvalidRequest, "This transfer has no such chunk.")
	}
	var received bool
	var size *int64
	err = s.pool.QueryRow(ctx,
		`SELECT t.received @> $3::bigint, c.size, c.sha256
           FROM transfers t LEFT JOIN transfer_chunks c ON c.account_id = $1 AND c.transfer_id = $2 AND c.n = $3
          WHERE t.account_id = $1 AND t.id = $2`, t.Account[:], t.ID[:], n,
	).Scan(&received, &size, &c.SHA256)
	if err != nil {
		return c, dbError("find the chunk", err)
	}
	if size == nil && received {
		return c, Refuse(NotFound, "This chunk was reported as received.")
	}
	notYet := &Refusal{Code: NotFound, Message: "This chunk isn't here yet.", RetryAfter: time.Second}
	if size == nil {
		return c, notYet
	}
	c.Size = *size
	c.File, err = os.Open(s.chunkPath(t, n))
	if errors.Is(err, fs.ErrNotExist) {
		return c, ErrNoFile
	}
	if err != nil {
		return c, s.diskError("read a chunk", err)
	}
	return c, nil
}

// EndIfLost fails a transfer whose chunk still has a record but no file, as after restoring only the database.
func (s *Store) EndIfLost(ctx context.Context, t Transfer, n int64) (ended []Transfer, err error) {
	// Without the folder of all transfers, the disk is more likely missing than emptied.
	if _, err := os.Stat(s.dir); err != nil {
		return nil, s.diskError("find the transfers' folder", err)
	}
	err = s.inTx(ctx, "end a transfer that lost a chunk", func(tx pgx.Tx) error {
		if _, err := s.lockTransfer(ctx, tx, t.Account, t.ID); err != nil {
			return err
		}
		var recorded bool
		if err := tx.QueryRow(ctx,
			`SELECT EXISTS (SELECT 1 FROM transfer_chunks WHERE account_id = $1 AND transfer_id = $2 AND n = $3)`,
			t.Account[:], t.ID[:], n,
		).Scan(&recorded); err != nil || !recorded {
			return err
		}
		ended, err = s.finish(ctx, tx, Failed, "content_lost", `account_id = $4 AND id = $5`, t.Account[:], t.ID[:])
		return err
	})
	if len(ended) > 0 {
		s.log.Error("stored chunk lost, transfer failed", "transfer_id", t.ID.String(), "chunk", n,
			"err", errors.New("disk: a chunk's file is gone: check that PAYLOAD_DIR is the folder it was before"))
	}
	return ended, err
}

func (s *Store) removeChunkFiles(t Transfer, chunks []int64) {
	for _, n := range chunks {
		if err := os.Remove(s.chunkPath(t, n)); err != nil && !errors.Is(err, fs.ErrNotExist) {
			s.log.Warn("received chunk not removed, sweep will retry", "transfer_id", t.ID.String(), "err", fmt.Errorf("disk: %w", err))
		}
	}
}

// RemoveContent deletes the files of transfers that ended; the cleanup retries what fails.
func (s *Store) RemoveContent(ctx context.Context, ended ...Transfer) {
	for _, t := range ended {
		if err := os.RemoveAll(s.transferDir(t.Account, t.ID)); err != nil {
			s.log.Warn("transfer's chunks not removed, cleanup will retry", "transfer_id", t.ID.String(), "err", fmt.Errorf("disk: %w", err))
			continue
		}
		if _, err := s.pool.Exec(ctx,
			`UPDATE transfers SET content_removed_at = $3 WHERE account_id = $1 AND id = $2`, t.Account[:], t.ID[:], s.now(),
		); err != nil {
			s.log.Warn("removal of a transfer's chunks not recorded, cleanup will retry", "transfer_id", t.ID.String(), "err", fmt.Errorf("database: %w", err))
		}
	}
}

// parseTransferDir reads a folder name made by transferDir.
func parseTransferDir(name string) (account, id protocol.ID, ok bool) {
	a, b, found := strings.Cut(name, "-")
	rawA, errA := hex.DecodeString(a)
	rawB, errB := hex.DecodeString(b)
	if !found || errA != nil || errB != nil || len(rawA) != len(account) || len(rawB) != len(id) {
		return account, id, false
	}
	return protocol.ID(rawA), protocol.ID(rawB), true
}

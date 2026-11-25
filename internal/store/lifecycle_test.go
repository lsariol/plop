package store_test

import (
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/lsariol/plop/internal/store"
	"github.com/lsariol/plop/internal/testutil"
)

type lifecycle struct {
	s    *store.Store
	pool *pgxpool.Pool
	dir  string
}

func newLifecycle(t *testing.T, users ...string) lifecycle {
	t.Helper()
	pool := testutil.NewTestDB(t)
	dir := t.TempDir()
	s := store.New(pool, dir, slog.Default())
	for _, u := range users {
		seedUser(t, s, u)
	}
	return lifecycle{s: s, pool: pool, dir: dir}
}

// save stores a one-file payload and returns its id.
func (l lifecycle) save(t *testing.T, user string, expires time.Time) string {
	t.Helper()
	id := uuid.NewString()
	err := l.s.SavePayload(context.Background(), store.Payload{ID: id, ExpiresAt: expires, UserID: user},
		[]store.UploadedFile{{Name: "a.txt", Reader: strings.NewReader("x")}})
	if err != nil {
		t.Fatalf("save payload: %v", err)
	}
	return id
}

func (l lifecycle) status(t *testing.T, id, user string) string {
	t.Helper()
	st, err := l.s.PayloadStatus(context.Background(), id, user)
	if err != nil {
		t.Fatalf("status of %s: %v", id, err)
	}
	return st
}

func (l lifecycle) filesExist(id string) bool {
	_, err := os.Stat(filepath.Join(l.dir, id))
	return err == nil
}

func TestMarkDeliveredIsIdempotent(t *testing.T) {
	l := newLifecycle(t, "alice")
	ctx := context.Background()
	id := l.save(t, "alice", time.Now().Add(time.Hour))

	newly, err := l.s.MarkDelivered(ctx, id, "alice")
	if err != nil || !newly {
		t.Fatalf("first ack: newly=%v err=%v", newly, err)
	}
	newly, err = l.s.MarkDelivered(ctx, id, "alice")
	if err != nil || newly {
		t.Errorf("second ack: newly=%v err=%v, want false, nil", newly, err)
	}
	if st := l.status(t, id, "alice"); st != "delivered" {
		t.Errorf("status = %q", st)
	}
	if l.filesExist(id) {
		t.Error("files still on disk after delivery")
	}
	var acked bool
	l.pool.QueryRow(ctx, `SELECT acked FROM payloads WHERE id = $1`, id).Scan(&acked)
	if !acked {
		t.Error("acked is false; an older release would deliver it again after a rollback")
	}
}

func TestRecordFailureGivesUpAfterMaxAttempts(t *testing.T) {
	l := newLifecycle(t, "alice")
	ctx := context.Background()
	id := l.save(t, "alice", time.Now().Add(time.Hour))

	for i := 1; i <= 4; i++ {
		st, err := l.s.RecordFailure(ctx, id, "alice", "disk full")
		if err != nil || st != "queued" {
			t.Fatalf("failure %d: status=%q err=%v, want queued", i, st, err)
		}
	}
	if !l.filesExist(id) {
		t.Fatal("files removed while the payload is still being retried")
	}
	st, err := l.s.RecordFailure(ctx, id, "alice", "disk full")
	if err != nil || st != "failed" {
		t.Fatalf("fifth failure: status=%q err=%v, want failed", st, err)
	}
	if l.filesExist(id) {
		t.Error("files still on disk after giving up")
	}
	if _, err := l.s.MarkDelivered(ctx, id, "alice"); err != store.ErrNotFound {
		t.Errorf("ack of a failed payload: err=%v, want ErrNotFound", err)
	}
}

// An expired payload can't be downloaded or listed as pending, even before the
// cleanup loop has run.
func TestExpiredPayloadIsNotDeliverable(t *testing.T) {
	l := newLifecycle(t, "alice")
	ctx := context.Background()
	id := l.save(t, "alice", time.Now().Add(-time.Minute))

	if _, err := l.s.GetPayload(ctx, id, "alice"); err != store.ErrNotFound {
		t.Errorf("GetPayload: err=%v, want ErrNotFound", err)
	}
	pending, _ := l.s.PendingPayloads(ctx, "alice")
	if len(pending) != 0 {
		t.Errorf("expired payload listed as pending: %+v", pending)
	}
}

func TestExpireThenRemoveFiles(t *testing.T) {
	l := newLifecycle(t, "alice")
	ctx := context.Background()
	old := l.save(t, "alice", time.Now().Add(-2*time.Hour))
	recent := l.save(t, "alice", time.Now().Add(-time.Minute)) // still in the download grace period

	if err := l.s.ExpirePayloads(ctx); err != nil {
		t.Fatal(err)
	}
	if err := l.s.RemoveFinishedFiles(ctx); err != nil {
		t.Fatal(err)
	}
	if st := l.status(t, old, "alice"); st != "expired" || l.filesExist(old) {
		t.Errorf("old payload: status=%q files=%v, want expired and removed", st, l.filesExist(old))
	}
	if st := l.status(t, recent, "alice"); st != "queued" || !l.filesExist(recent) {
		t.Errorf("payload in its grace period: status=%q files=%v, want queued and kept", st, l.filesExist(recent))
	}
}

// Files that couldn't be removed when the payload finished are removed later.
func TestRemoveFinishedFilesRetries(t *testing.T) {
	l := newLifecycle(t, "alice")
	ctx := context.Background()
	id := l.save(t, "alice", time.Now().Add(time.Hour))
	l.s.MarkDelivered(ctx, id, "alice")

	// Simulate a removal that failed: the files are back and not recorded as gone.
	os.MkdirAll(filepath.Join(l.dir, id, "files"), 0o750)
	l.pool.Exec(ctx, `UPDATE payloads SET files_removed_at = NULL WHERE id = $1`, id)

	if err := l.s.RemoveFinishedFiles(ctx); err != nil {
		t.Fatal(err)
	}
	if l.filesExist(id) {
		t.Error("files of a delivered payload were not removed on retry")
	}
}

func TestDeleteOldReceipts(t *testing.T) {
	l := newLifecycle(t, "alice")
	ctx := context.Background()
	old := l.save(t, "alice", time.Now().Add(time.Hour))
	fresh := l.save(t, "alice", time.Now().Add(time.Hour))
	l.s.MarkDelivered(ctx, old, "alice")
	l.s.MarkDelivered(ctx, fresh, "alice")
	l.pool.Exec(ctx, `UPDATE payloads SET finished_at = now() - interval '8 days' WHERE id = $1`, old)

	if err := l.s.DeleteOldReceipts(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := l.s.PayloadStatus(ctx, old, "alice"); err != store.ErrNotFound {
		t.Errorf("8-day-old receipt kept: %v", err)
	}
	if st := l.status(t, fresh, "alice"); st != "delivered" {
		t.Errorf("fresh receipt: status=%q", st)
	}
}

func TestSweepOrphans(t *testing.T) {
	l := newLifecycle(t, "alice")
	ctx := context.Background()
	claimed := l.save(t, "alice", time.Now().Add(time.Hour))

	mkdir := func(name string, age time.Duration) {
		p := filepath.Join(l.dir, name)
		os.MkdirAll(p, 0o750)
		ts := time.Now().Add(-age)
		os.Chtimes(p, ts, ts)
	}
	orphan := uuid.NewString()
	writing := uuid.NewString()
	mkdir(orphan, 2*time.Hour)
	mkdir(writing, time.Minute)
	mkdir("not-a-payload", 2*time.Hour)
	old := time.Now().Add(-2 * time.Hour)
	os.Chtimes(filepath.Join(l.dir, claimed), old, old)

	if err := l.s.SweepOrphans(ctx); err != nil {
		t.Fatal(err)
	}
	if l.filesExist(orphan) {
		t.Error("orphaned payload directory kept")
	}
	for _, keep := range []string{claimed, writing, "not-a-payload"} {
		if !l.filesExist(keep) {
			t.Errorf("%s removed; only old, unclaimed payload directories may be", keep)
		}
	}
}

// Regression: payloads.user_id had no ON DELETE CASCADE, so deleting a user with
// waiting payloads failed.
func TestDeleteUserWithPendingPayloads(t *testing.T) {
	l := newLifecycle(t, "alice", "bob")
	ctx := context.Background()
	mine := l.save(t, "alice", time.Now().Add(time.Hour))
	theirs := l.save(t, "bob", time.Now().Add(time.Hour))
	if _, err := l.s.CreateDesktop(ctx, "alice", "pc"); err != nil {
		t.Fatal(err)
	}

	if err := l.s.DeleteUser(ctx, "alice"); err != nil {
		t.Fatalf("delete user: %v", err)
	}
	if _, err := l.s.PayloadStatus(ctx, mine, "alice"); err != store.ErrNotFound {
		t.Errorf("deleted user's payload row kept: %v", err)
	}
	if l.filesExist(mine) {
		t.Error("deleted user's payload files kept")
	}
	if st := l.status(t, theirs, "bob"); st != "queued" || !l.filesExist(theirs) {
		t.Error("another user's payload was affected")
	}
}

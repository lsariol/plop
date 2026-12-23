package store_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/lsariol/plop/internal/store"
	"github.com/lsariol/plop/internal/testutil"
)

// A login for an unknown user costs as much as for a known one, so timing reveals nothing.
func TestCheckPasswordForAnUnknownUserDoesBcryptWork(t *testing.T) {
	t.Parallel()
	s := store.New(testutil.NewDatabase(t))

	start := time.Now()
	hash, err := s.CheckPassword(context.Background(), "nobody", "whatever-password")
	elapsed := time.Since(start)

	if err != nil || hash != "" {
		t.Fatalf("CheckPassword(unknown) = %q, %v; want none", hash, err)
	}
	// bcrypt at cost 12 takes well over 100ms; a plain "no rows" return takes ~1ms.
	if elapsed < 50*time.Millisecond {
		t.Errorf("an unknown user was answered in %v; expected bcrypt-level delay", elapsed)
	}
}

func TestInsertUserRejectsCaseInsensitiveDuplicate(t *testing.T) {
	t.Parallel()
	pool := testutil.NewDatabase(t)
	ctx := context.Background()

	if err := store.InsertUser(ctx, pool, "Alice", "hash"); err != nil {
		t.Fatalf("insert Alice: %v", err)
	}
	if err := store.InsertUser(ctx, pool, "alice", "hash"); !errors.Is(err, store.ErrUserExists) {
		t.Errorf("insert alice after Alice: err = %v, want ErrUserExists", err)
	}
	if err := store.InsertUser(ctx, pool, "bob", "hash"); err != nil {
		t.Errorf("insert bob: %v", err)
	}
}

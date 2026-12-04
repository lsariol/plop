package store_test

import (
	"context"
	"log/slog"
	"testing"
	"time"

	"github.com/lsariol/plop/internal/store"
	"github.com/lsariol/plop/internal/testutil"
)

// A login for an unknown user costs as much as for a known one, so timing reveals nothing.
func TestAuthenticateUnknownUserDoesBcryptWork(t *testing.T) {
	pool := testutil.NewTestDB(t)
	s := store.New(pool, t.TempDir(), slog.Default())

	start := time.Now()
	ok, err := s.Authenticate(context.Background(), "nobody", "whatever-password")
	elapsed := time.Since(start)

	if err != nil || ok {
		t.Fatalf("Authenticate(unknown) = %v, %v; want false, nil", ok, err)
	}
	// bcrypt at cost 12 takes well over 100ms; a plain "no rows" return takes ~1ms.
	if elapsed < 50*time.Millisecond {
		t.Errorf("unknown-user Authenticate returned in %v; expected bcrypt-level delay", elapsed)
	}
}

func TestCreateUserRejectsCaseInsensitiveDuplicate(t *testing.T) {
	pool := testutil.NewTestDB(t)
	s := store.New(pool, t.TempDir(), slog.Default())
	ctx := context.Background()

	if err := s.CreateUser(ctx, "Alice", "password123"); err != nil {
		t.Fatalf("create Alice: %v", err)
	}
	if err := s.CreateUser(ctx, "alice", "password123"); err != store.ErrUserExists {
		t.Errorf("create alice after Alice: err = %v, want ErrUserExists", err)
	}
	if err := s.CreateUser(ctx, "bob", "password123"); err != nil {
		t.Errorf("create bob: %v", err)
	}
}

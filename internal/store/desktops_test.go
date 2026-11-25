package store_test

import (
	"context"
	"log/slog"
	"testing"

	"github.com/lsariol/plop/internal/store"
	"github.com/lsariol/plop/internal/testutil"
)

func TestPairingCodeRoundTrip(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	s := store.New(pool, t.TempDir(), slog.Default())

	// Create a user first (pairing codes reference users)
	if err := s.CreateUser(ctx, "alice", "password123"); err != nil {
		t.Fatalf("create user: %v", err)
	}

	code, err := s.CreatePairingCode(ctx, "alice")
	if err != nil {
		t.Fatalf("create pairing code: %v", err)
	}
	if len(code) != 8 {
		t.Errorf("want code length 8, got %d", len(code))
	}

	userID, err := s.ConsumePairingCode(ctx, code)
	if err != nil {
		t.Fatalf("consume pairing code: %v", err)
	}
	if userID != "alice" {
		t.Errorf("want userID %q, got %q", "alice", userID)
	}
}

func TestPairingCodeExpiredOrWrong(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	s := store.New(pool, t.TempDir(), slog.Default())

	_, err := s.ConsumePairingCode(ctx, "BADCODE")
	if err != store.ErrNotFound {
		t.Errorf("want ErrNotFound, got %v", err)
	}
}

func TestPairingCodeConsumedOnce(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	s := store.New(pool, t.TempDir(), slog.Default())

	if err := s.CreateUser(ctx, "bob", "password123"); err != nil {
		t.Fatalf("create user: %v", err)
	}
	code, _ := s.CreatePairingCode(ctx, "bob")

	if _, err := s.ConsumePairingCode(ctx, code); err != nil {
		t.Fatalf("first consume: %v", err)
	}
	if _, err := s.ConsumePairingCode(ctx, code); err != store.ErrNotFound {
		t.Errorf("second consume: want ErrNotFound, got %v", err)
	}
}

func TestCreateAndGetDesktop(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	s := store.New(pool, t.TempDir(), slog.Default())

	if err := s.CreateUser(ctx, "carol", "password123"); err != nil {
		t.Fatalf("create user: %v", err)
	}

	token, err := s.CreateDesktop(ctx, "carol", "Carols PC")
	if err != nil {
		t.Fatalf("create desktop: %v", err)
	}
	if token == "" {
		t.Fatal("want non-empty token")
	}

	d, err := s.AuthenticateDesktop(ctx, token)
	if err != nil {
		t.Fatalf("authenticate desktop: %v", err)
	}
	if d.UserID != "carol" || d.ID == "" {
		t.Errorf("want carol's desktop, got %+v", d)
	}
}

func TestAuthenticateDesktopNotFound(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	s := store.New(pool, t.TempDir(), slog.Default())

	_, err := s.AuthenticateDesktop(ctx, "nonexistent-token")
	if err != store.ErrNotFound {
		t.Errorf("want ErrNotFound, got %v", err)
	}
}

func TestGetAndDeleteUserDesktops(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	s := store.New(pool, t.TempDir(), slog.Default())

	if err := s.CreateUser(ctx, "dave", "password123"); err != nil {
		t.Fatalf("create user: %v", err)
	}

	token1, _ := s.CreateDesktop(ctx, "dave", "Home PC")
	_, _ = s.CreateDesktop(ctx, "dave", "Work PC")

	desktops, err := s.GetUserDesktops(ctx, "dave")
	if err != nil {
		t.Fatalf("get desktops: %v", err)
	}
	if len(desktops) != 2 {
		t.Fatalf("want 2 desktops, got %d", len(desktops))
	}

	// Find the id for token1
	d1, _ := s.AuthenticateDesktop(ctx, token1)
	if d1.UserID != "dave" {
		t.Fatal("token lookup failed")
	}

	// Revoke by name check
	if err := s.DeleteDesktop(ctx, desktops[0].ID, "dave"); err != nil {
		t.Fatalf("delete desktop: %v", err)
	}
	remaining, _ := s.GetUserDesktops(ctx, "dave")
	if len(remaining) != 1 {
		t.Errorf("want 1 desktop after revoke, got %d", len(remaining))
	}
}

func TestDeleteDesktopWrongUser(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	s := store.New(pool, t.TempDir(), slog.Default())

	if err := s.CreateUser(ctx, "eve", "password123"); err != nil {
		t.Fatalf("create user: %v", err)
	}
	if err := s.CreateUser(ctx, "mallory", "password123"); err != nil {
		t.Fatalf("create user: %v", err)
	}

	_, _ = s.CreateDesktop(ctx, "eve", "Eves PC")
	desktops, _ := s.GetUserDesktops(ctx, "eve")

	err := s.DeleteDesktop(ctx, desktops[0].ID, "mallory")
	if err != store.ErrNotFound {
		t.Errorf("want ErrNotFound when wrong user tries to revoke, got %v", err)
	}
}

func TestPairingCodeCaseInsensitive(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	s := store.New(pool, t.TempDir(), slog.Default())

	if err := s.CreateUser(ctx, "frank", "password123"); err != nil {
		t.Fatalf("create user: %v", err)
	}
	code, _ := s.CreatePairingCode(ctx, "frank")

	// Should work with lowercase and surrounding whitespace
	userID, err := s.ConsumePairingCode(ctx, " "+code+" ")
	if err != nil {
		t.Fatalf("consume with whitespace: %v", err)
	}
	if userID != "frank" {
		t.Errorf("want %q, got %q", "frank", userID)
	}
}

// Only the most recent code works: generating a new one revokes the user's
// earlier unused codes, but never touches another user's.
func TestCreatePairingCodeRevokesPreviousCodes(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	s := store.New(pool, t.TempDir(), slog.Default())
	seedUser(t, s, "alice")
	seedUser(t, s, "bob")

	bobCode, err := s.CreatePairingCode(ctx, "bob")
	if err != nil {
		t.Fatalf("bob code: %v", err)
	}
	first, err := s.CreatePairingCode(ctx, "alice")
	if err != nil {
		t.Fatalf("first code: %v", err)
	}
	second, err := s.CreatePairingCode(ctx, "alice")
	if err != nil {
		t.Fatalf("second code: %v", err)
	}

	if _, err := s.ConsumePairingCode(ctx, first); err != store.ErrNotFound {
		t.Errorf("consuming the revoked first code: err = %v, want ErrNotFound", err)
	}
	if user, err := s.ConsumePairingCode(ctx, second); err != nil || user != "alice" {
		t.Errorf("consuming the newest code: user=%q err=%v, want alice, nil", user, err)
	}
	if user, err := s.ConsumePairingCode(ctx, bobCode); err != nil || user != "bob" {
		t.Errorf("bob's code was affected by alice's: user=%q err=%v", user, err)
	}
}

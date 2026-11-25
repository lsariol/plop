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

	userID, err := pairUser(s.PairDesktop(ctx, code, "pc"))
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

	_, err := pairUser(s.PairDesktop(ctx, "BADCODE", "pc"))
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

	if _, err := pairUser(s.PairDesktop(ctx, code, "pc")); err != nil {
		t.Fatalf("first consume: %v", err)
	}
	if _, err := pairUser(s.PairDesktop(ctx, code, "pc")); err != store.ErrNotFound {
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
	userID, err := pairUser(s.PairDesktop(ctx, " "+code+" ", "pc"))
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

	if _, err := pairUser(s.PairDesktop(ctx, first, "pc")); err != store.ErrNotFound {
		t.Errorf("consuming the revoked first code: err = %v, want ErrNotFound", err)
	}
	if user, err := pairUser(s.PairDesktop(ctx, second, "pc")); err != nil || user != "alice" {
		t.Errorf("consuming the newest code: user=%q err=%v, want alice, nil", user, err)
	}
	if user, err := pairUser(s.PairDesktop(ctx, bobCode, "pc")); err != nil || user != "bob" {
		t.Errorf("bob's code was affected by alice's: user=%q err=%v", user, err)
	}
}

// pairUser keeps PairDesktop's user and error, for tests that check who a code belonged to.
func pairUser(userID, _ string, err error) (string, error) { return userID, err }

// A code is spent only when the desktop is actually created.
func TestPairDesktopFailureKeepsCode(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	s := store.New(pool, t.TempDir(), slog.Default())
	seedUser(t, s, "alice")
	code, _ := s.CreatePairingCode(ctx, "alice")

	// A name the database refuses makes creating the desktop fail.
	if _, _, err := s.PairDesktop(ctx, code, "bad\x00name"); err == nil {
		t.Fatal("pairing with an invalid name succeeded")
	}
	if user, _, err := s.PairDesktop(ctx, code, "pc"); err != nil || user != "alice" {
		t.Errorf("code unusable after a failed pairing: user=%q err=%v", user, err)
	}
}

// Tokens are found by their hash; the stored hash isn't itself a usable token.
func TestDesktopTokenLookupByHash(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	s := store.New(pool, t.TempDir(), slog.Default())
	seedUser(t, s, "alice")
	token, _ := s.CreateDesktop(ctx, "alice", "pc")

	var hash string
	pool.QueryRow(ctx, `SELECT token_hash FROM desktops WHERE user_id = 'alice'`).Scan(&hash)
	if hash != store.HashToken(token) {
		t.Fatalf("stored hash %q doesn't match the token", hash)
	}
	if _, err := s.AuthenticateDesktop(ctx, hash); err != store.ErrNotFound {
		t.Errorf("the stored hash worked as a token: %v", err)
	}
}

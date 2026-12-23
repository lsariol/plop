package site

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/lsariol/plop/internal/config"
	"github.com/lsariol/plop/internal/testutil"
)

func TestHealth(t *testing.T) {
	h := New(testutil.NewDatabase(t), config.Config{PayloadDir: t.TempDir()}, slog.New(slog.DiscardHandler))
	if rec := get(http.HandlerFunc(h.Health), "/health"); rec.Code != http.StatusOK {
		t.Errorf("status %d %s, want 200", rec.Code, rec.Body)
	}
	h.cfg.PayloadDir += "/missing"
	if rec := get(http.HandlerFunc(h.Health), "/health"); rec.Code != http.StatusServiceUnavailable {
		t.Errorf("without the payload folder: status %d, want 503", rec.Code)
	}
}

// A health check that fails because the database is down leaves its cause in the log.
func TestDatabaseOutageIsLogged(t *testing.T) {
	pool, err := pgxpool.New(context.Background(), "postgres://nobody@127.0.0.1:1/none?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

	var logged bytes.Buffer
	h := New(pool, config.Config{PayloadDir: t.TempDir()}, slog.New(slog.NewTextHandler(&logged, nil)))
	w := httptest.NewRecorder()
	h.Health(w, httptest.NewRequest("GET", "/health", nil))
	if w.Code != http.StatusServiceUnavailable {
		t.Errorf("status %d, want 503", w.Code)
	}
	if !strings.Contains(logged.String(), "level=ERROR") || !strings.Contains(logged.String(), "database: ") {
		t.Errorf("the outage isn't logged: %q", logged.String())
	}
}

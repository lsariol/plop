package api

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/lsariol/plop/internal/auth"
	"github.com/lsariol/plop/internal/config"
	"github.com/lsariol/plop/internal/store"
)

// A request that fails because the database is down leaves its cause in the log.
func TestDatabaseOutageIsLogged(t *testing.T) {
	pool, err := pgxpool.New(context.Background(), "postgres://nobody@127.0.0.1:1/none?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

	var logged bytes.Buffer
	log := slog.New(slog.NewTextHandler(&logged, nil))
	s := store.New(pool, t.TempDir(), log)
	unreachable := http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("the request was let through") })
	h := New(pool, nil, nil, s, nil, config.Config{PayloadDir: t.TempDir()}, log)

	for name, tt := range map[string]struct {
		handler http.Handler
		status  int
	}{
		"session": {auth.RequireSession(s, log, unreachable), http.StatusInternalServerError},
		"desktop": {auth.RequireDesktopToken(s, log, unreachable), http.StatusInternalServerError},
		"health":  {http.HandlerFunc(h.Health), http.StatusServiceUnavailable},
	} {
		logged.Reset()
		r := httptest.NewRequest("GET", "/", nil)
		r.AddCookie(&http.Cookie{Name: "session", Value: "made-up"})
		r.Header.Set("Authorization", "Bearer made-up")
		w := httptest.NewRecorder()
		tt.handler.ServeHTTP(w, r)
		if w.Code != tt.status {
			t.Errorf("%s: status %d, want %d", name, w.Code, tt.status)
		}
		if !strings.Contains(logged.String(), "level=ERROR") || !strings.Contains(logged.String(), "database: ") {
			t.Errorf("%s: the outage isn't logged: %q", name, logged.String())
		}
	}
}

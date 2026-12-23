package api

import (
	"bytes"
	"context"
	"log/slog"
	"mime/multipart"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/lsariol/plop/internal/auth"
	"github.com/lsariol/plop/internal/config"
	"github.com/lsariol/plop/internal/notify"
	"github.com/lsariol/plop/internal/sse"
	"github.com/lsariol/plop/internal/store"
	"github.com/lsariol/plop/internal/testutil"
	"github.com/lsariol/plop/internal/v1/storage"
)

// testServer is a wired Handler behind the real routes, on TEST_DATABASE_URL; tests skip without it.
type testServer struct {
	*httptest.Server
	store      *store.Store
	hub        *notify.Hub
	payloadDir string
	cfg        config.Config
	sse        *sse.Hub
	pool       *pgxpool.Pool
}

func newTestServer(t *testing.T, mutate ...func(*config.Config)) *testServer {
	return newTestServerWith(t, nil, mutate...)
}

// newTestServerWith is newTestServer with a hook to adjust the http.Server, such as its timeouts.
func newTestServerWith(t *testing.T, srvMutate func(*http.Server), mutate ...func(*config.Config)) *testServer {
	t.Helper()
	pool := testutil.NewTestDB(t)

	payloadDir := t.TempDir()
	cfg := config.Config{
		PayloadDir:     payloadDir,
		MaxUploadBytes: 5 << 20,
		PayloadTTL:     time.Hour,
	}
	for _, m := range mutate {
		m(&cfg)
	}

	s := store.New(pool, cfg.PayloadDir, slog.Default())
	hub := notify.NewHub(slog.Default())
	sseHub := sse.NewHub()
	h := New(pool, hub, sseHub, s, storage.New(pool, cfg.PayloadDir, time.Now, slog.Default()).SignOutEverywhere, cfg, slog.Default())

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)

	mux := http.NewServeMux()
	RegisterRoutes(mux, h, ctx,
		func(next http.Handler) http.Handler { return auth.RequireSession(s, slog.Default(), next) },
		func(next http.Handler) http.Handler { return auth.RequireDesktopToken(s, slog.Default(), next) },
	)

	srv := httptest.NewUnstartedServer(Middleware(cfg.PublicOrigin, slog.Default(), mux))
	if srvMutate != nil {
		srvMutate(srv.Config)
	}
	srv.Start()
	t.Cleanup(srv.Close)
	return &testServer{Server: srv, store: s, hub: hub, payloadDir: payloadDir, cfg: cfg, sse: sseHub, pool: pool}
}

// client returns an HTTP client with its own cookie jar that doesn't follow redirects.
func (ts *testServer) client(t *testing.T) *http.Client {
	t.Helper()
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatalf("cookie jar: %v", err)
	}
	return &http.Client{
		Jar: jar,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

// createUser inserts a user directly through the store.
func (ts *testServer) createUser(t *testing.T, username, password string) {
	t.Helper()
	if err := ts.store.CreateUser(context.Background(), username, password); err != nil {
		t.Fatalf("create user %q: %v", username, err)
	}
}

// pair pairs a desktop for an existing user and returns it.
func (ts *testServer) pair(t *testing.T, user string) store.Desktop {
	t.Helper()
	token, err := ts.store.CreateDesktop(context.Background(), user, "pc")
	if err != nil {
		t.Fatalf("pair desktop: %v", err)
	}
	return ts.desktopOf(t, token)
}

// desktopOf returns the desktop a token belongs to.
func (ts *testServer) desktopOf(t *testing.T, token string) store.Desktop {
	t.Helper()
	d, err := ts.store.AuthenticateDesktop(context.Background(), token)
	if err != nil {
		t.Fatalf("authenticate desktop: %v", err)
	}
	return d
}

// loggedInClient creates a user and returns a client holding a valid session.
func (ts *testServer) loggedInClient(t *testing.T, username, password string) *http.Client {
	t.Helper()
	ts.createUser(t, username, password)
	c := ts.client(t)
	resp, err := c.Post(ts.URL+"/auth/login", "application/json",
		bytes.NewBufferString(`{"username":"`+username+`","password":"`+password+`"}`))
	if err != nil {
		t.Fatalf("login request: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("login status = %d, want 200", resp.StatusCode)
	}
	return c
}

type uploadFile struct {
	name    string
	content string
}

// uploadRequest builds a POST /upload request with the given text, tags and files.
func (ts *testServer) uploadRequest(t *testing.T, text, tags string, files ...uploadFile) *http.Request {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	mw.WriteField("text", text)
	mw.WriteField("tags", tags)
	for _, f := range files {
		fw, err := mw.CreateFormFile("files", f.name)
		if err != nil {
			t.Fatalf("create form file: %v", err)
		}
		fw.Write([]byte(f.content))
	}
	mw.Close()

	req, err := http.NewRequest("POST", ts.URL+"/upload", &body)
	if err != nil {
		t.Fatalf("build upload request: %v", err)
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	return req
}

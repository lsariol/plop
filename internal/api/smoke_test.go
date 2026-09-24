package api

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	"github.com/lsariol/plop/internal/config"
)

func TestLogin(t *testing.T) {
	ts := newTestServer(t)
	ts.createUser(t, "alice", "correct-horse")

	post := func(body string) *http.Response {
		t.Helper()
		resp, err := ts.client(t).Post(ts.URL+"/auth/login", "application/json", bytes.NewBufferString(body))
		if err != nil {
			t.Fatalf("login request: %v", err)
		}
		resp.Body.Close()
		return resp
	}

	if got := post(`{"username":"alice","password":"wrong"}`).StatusCode; got != http.StatusUnauthorized {
		t.Errorf("wrong password: status = %d, want 401", got)
	}
	if got := post(`{"username":"nobody","password":"whatever"}`).StatusCode; got != http.StatusUnauthorized {
		t.Errorf("unknown user: status = %d, want 401", got)
	}

	resp := post(`{"username":"alice","password":"correct-horse"}`)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("valid login: status = %d, want 200", resp.StatusCode)
	}
	var session *http.Cookie
	for _, c := range resp.Cookies() {
		if c.Name == "session" {
			session = c
		}
	}
	if session == nil || session.Value == "" || !session.HttpOnly {
		t.Errorf("expected non-empty HttpOnly session cookie, got %+v", session)
	}
}

func TestRegisterDisabledByDefault(t *testing.T) {
	ts := newTestServer(t)
	resp, err := ts.client(t).Post(ts.URL+"/auth/register", "application/json",
		bytes.NewBufferString(`{"username":"bob","password":"long-enough-pw"}`))
	if err != nil {
		t.Fatalf("register request: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Errorf("status = %d, want 403", resp.StatusCode)
	}

	ts = newTestServer(t, func(c *config.Config) { c.AllowRegistration = true })
	resp, err = ts.client(t).Post(ts.URL+"/auth/register", "application/json",
		bytes.NewBufferString(`{"username":"bob","password":"long-enough-pw"}`))
	if err != nil {
		t.Fatalf("register request: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Errorf("with registration enabled: status = %d, want 201", resp.StatusCode)
	}
}

// Documents current behaviour: unauthenticated requests are redirected to
// /login (a 302, not a 401 — see the Stage 1 plan).
func TestUploadRequiresSession(t *testing.T) {
	ts := newTestServer(t)
	resp, err := ts.client(t).Do(ts.uploadRequest(t, "hi", ""))
	if err != nil {
		t.Fatalf("upload request: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusFound || resp.Header.Get("Location") != "/login" {
		t.Errorf("status = %d, Location = %q; want 302 to /login", resp.StatusCode, resp.Header.Get("Location"))
	}
}

func TestUploadStoresPayload(t *testing.T) {
	ts := newTestServer(t)
	c := ts.loggedInClient(t, "alice", "correct-horse")

	resp, err := c.Do(ts.uploadRequest(t, "hello there", "work, photos",
		uploadFile{"notes.txt", "file body"}))
	if err != nil {
		t.Fatalf("upload request: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("status = %d, want 202", resp.StatusCode)
	}

	var out struct {
		ID               string `json:"id"`
		DesktopConnected bool   `json:"desktop_connected"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if out.ID == "" {
		t.Error("response id is empty")
	}
	if out.DesktopConnected {
		t.Error("desktop_connected = true with no desktop connected")
	}

	pending, err := ts.store.PendingPayloads(context.Background(), "alice")
	if err != nil {
		t.Fatalf("pending payloads: %v", err)
	}
	if len(pending) != 1 {
		t.Fatalf("pending = %d payloads, want 1", len(pending))
	}
	p := pending[0]
	if p.ID != out.ID || p.Text != "hello there" || p.FileCount != 2 {
		t.Errorf("unexpected pending payload: %+v", p)
	}
	if len(p.Tags) != 2 || p.Tags[0] != "work" || p.Tags[1] != "photos" {
		t.Errorf("tags = %v, want [work photos]", p.Tags)
	}

	for name, want := range map[string]string{"message.txt": "hello there", "notes.txt": "file body"} {
		got, err := os.ReadFile(filepath.Join(ts.payloadDir, out.ID, "files", name))
		if err != nil || string(got) != want {
			t.Errorf("%s on disk = %q, err %v; want %q", name, got, err, want)
		}
	}
}

func TestUploadRejectsOversizedBody(t *testing.T) {
	ts := newTestServer(t, func(c *config.Config) { c.MaxUploadBytes = 1 << 10 })
	c := ts.loggedInClient(t, "alice", "correct-horse")

	big := string(bytes.Repeat([]byte("x"), 4<<10))
	resp, err := c.Do(ts.uploadRequest(t, "", "", uploadFile{"big.bin", big}))
	if err != nil {
		t.Fatalf("upload request: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Errorf("status = %d, want 413", resp.StatusCode)
	}
}

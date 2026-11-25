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

// Unauthenticated API calls get a 401 JSON body; only page navigations are
// redirected to /login. (A redirect would hand fetch() the login page as a 200.)
func TestUploadRequiresSession(t *testing.T) {
	ts := newTestServer(t)
	resp, err := ts.client(t).Do(ts.uploadRequest(t, "hi", ""))
	if err != nil {
		t.Fatalf("upload request: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", resp.StatusCode)
	}
	var out struct {
		Error string `json:"error"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil || out.Error == "" {
		t.Errorf("want JSON error body, got err=%v error=%q", err, out.Error)
	}
}

func TestSessionRedirectOnlyForPageNavigations(t *testing.T) {
	ts := newTestServer(t)
	c := ts.client(t)

	get := func(path string, headers map[string]string) *http.Response {
		t.Helper()
		req, _ := http.NewRequest("GET", ts.URL+path, nil)
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		resp, err := c.Do(req)
		if err != nil {
			t.Fatalf("GET %s: %v", path, err)
		}
		resp.Body.Close()
		return resp
	}

	if resp := get("/app", map[string]string{"Sec-Fetch-Mode": "navigate"}); resp.StatusCode != http.StatusFound || resp.Header.Get("Location") != "/login" {
		t.Errorf("navigate: status = %d, Location = %q; want 302 to /login", resp.StatusCode, resp.Header.Get("Location"))
	}
	if resp := get("/app", map[string]string{"Accept": "text/html,application/xhtml+xml"}); resp.StatusCode != http.StatusFound {
		t.Errorf("html Accept without Sec-Fetch-Mode: status = %d, want 302", resp.StatusCode)
	}
	if resp := get("/desktops", map[string]string{"Sec-Fetch-Mode": "cors", "Accept": "*/*"}); resp.StatusCode != http.StatusUnauthorized {
		t.Errorf("fetch to /desktops: status = %d, want 401", resp.StatusCode)
	}
	if resp := get("/events", map[string]string{"Accept": "text/event-stream"}); resp.StatusCode != http.StatusUnauthorized {
		t.Errorf("EventSource to /events: status = %d, want 401", resp.StatusCode)
	}
}

// A wrong current password is 403, so it can't be confused with an expired
// session (401) by the frontend.
func TestChangePasswordWrongCurrentIs403(t *testing.T) {
	ts := newTestServer(t)
	c := ts.loggedInClient(t, "alice", "correct-horse")

	req, _ := http.NewRequest("PUT", ts.URL+"/auth/password",
		bytes.NewBufferString(`{"current_password":"wrong","new_password":"another-long-pw"}`))
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.Do(req)
	if err != nil {
		t.Fatalf("change password: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Errorf("status = %d, want 403", resp.StatusCode)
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

	pending, err := ts.store.PendingPayloads(context.Background(), ts.pair(t, "alice"))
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

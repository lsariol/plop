package api

import (
	"bytes"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/lsariol/plop/internal/config"
	"github.com/lsariol/plop/internal/store"
)

func TestUsernamePattern(t *testing.T) {
	tests := []struct {
		name string
		ok   bool
	}{
		{"ab", true},
		{"alice", true},
		{"a.b-c_d9", true},
		{"9lives", true},
		{strings.Repeat("a", 40), true},
		{"a", false},
		{"", false},
		{strings.Repeat("a", 41), false},
		{"Alice", false},
		{"has space", false},
		{".leading", false},
		{"-leading", false},
		{"_leading", false},
		{"emoji😀", false},
		{"ünïcode", false},
		{"semi;colon", false},
		{"new\nline", false},
	}
	for _, tt := range tests {
		if got := store.UsernameProblem(tt.name) == ""; got != tt.ok {
			t.Errorf("UsernameProblem(%q) accepted = %v, want %v", tt.name, got, tt.ok)
		}
	}
}

func TestPasswordProblem(t *testing.T) {
	tests := []struct {
		pw      string
		wantErr bool
	}{
		{strings.Repeat("a", 7), true},
		{strings.Repeat("a", 8), false},
		{strings.Repeat("a", 72), false},
		{strings.Repeat("a", 73), true},
		{strings.Repeat("é", 37), true}, // 74 bytes: the limit is bytes, not characters
	}
	for _, tt := range tests {
		if got := store.PasswordProblem(tt.pw) != ""; got != tt.wantErr {
			t.Errorf("PasswordProblem(%d bytes) problem = %v, want %v", len(tt.pw), got, tt.wantErr)
		}
	}
}

func register(t *testing.T, ts *testServer, username, password string) int {
	t.Helper()
	resp, err := ts.client(t).Post(ts.URL+"/auth/register", "application/json",
		bytes.NewBufferString(`{"username":"`+username+`","password":"`+password+`"}`))
	if err != nil {
		t.Fatalf("register request: %v", err)
	}
	resp.Body.Close()
	return resp.StatusCode
}

func TestRegisterEnforcesUsernameRules(t *testing.T) {
	ts := newTestServer(t, func(c *config.Config) { c.AllowRegistration = true })
	// A pre-existing mixed-case account (created before the lowercase rule).
	ts.createUser(t, "Alice", "correct-horse")

	if got := register(t, ts, "Bob", "long-enough-pw"); got != http.StatusBadRequest {
		t.Errorf("uppercase username: status = %d, want 400", got)
	}
	if got := register(t, ts, "alice", "long-enough-pw"); got != http.StatusConflict {
		t.Errorf("username differing only by case from an existing one: status = %d, want 409", got)
	}
	if got := register(t, ts, "bob", "long-enough-pw"); got != http.StatusCreated {
		t.Errorf("valid username: status = %d, want 201", got)
	}
}

func TestRegisterPasswordLimits(t *testing.T) {
	ts := newTestServer(t, func(c *config.Config) { c.AllowRegistration = true })

	if got := register(t, ts, "longpw", strings.Repeat("a", 73)); got != http.StatusBadRequest {
		t.Errorf("73-byte password: status = %d, want 400 (bcrypt rejects >72 bytes)", got)
	}
	if got := register(t, ts, "okpw", strings.Repeat("a", 72)); got != http.StatusCreated {
		t.Errorf("72-byte password: status = %d, want 201", got)
	}
}

func TestChangePasswordRejectsOverlongNewPassword(t *testing.T) {
	ts := newTestServer(t)
	c := ts.loggedInClient(t, "alice", "correct-horse")

	req, _ := http.NewRequest("PUT", ts.URL+"/auth/password",
		bytes.NewBufferString(`{"current_password":"correct-horse","new_password":"`+strings.Repeat("a", 73)+`"}`))
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.Do(req)
	if err != nil {
		t.Fatalf("change password: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", resp.StatusCode)
	}
}

// The sign-up page and links follow ALLOW_REGISTRATION.
func TestRegistrationPageFollowsSetting(t *testing.T) {
	for _, open := range []bool{false, true} {
		ts := newTestServer(t, func(c *config.Config) { c.AllowRegistration = open })
		client := ts.client(t)

		resp, err := client.Get(ts.URL + "/create-account")
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		want := http.StatusFound
		if open {
			want = http.StatusOK
		}
		if resp.StatusCode != want {
			t.Errorf("open=%v: /create-account status = %d, want %d", open, resp.StatusCode, want)
		}

		var body struct{ Open bool }
		resp, err = client.Get(ts.URL + "/auth/registration")
		if err != nil {
			t.Fatal(err)
		}
		json.NewDecoder(resp.Body).Decode(&body)
		resp.Body.Close()
		if body.Open != open {
			t.Errorf("/auth/registration open = %v, want %v", body.Open, open)
		}
	}
}

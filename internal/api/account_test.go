package api

import (
	"context"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lsariol/plop/internal/store"
)

// Regression: deleting an account with a payload still waiting failed with a
// foreign-key error (500), because payloads didn't cascade with their user.
func TestDeleteAccountWithPendingPayload(t *testing.T) {
	ts := newTestServer(t)
	client := ts.loggedInClient(t, "alice", "correct-horse")
	id := "pending-payload"
	err := ts.store.SavePayload(context.Background(), store.Payload{ID: id, ExpiresAt: time.Now().Add(time.Hour), UserID: "alice"},
		[]store.UploadedFile{{Name: "a.txt", Reader: strings.NewReader("x")}})
	if err != nil {
		t.Fatal(err)
	}

	req, _ := http.NewRequest("DELETE", ts.URL+"/auth/account", strings.NewReader(`{"password":"correct-horse"}`))
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", resp.StatusCode)
	}
	if _, err := os.Stat(filepath.Join(ts.payloadDir, id)); !os.IsNotExist(err) {
		t.Error("the deleted account's payload files are still on disk")
	}
}

// Changing the password ends every other session; the browser that changed it
// carries on with a new one.
func TestChangePasswordEndsOtherSessions(t *testing.T) {
	ts := newTestServer(t)
	phone := ts.loggedInClient(t, "alice", "correct-horse")
	laptop := ts.client(t)
	resp, err := laptop.Post(ts.URL+"/auth/login", "application/json",
		strings.NewReader(`{"username":"alice","password":"correct-horse"}`))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()

	req, _ := http.NewRequest("PUT", ts.URL+"/auth/password",
		strings.NewReader(`{"current_password":"correct-horse","new_password":"battery-staple"}`))
	req.Header.Set("Content-Type", "application/json")
	if resp, err = phone.Do(req); err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("change password: status = %d", resp.StatusCode)
	}

	status := func(c *http.Client) int {
		resp, err := c.Get(ts.URL + "/desktops")
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		return resp.StatusCode
	}
	if got := status(laptop); got != http.StatusUnauthorized {
		t.Errorf("other session after password change: status = %d, want 401", got)
	}
	if got := status(phone); got != http.StatusOK {
		t.Errorf("changing browser after password change: status = %d, want 200", got)
	}
}

// Logging out ends the user's open event streams; they reconnect only with a
// valid session.
func TestLogoutEndsEventStream(t *testing.T) {
	ts := newTestServer(t)
	client := ts.loggedInClient(t, "alice", "correct-horse")

	req, _ := http.NewRequest("GET", ts.URL+"/events", nil)
	req.Header.Set("Accept", "text/event-stream")
	stream, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Body.Close()
	ended := make(chan struct{})
	go func() {
		io.Copy(io.Discard, stream.Body)
		close(ended)
	}()

	resp, err := client.Post(ts.URL+"/auth/logout", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	select {
	case <-ended:
	case <-time.After(3 * time.Second):
		t.Fatal("event stream still open after logout")
	}
}

package api

import (
	"context"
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

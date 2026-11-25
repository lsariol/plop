package api

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/lsariol/plop/internal/config"
)

// uploadID performs an upload and returns the status and, on success, the payload id.
func uploadID(t *testing.T, c *http.Client, req *http.Request) (int, string) {
	t.Helper()
	resp, err := c.Do(req)
	if err != nil {
		t.Fatalf("upload request: %v", err)
	}
	defer resp.Body.Close()
	var out struct {
		ID string `json:"id"`
	}
	json.NewDecoder(resp.Body).Decode(&out)
	return resp.StatusCode, out.ID
}

func TestPendingPayloadQuota(t *testing.T) {
	ts := newTestServer(t, func(c *config.Config) { c.MaxPendingPayloads = 2 })
	alice := ts.loggedInClient(t, "alice", "correct-horse")
	bob := ts.loggedInClient(t, "bob", "another-horse")

	_, firstID := uploadID(t, alice, ts.uploadRequest(t, "one", ""))
	if firstID == "" {
		t.Fatal("first upload failed")
	}
	if got, _ := uploadID(t, alice, ts.uploadRequest(t, "two", "")); got != http.StatusAccepted {
		t.Fatalf("second upload: status = %d, want 202", got)
	}
	if got, _ := uploadID(t, alice, ts.uploadRequest(t, "three", "")); got != http.StatusTooManyRequests {
		t.Errorf("third upload: status = %d, want 429", got)
	}
	if n := payloadDirEntries(t, ts); n != 2 {
		t.Errorf("payload dir has %d entries, want 2 (rejected upload must leave nothing)", n)
	}

	// The quota is per user.
	if got, _ := uploadID(t, bob, ts.uploadRequest(t, "bob's", "")); got != http.StatusAccepted {
		t.Errorf("other user's upload: status = %d, want 202", got)
	}

	// Delivery (ack) frees the slot.
	if _, err := ts.store.MarkDelivered(context.Background(), firstID, ts.pair(t, "alice")); err != nil {
		t.Fatalf("ack: %v", err)
	}
	if got, _ := uploadID(t, alice, ts.uploadRequest(t, "four", "")); got != http.StatusAccepted {
		t.Errorf("upload after ack: status = %d, want 202", got)
	}
}

func TestPendingBytesQuota(t *testing.T) {
	ts := newTestServer(t, func(c *config.Config) { c.MaxPendingBytes = 2000 })
	alice := ts.loggedInClient(t, "alice", "correct-horse")

	big := strings.Repeat("x", 1500)
	if got, _ := uploadID(t, alice, ts.uploadRequest(t, "", "", uploadFile{"a.bin", big})); got != http.StatusAccepted {
		t.Fatalf("first upload: status = %d, want 202", got)
	}

	// ~500 bytes of quota remain: a second 1500-byte file must be refused...
	if got, _ := uploadID(t, alice, ts.uploadRequest(t, "", "", uploadFile{"b.bin", big})); got != http.StatusTooManyRequests {
		t.Errorf("over-quota upload: status = %d, want 429", got)
	}
	// ...including when the size is only discovered mid-stream (no Content-Length)...
	req := ts.uploadRequest(t, "", "", uploadFile{"c.bin", big})
	req.ContentLength = -1
	if got, _ := uploadID(t, alice, req); got != http.StatusTooManyRequests {
		t.Errorf("over-quota streamed upload: status = %d, want 429", got)
	}
	if n := payloadDirEntries(t, ts); n != 1 {
		t.Errorf("payload dir has %d entries, want 1 (rejected uploads must leave nothing)", n)
	}
	// ...while a small one still fits.
	if got, _ := uploadID(t, alice, ts.uploadRequest(t, "hi", "")); got != http.StatusAccepted {
		t.Errorf("small upload: status = %d, want 202", got)
	}
}

func TestPendingUsage(t *testing.T) {
	ts := newTestServer(t)
	alice := ts.loggedInClient(t, "alice", "correct-horse")

	uploadID(t, alice, ts.uploadRequest(t, "hello", "", uploadFile{"a.bin", "12345"}))
	uploadID(t, alice, ts.uploadRequest(t, "", "", uploadFile{"b.bin", "123"}))

	count, bytes, err := ts.store.PendingUsage(context.Background(), "alice")
	if err != nil {
		t.Fatalf("pending usage: %v", err)
	}
	// message.txt ("hello" = 5) + a.bin (5) + b.bin (3)
	if count != 2 || bytes != 13 {
		t.Errorf("usage = %d payloads, %d bytes; want 2, 13", count, bytes)
	}

	if count, bytes, _ := ts.store.PendingUsage(context.Background(), "nobody"); count != 0 || bytes != 0 {
		t.Errorf("unknown user usage = %d, %d; want 0, 0", count, bytes)
	}
}

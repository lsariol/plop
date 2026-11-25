package api

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/lsariol/plop/internal/store"
)

// waitDelivered waits for a "delivered" SSE payload for a user, or returns "".
func waitDelivered(events <-chan string, d time.Duration) string {
	select {
	case data := <-events:
		var msg struct {
			ID string `json:"id"`
		}
		json.Unmarshal([]byte(data), &msg)
		return msg.ID
	case <-time.After(d):
		return ""
	}
}

// payloadDelivered reports whether a payload is recorded as delivered, can't be
// downloaded again, and its files are gone.
func payloadDelivered(t *testing.T, ts *testServer, id, user string) bool {
	t.Helper()
	_, err := ts.store.GetPayload(context.Background(), id, user)
	status, _ := ts.store.PayloadStatus(context.Background(), id, user)
	_, statErr := os.Stat(filepath.Join(ts.payloadDir, id))
	return err == store.ErrNotFound && status == "delivered" && os.IsNotExist(statErr)
}

func restAck(t *testing.T, ts *testServer, id, token string) int {
	t.Helper()
	req, _ := http.NewRequest("POST", ts.URL+"/payload/"+id+"/ack", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("ack request: %v", err)
	}
	resp.Body.Close()
	return resp.StatusCode
}

// The REST ack used to delete the payload without telling the browser, which
// was left waiting for a "delivered" event that never came.
func TestRESTAckDeliversPayloadAndNotifiesBrowser(t *testing.T) {
	ts := newTestServer(t)
	id, token := savePayloadFor(t, ts, "alice", "a.txt", "x")
	events, unsubscribe := ts.sse.Subscribe("alice")
	defer unsubscribe()

	if got := restAck(t, ts, id, token); got != http.StatusOK {
		t.Fatalf("ack status = %d, want 200", got)
	}
	if got := waitDelivered(events, 2*time.Second); got != id {
		t.Errorf("delivered event id = %q, want %q", got, id)
	}
	if !payloadDelivered(t, ts, id, "alice") {
		t.Error("payload not recorded as delivered, or its files are still present")
	}
	// Acking again (a retry after a lost response) succeeds without a second event.
	if got := restAck(t, ts, id, token); got != http.StatusOK {
		t.Errorf("second ack status = %d, want 200", got)
	}
	if got := waitDelivered(events, 300*time.Millisecond); got != "" {
		t.Errorf("second ack sent another delivered event for %q", got)
	}
}

func TestAckCannotTouchAnotherUsersPayload(t *testing.T) {
	ts := newTestServer(t)
	id, _ := savePayloadFor(t, ts, "alice", "a.txt", "x")
	_, bobToken := savePayloadFor(t, ts, "bob", "b.txt", "y")
	events, unsubscribe := ts.sse.Subscribe("alice")
	defer unsubscribe()

	if got := restAck(t, ts, id, bobToken); got != http.StatusNotFound {
		t.Errorf("status = %d, want 404", got)
	}
	if got := waitDelivered(events, 300*time.Millisecond); got != "" {
		t.Errorf("alice was notified (%q) of a delivery bob had no right to make", got)
	}
	if _, err := ts.store.GetPayload(context.Background(), id, "alice"); err != nil {
		t.Errorf("alice's payload was affected: %v", err)
	}
}

func dialWS(t *testing.T, ts *testServer, token string) *websocket.Conn {
	t.Helper()
	url := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ws/client"
	conn, resp, err := websocket.DefaultDialer.Dial(url, http.Header{"Authorization": {"Bearer " + token}})
	if err != nil {
		t.Fatalf("dial %s: %v (resp %v)", url, err, resp)
	}
	t.Cleanup(func() { conn.Close() })
	return conn
}

func sendAck(t *testing.T, conn *websocket.Conn, id string, success bool) {
	t.Helper()
	payload, _ := json.Marshal(map[string]any{"id": id, "success": success, "error": "boom"})
	if err := conn.WriteJSON(map[string]any{"type": "ack", "payload": json.RawMessage(payload)}); err != nil {
		t.Fatalf("send ack: %v", err)
	}
}

func TestWSAckDeliversPayloadAndNotifiesBrowser(t *testing.T) {
	ts := newTestServer(t)
	id, token := savePayloadFor(t, ts, "alice", "a.txt", "x")
	events, unsubscribe := ts.sse.Subscribe("alice")
	defer unsubscribe()

	conn := dialWS(t, ts, token)
	sendAck(t, conn, id, true)

	if got := waitDelivered(events, 2*time.Second); got != id {
		t.Fatalf("delivered event id = %q, want %q", got, id)
	}
	if !payloadDelivered(t, ts, id, "alice") {
		t.Error("payload not recorded as delivered, or its files are still present")
	}
}

// A failed delivery keeps the payload so it is retried, and doesn't tell the
// browser it was delivered.
func TestWSNackKeepsPayload(t *testing.T) {
	ts := newTestServer(t)
	id, token := savePayloadFor(t, ts, "alice", "a.txt", "x")
	events, unsubscribe := ts.sse.Subscribe("alice")
	defer unsubscribe()

	conn := dialWS(t, ts, token)
	sendAck(t, conn, id, false)

	if got := waitDelivered(events, 500*time.Millisecond); got != "" {
		t.Errorf("browser told %q was delivered after a nack", got)
	}
	if _, err := ts.store.GetPayload(context.Background(), id, "alice"); err != nil {
		t.Errorf("payload should still exist after a nack: %v", err)
	}
}

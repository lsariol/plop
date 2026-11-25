package api

import (
	"bytes"
	"context"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/lsariol/plop/internal/notify"
)

// pairedDesktop is a desktop with a live, registered WebSocket.
type pairedDesktop struct {
	id, token string
	conn      *websocket.Conn
}

func connectDesktop(t *testing.T, ts *testServer, user string) pairedDesktop {
	t.Helper()
	token, err := ts.store.CreateDesktop(context.Background(), user, "pc")
	if err != nil {
		t.Fatal(err)
	}
	conn := dialWS(t, ts, token)
	// The "pending" reply proves the connection is registered.
	if err := conn.WriteJSON(notify.WSMessage{Type: "hello"}); err != nil {
		t.Fatal(err)
	}
	if msg := readWS(t, conn, 2*time.Second); msg.Type != "pending" {
		t.Fatalf("first message = %q, want pending", msg.Type)
	}
	return pairedDesktop{id: ts.desktopOf(t, token).ID, token: token, conn: conn}
}

// readWS returns the next message, or one with an empty Type on timeout or close.
func readWS(t *testing.T, conn *websocket.Conn, d time.Duration) notify.WSMessage {
	t.Helper()
	conn.SetReadDeadline(time.Now().Add(d))
	var msg notify.WSMessage
	if err := conn.ReadJSON(&msg); err != nil {
		return notify.WSMessage{}
	}
	return msg
}

// sendTo uploads a text message, naming desktopID unless it's empty.
func sendTo(t *testing.T, ts *testServer, client *http.Client, desktopID string) (int, string) {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	mw.WriteField("text", "hi")
	if desktopID != "" {
		mw.WriteField("desktop_id", desktopID)
	}
	mw.Close()
	resp, err := client.Post(ts.URL+"/upload", mw.FormDataContentType(), &body)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var out struct {
		ID        string `json:"id"`
		DesktopID string `json:"desktop_id"`
	}
	json.NewDecoder(resp.Body).Decode(&out)
	if resp.StatusCode == http.StatusAccepted && desktopID != "" && out.DesktopID != desktopID {
		t.Errorf("response desktop_id = %q, want %q", out.DesktopID, desktopID)
	}
	return resp.StatusCode, out.ID
}

func TestSendReachesOnlyTheChosenDesktop(t *testing.T) {
	ts := newTestServer(t)
	client := ts.loggedInClient(t, "alice", "correct-horse")
	home := connectDesktop(t, ts, "alice") // first paired: the default
	work := connectDesktop(t, ts, "alice")

	status, id := sendTo(t, ts, client, work.id)
	if status != http.StatusAccepted {
		t.Fatalf("upload status = %d", status)
	}
	if msg := readWS(t, work.conn, 2*time.Second); msg.Type != "payload_ready" {
		t.Errorf("chosen desktop got %q, want payload_ready", msg.Type)
	}
	if msg := readWS(t, home.conn, 300*time.Millisecond); msg.Type != "" {
		t.Errorf("other desktop was told about the send: %q", msg.Type)
	}
	if resp, _, _ := download(t, ts, id, home.token); resp.StatusCode != http.StatusNotFound {
		t.Errorf("other desktop download status = %d, want 404", resp.StatusCode)
	}
	if got := restAck(t, ts, id, home.token); got != http.StatusNotFound {
		t.Errorf("other desktop ack status = %d, want 404", got)
	}
	if got := restAck(t, ts, id, work.token); got != http.StatusOK {
		t.Errorf("chosen desktop ack status = %d, want 200", got)
	}
}

func TestSendWithoutTargetGoesToDefault(t *testing.T) {
	ts := newTestServer(t)
	client := ts.loggedInClient(t, "alice", "correct-horse")
	home := connectDesktop(t, ts, "alice")
	work := connectDesktop(t, ts, "alice")

	if status, _ := sendTo(t, ts, client, ""); status != http.StatusAccepted {
		t.Fatalf("upload status = %d", status)
	}
	if msg := readWS(t, home.conn, 2*time.Second); msg.Type != "payload_ready" {
		t.Errorf("default desktop got %q, want payload_ready", msg.Type)
	}
	if msg := readWS(t, work.conn, 300*time.Millisecond); msg.Type != "" {
		t.Errorf("non-default desktop was told about the send: %q", msg.Type)
	}
}

func TestSendToAnotherUsersDesktopIsRefused(t *testing.T) {
	ts := newTestServer(t)
	client := ts.loggedInClient(t, "alice", "correct-horse")
	ts.createUser(t, "bob", "correct-horse")
	bobs := connectDesktop(t, ts, "bob")

	if status, _ := sendTo(t, ts, client, bobs.id); status != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", status)
	}
	if msg := readWS(t, bobs.conn, 300*time.Millisecond); msg.Type != "" {
		t.Errorf("bob's desktop was told about alice's send: %q", msg.Type)
	}
}

// Revoking a desktop closes its live connection at once, cancels what was
// waiting for it, and leaves the user's other desktops working.
func TestRevokeClosesLiveConnection(t *testing.T) {
	ts := newTestServer(t)
	client := ts.loggedInClient(t, "alice", "correct-horse")
	home := connectDesktop(t, ts, "alice")
	work := connectDesktop(t, ts, "alice")
	_, waiting := sendTo(t, ts, client, home.id)
	readWS(t, home.conn, 2*time.Second) // its payload_ready

	req, _ := http.NewRequest("DELETE", ts.URL+"/desktops/"+home.id, nil)
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("revoke status = %d", resp.StatusCode)
	}

	// The socket opened before the revoke gets nothing more and is closed.
	home.conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	for {
		var msg notify.WSMessage
		if err := home.conn.ReadJSON(&msg); err != nil {
			if ne, ok := err.(interface{ Timeout() bool }); ok && ne.Timeout() {
				t.Fatal("revoked desktop's connection is still open")
			}
			break
		}
		t.Errorf("revoked desktop received %q", msg.Type)
	}
	if st, _ := ts.store.PayloadStatus(context.Background(), waiting, "alice"); st != "canceled" {
		t.Errorf("payload waiting for the revoked desktop is %q, want canceled", st)
	}

	// The other desktop is unaffected and is now the default.
	if status, _ := sendTo(t, ts, client, ""); status != http.StatusAccepted {
		t.Fatalf("upload after revoke: status = %d", status)
	}
	if msg := readWS(t, work.conn, 2*time.Second); msg.Type != "payload_ready" {
		t.Errorf("remaining desktop got %q, want payload_ready", msg.Type)
	}
}

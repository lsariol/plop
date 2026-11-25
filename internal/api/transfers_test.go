package api

import (
	"bytes"
	"context"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	"github.com/lsariol/plop/internal/store"
)

// sendWithKey uploads a text message with an idempotency key and returns the payload ID.
func sendWithKey(t *testing.T, ts *testServer, client *http.Client, key string) string {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	mw.WriteField("idempotency_key", key)
	mw.WriteField("text", "hello")
	mw.Close()
	resp, err := client.Post(ts.URL+"/upload", mw.FormDataContentType(), &body)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("upload status = %d", resp.StatusCode)
	}
	var out struct{ ID string }
	json.NewDecoder(resp.Body).Decode(&out)
	return out.ID
}

func getJSON(t *testing.T, client *http.Client, url string, v any) int {
	t.Helper()
	resp, err := client.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if v != nil {
		json.NewDecoder(resp.Body).Decode(v)
	}
	return resp.StatusCode
}

// A send retried after its response was lost makes one transfer, not two.
func TestRetriedUploadMakesOneTransfer(t *testing.T) {
	ts := newTestServer(t)
	client := ts.loggedInClient(t, "alice", "correct-horse")

	first := sendWithKey(t, ts, client, "draft-1")
	again := sendWithKey(t, ts, client, "draft-1")
	other := sendWithKey(t, ts, client, "draft-2")
	if first != again {
		t.Errorf("retry made a new transfer: %s then %s", first, again)
	}
	if other == first {
		t.Error("a different draft returned the first transfer")
	}
	var list []store.Transfer
	getJSON(t, client, ts.URL+"/transfers", &list)
	if len(list) != 2 {
		t.Errorf("transfers = %d, want 2", len(list))
	}
	if n := payloadDirEntries(t, ts); n != 2 {
		t.Errorf("payload folder has %d entries, want 2 (the retry's files are discarded)", n)
	}
}

func TestTransferStatusAndCancel(t *testing.T) {
	ts := newTestServer(t)
	client := ts.loggedInClient(t, "alice", "correct-horse")
	bob := ts.loggedInClient(t, "bob", "correct-horse")
	id := sendWithKey(t, ts, client, "k")

	var tr store.Transfer
	if code := getJSON(t, client, ts.URL+"/transfers/"+id, &tr); code != http.StatusOK || tr.Status != "queued" {
		t.Fatalf("status = %d, transfer %+v", code, tr)
	}
	if len(tr.Files) != 1 || tr.Files[0].Name != "message.txt" {
		t.Errorf("files = %+v", tr.Files)
	}
	if code := getJSON(t, bob, ts.URL+"/transfers/"+id, nil); code != http.StatusNotFound {
		t.Errorf("another user's transfer: status = %d, want 404", code)
	}

	cancel := func(c *http.Client) int {
		resp, err := c.Post(ts.URL+"/transfers/"+id+"/cancel", "application/json", nil)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		return resp.StatusCode
	}
	if code := cancel(bob); code != http.StatusConflict {
		t.Errorf("bob canceling alice's transfer: status = %d, want 409", code)
	}
	if code := cancel(client); code != http.StatusNoContent {
		t.Fatalf("cancel status = %d", code)
	}
	getJSON(t, client, ts.URL+"/transfers/"+id, &tr)
	if tr.Status != "canceled" {
		t.Errorf("status after cancel = %q", tr.Status)
	}
	if _, err := os.Stat(filepath.Join(ts.payloadDir, id)); !os.IsNotExist(err) {
		t.Error("canceled transfer's files still on disk")
	}
	if code := cancel(client); code != http.StatusConflict {
		t.Errorf("canceling twice: status = %d, want 409", code)
	}
}

// A receipt keeps metadata only: the message text goes once it's delivered.
func TestDeliveredTransferKeepsNoText(t *testing.T) {
	ts := newTestServer(t)
	client := ts.loggedInClient(t, "alice", "correct-horse")
	id := sendWithKey(t, ts, client, "k")
	if _, err := ts.store.MarkDelivered(context.Background(), id, ts.pair(t, "alice")); err != nil {
		t.Fatal(err)
	}
	var text string
	ts.pool.QueryRow(context.Background(), `SELECT text FROM payloads WHERE id = $1`, id).Scan(&text)
	if text != "" {
		t.Errorf("delivered payload still holds its text: %q", text)
	}
}

package api

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lsariol/plop/internal/auth"
	"github.com/lsariol/plop/internal/store"
)

// savePayloadFor stores a payload with one file and returns its id plus a
// desktop token for the same user.
func savePayloadFor(t *testing.T, ts *testServer, user, fileName, content string) (id, token string) {
	t.Helper()
	ctx := context.Background()
	ts.createUser(t, user, "correct-horse")
	id = "payload-" + user
	err := ts.store.SavePayload(ctx, store.Payload{
		ID: id, ExpiresAt: time.Now().Add(time.Hour), UserID: user, Text: "hello",
	}, []store.UploadedFile{{Name: fileName, Reader: strings.NewReader(content)}})
	if err != nil {
		t.Fatalf("save payload: %v", err)
	}
	token, err = ts.store.CreateDesktop(ctx, user, "test-pc")
	if err != nil {
		t.Fatalf("create desktop: %v", err)
	}
	return id, token
}

func download(t *testing.T, ts *testServer, id, token string) (*http.Response, []byte, error) {
	t.Helper()
	req, _ := http.NewRequest("GET", ts.URL+"/payload/"+id, nil)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	return resp, body, err
}

func TestDownloadZipStoresFilesUncompressed(t *testing.T) {
	ts := newTestServer(t)
	content := strings.Repeat("video-bytes-", 100_000) // ~1.2 MB
	id, token := savePayloadFor(t, ts, "alice", "clip.mp4", content)

	resp, body, err := download(t, ts, id, token)
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("download: status=%v err=%v", resp.StatusCode, err)
	}
	zr, err := zip.NewReader(bytes.NewReader(body), int64(len(body)))
	if err != nil {
		t.Fatalf("open zip: %v", err)
	}
	got := map[string]string{}
	for _, f := range zr.File {
		if f.Method != zip.Store {
			t.Errorf("%s: method = %d, want Store (%d)", f.Name, f.Method, zip.Store)
		}
		rc, _ := f.Open()
		b, _ := io.ReadAll(rc)
		rc.Close()
		got[f.Name] = string(b)
	}
	if got["clip.mp4"] != content || got["message.txt"] != "hello" || len(got) != 2 {
		t.Errorf("unexpected zip contents: %d entries, clip ok=%v", len(got), got["clip.mp4"] == content)
	}
}

func TestDownloadAccessControl(t *testing.T) {
	ts := newTestServer(t)
	id, token := savePayloadFor(t, ts, "alice", "a.txt", "x")
	_, bobToken := savePayloadFor(t, ts, "bob", "b.txt", "y")

	if resp, _, _ := download(t, ts, id, ""); resp.StatusCode != http.StatusUnauthorized {
		t.Errorf("no token: status = %d, want 401", resp.StatusCode)
	}
	if resp, _, _ := download(t, ts, id, bobToken); resp.StatusCode != http.StatusNotFound {
		t.Errorf("another user's token: status = %d, want 404", resp.StatusCode)
	}
	if resp, _, _ := download(t, ts, id, token); resp.StatusCode != http.StatusOK {
		t.Errorf("owner: status = %d, want 200", resp.StatusCode)
	}
}

// If a file can't be read part-way, the download must fail. Ending the response
// as a valid-looking ZIP that lacks the file would be extracted and acknowledged
// by the desktop as a successful delivery.
func TestDownloadAbortsWhenFileMissing(t *testing.T) {
	ts := newTestServer(t)
	id, token := savePayloadFor(t, ts, "alice", "clip.mp4", "data")
	if err := os.Remove(filepath.Join(ts.payloadDir, id, "files", "clip.mp4")); err != nil {
		t.Fatalf("remove file: %v", err)
	}

	resp, body, err := download(t, ts, id, token)
	if err == nil {
		if zr, zerr := zip.NewReader(bytes.NewReader(body), int64(len(body))); zerr == nil {
			t.Fatalf("got status %d and a readable ZIP with %d entries; want a failed download", resp.StatusCode, len(zr.File))
		}
	}
}

type deadlineRecorder struct {
	*httptest.ResponseRecorder
	writeDeadline time.Time
}

func (d *deadlineRecorder) SetWriteDeadline(t time.Time) error {
	d.writeDeadline = t
	return nil
}

// A payload can take far longer to send than the server-wide WriteTimeout.
func TestDownloadExtendsWriteDeadline(t *testing.T) {
	ts := newTestServer(t)
	id, token := savePayloadFor(t, ts, "alice", "a.txt", "x")
	h := &Handler{store: ts.store, cfg: ts.cfg}
	desktop := ts.desktopOf(t, token)

	req := httptest.NewRequest("GET", "/payload/"+id, nil)
	req.SetPathValue("id", id)
	ctx := context.WithValue(req.Context(), auth.DesktopUserKey, desktop.UserID)
	req = req.WithContext(context.WithValue(ctx, auth.DesktopIDKey, desktop.ID))
	rec := &deadlineRecorder{ResponseRecorder: httptest.NewRecorder()}
	h.GetPayload(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	if d := time.Until(rec.writeDeadline); d < 25*time.Minute || d > downloadTimeout+time.Minute {
		t.Errorf("write deadline is %v from now, want about %v", d, downloadTimeout)
	}
}

// The manifest lists exactly what the download holds, with checksums that match.
func TestManifestMatchesDownload(t *testing.T) {
	ts := newTestServer(t)
	id, token := savePayloadFor(t, ts, "alice", "a.txt", "file body")
	_, bobToken := savePayloadFor(t, ts, "bob", "b.txt", "y")

	get := func(tok string) (*http.Response, store.Manifest) {
		req, _ := http.NewRequest("GET", ts.URL+"/payload/"+id+"/manifest", nil)
		req.Header.Set("Authorization", "Bearer "+tok)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var m store.Manifest
		json.NewDecoder(resp.Body).Decode(&m)
		return resp, m
	}
	if resp, _ := get(bobToken); resp.StatusCode != http.StatusNotFound {
		t.Errorf("another user's desktop: status = %d, want 404", resp.StatusCode)
	}
	resp, m := get(token)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d", resp.StatusCode)
	}

	_, body, err := download(t, ts, id, token)
	if err != nil {
		t.Fatal(err)
	}
	zr, err := zip.NewReader(bytes.NewReader(body), int64(len(body)))
	if err != nil {
		t.Fatal(err)
	}
	if len(zr.File) != len(m.Files) {
		t.Fatalf("zip has %d entries, manifest %d", len(zr.File), len(m.Files))
	}
	for i, zf := range zr.File {
		rc, _ := zf.Open()
		content, _ := io.ReadAll(rc)
		rc.Close()
		sum := sha256.Sum256(content)
		want := m.Files[i]
		if zf.Name != want.Name || int64(len(content)) != want.Size || hex.EncodeToString(sum[:]) != want.SHA256 {
			t.Errorf("entry %q (%d bytes) doesn't match manifest %+v", zf.Name, len(content), want)
		}
	}
}

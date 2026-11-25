package api

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lsariol/plop/internal/config"
)

func doUpload(t *testing.T, c *http.Client, req *http.Request) int {
	t.Helper()
	resp, err := c.Do(req)
	if err != nil {
		t.Fatalf("upload request: %v", err)
	}
	resp.Body.Close()
	return resp.StatusCode
}

func payloadDirEntries(t *testing.T, ts *testServer) int {
	t.Helper()
	entries, err := os.ReadDir(ts.payloadDir)
	if err != nil {
		t.Fatalf("read payload dir: %v", err)
	}
	return len(entries)
}

func TestUploadRejectsEmptyPayload(t *testing.T) {
	ts := newTestServer(t)
	c := ts.loggedInClient(t, "alice", "correct-horse")

	if got := doUpload(t, c, ts.uploadRequest(t, "", "work")); got != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", got)
	}
	if n := payloadDirEntries(t, ts); n != 0 {
		t.Errorf("payload dir has %d entries after rejected upload, want 0", n)
	}
}

func TestUploadTagLimits(t *testing.T) {
	ts := newTestServer(t)
	c := ts.loggedInClient(t, "alice", "correct-horse")

	tags := func(n int) string {
		var parts []string
		for i := 0; i < n; i++ {
			parts = append(parts, fmt.Sprintf("t%d", i))
		}
		return strings.Join(parts, ",")
	}

	if got := doUpload(t, c, ts.uploadRequest(t, "hi", tags(20))); got != http.StatusAccepted {
		t.Errorf("20 tags: status = %d, want 202", got)
	}
	if got := doUpload(t, c, ts.uploadRequest(t, "hi", tags(21))); got != http.StatusBadRequest {
		t.Errorf("21 tags: status = %d, want 400", got)
	}
	if got := doUpload(t, c, ts.uploadRequest(t, "hi", strings.Repeat("x", 51))); got != http.StatusBadRequest {
		t.Errorf("51-char tag: status = %d, want 400", got)
	}
}

func TestUploadTooManyFilesLeavesNothingBehind(t *testing.T) {
	ts := newTestServer(t)
	c := ts.loggedInClient(t, "alice", "correct-horse")

	var files []uploadFile
	for i := 0; i < 21; i++ {
		files = append(files, uploadFile{fmt.Sprintf("f%d.txt", i), "x"})
	}
	if got := doUpload(t, c, ts.uploadRequest(t, "", "", files...)); got != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", got)
	}
	if n := payloadDirEntries(t, ts); n != 0 {
		t.Errorf("payload dir has %d entries after rejected upload, want 0", n)
	}
}

func TestUploadTextTooLong(t *testing.T) {
	ts := newTestServer(t)
	c := ts.loggedInClient(t, "alice", "correct-horse")

	if got := doUpload(t, c, ts.uploadRequest(t, strings.Repeat("a", maxTextBytes+1), "")); got != http.StatusRequestEntityTooLarge {
		t.Errorf("status = %d, want 413", got)
	}
}

// The text is stored as message.txt. A user file with the same name must be
// renamed regardless of which arrives first — neither may overwrite the other.
func TestUploadMessageTxtCollisionEitherOrder(t *testing.T) {
	ts := newTestServer(t)
	c := ts.loggedInClient(t, "alice", "correct-horse")

	// text first (what the web app sends)
	if got := doUpload(t, c, ts.uploadRequest(t, "the text", "", uploadFile{"message.txt", "the file"})); got != http.StatusAccepted {
		t.Fatalf("text-first: status = %d, want 202", got)
	}

	// file first
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	fw, _ := mw.CreateFormFile("files", "message.txt")
	fw.Write([]byte("the file"))
	mw.WriteField("text", "the text")
	mw.Close()
	req, _ := http.NewRequest("POST", ts.URL+"/upload", &body)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	if got := doUpload(t, c, req); got != http.StatusAccepted {
		t.Fatalf("file-first: status = %d, want 202", got)
	}

	dirs, _ := os.ReadDir(ts.payloadDir)
	if len(dirs) != 2 {
		t.Fatalf("want 2 payload dirs, got %d", len(dirs))
	}
	for _, d := range dirs {
		files, _ := os.ReadDir(filepath.Join(ts.payloadDir, d.Name(), "files"))
		if len(files) != 2 {
			t.Errorf("payload %s has %d files, want 2", d.Name(), len(files))
		}
		var contents []string
		for _, f := range files {
			b, _ := os.ReadFile(filepath.Join(ts.payloadDir, d.Name(), "files", f.Name()))
			contents = append(contents, string(b))
		}
		if !(contains(contents, "the text") && contains(contents, "the file")) {
			t.Errorf("payload %s contents = %q, want both the text and the file", d.Name(), contents)
		}
	}
}

func contains(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}

// A body with no Content-Length that exceeds the limit mid-stream must fail
// with 413 and must not leave partial files on disk.
func TestUploadOversizedStreamedBodyCleansUp(t *testing.T) {
	ts := newTestServer(t, func(c *config.Config) { c.MaxUploadBytes = 1 << 10 })
	c := ts.loggedInClient(t, "alice", "correct-horse")

	req := ts.uploadRequest(t, "", "", uploadFile{"big.bin", strings.Repeat("x", 8<<10)})
	req.ContentLength = -1 // chunked: the size is only discovered while reading
	if got := doUpload(t, c, req); got != http.StatusRequestEntityTooLarge {
		t.Errorf("status = %d, want 413", got)
	}
	if n := payloadDirEntries(t, ts); n != 0 {
		t.Errorf("payload dir has %d entries after aborted upload, want 0", n)
	}
}

// Regression test for slow mobile uploads: the server-wide ReadTimeout must not
// cut off an upload that Upload has extended the deadline for.
func TestUploadOutlivesServerReadTimeout(t *testing.T) {
	ts := newTestServerWith(t, func(s *http.Server) {
		s.ReadTimeout = 400 * time.Millisecond
		s.WriteTimeout = 400 * time.Millisecond
	})
	// Signed in through the store: a login over HTTP is itself slower than these
	// timeouts under the race detector.
	ts.createUser(t, "alice", "correct-horse")
	token, err := ts.store.CreateSession(context.Background(), "alice", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	c := ts.client(t)
	u, _ := url.Parse(ts.URL)
	c.Jar.SetCookies(u, []*http.Cookie{{Name: "session", Value: token}})

	pr, pw := io.Pipe()
	mw := multipart.NewWriter(pw)
	go func() {
		fw, _ := mw.CreateFormFile("files", "slow.bin")
		fw.Write([]byte("first half"))
		time.Sleep(1200 * time.Millisecond) // well past ReadTimeout
		fw.Write([]byte("second half"))
		mw.Close()
		pw.Close()
	}()

	req, _ := http.NewRequest("POST", ts.URL+"/upload", pr)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	if got := doUpload(t, c, req); got != http.StatusAccepted {
		t.Fatalf("slow upload: status = %d, want 202", got)
	}
}

package receiver

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lsariol/plop/desktop/config"
	"github.com/lsariol/plop/internal/store"
)

const testID = "01234567-89ab-4def-8123-456789abcdef"

type entry struct{ name, content string }

func makeZip(t *testing.T, entries ...entry) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, e := range entries {
		w, err := zw.Create(e.name)
		if err != nil {
			t.Fatalf("zip create: %v", err)
		}
		w.Write([]byte(e.content))
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("zip close: %v", err)
	}
	return buf.Bytes()
}

type fixture struct {
	r      *Receiver
	folder string
	tmp    string
	toasts int
	last   string
}

// newFixture returns a Receiver pointed at srv, with its own default folder,
// an isolated temp dir (so leaked temp files are detectable) and a stub toast.
func newFixture(t *testing.T, srv *httptest.Server) *fixture {
	t.Helper()
	f := &fixture{folder: filepath.Join(t.TempDir(), "downloads"), tmp: t.TempDir()}
	for _, k := range []string{"TMP", "TEMP", "TMPDIR"} {
		t.Setenv(k, f.tmp)
	}
	cfg := config.Config{ServerURL: srv.URL, Tags: config.Tags{DefaultFolder: f.folder}}
	f.r = New(cfg, "secret-token", "", func(dest string) { f.last = dest })
	f.r.pushToast = func(title, msg, folder string) error { f.toasts++; return nil }
	f.r.stallTimeout = 2 * time.Second
	return f
}

func (f *fixture) tempLeftovers(t *testing.T) []string {
	t.Helper()
	matches, _ := filepath.Glob(filepath.Join(f.tmp, "plop-*"))
	return matches
}

func (f *fixture) folderEntries() int {
	entries, _ := os.ReadDir(f.folder)
	return len(entries)
}

// noManifest answers the manifest request as a server from before manifests
// did, and passes everything else to h.
func noManifest(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/manifest") {
			http.NotFound(w, r)
			return
		}
		h(w, r)
	}
}

// serveBytes serves body as the download, from a server that sends no manifest.
func serveBytes(body []byte) *httptest.Server {
	return httptest.NewServer(noManifest(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/zip")
		w.Write(body)
	}))
}

// manifestFor describes entries as the server would.
func manifestFor(entries ...entry) store.Manifest {
	var m store.Manifest
	for _, e := range entries {
		sum := sha256.Sum256([]byte(e.content))
		m.Files = append(m.Files, store.File{Name: e.name, Size: int64(len(e.content)), SHA256: hex.EncodeToString(sum[:])})
	}
	return m
}

// serveVerified serves m as the manifest and body as the download, counting requests.
func serveVerified(m store.Manifest, body []byte, requests *int) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if requests != nil {
			*requests++
		}
		if strings.HasSuffix(r.URL.Path, "/manifest") {
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(m)
			return
		}
		w.Header().Set("Content-Type", "application/zip")
		w.Write(body)
	}))
}

func TestReceiveExtractsFilesAndNotifies(t *testing.T) {
	var gotAuth string
	entries := []entry{{"message.txt", "hello"}, {"clip.bin", "0123456789"}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		switch r.URL.Path {
		case "/payload/" + testID + "/manifest":
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(manifestFor(entries...))
		case "/payload/" + testID:
			w.Write(makeZip(t, entries...))
		default:
			t.Errorf("path = %q", r.URL.Path)
		}
	}))
	defer srv.Close()
	f := newFixture(t, srv)

	if err := f.r.Receive(store.PayloadReadyMsg{ID: testID, FileCount: 2}); err != nil {
		t.Fatalf("Receive: %v", err)
	}
	if gotAuth != "Bearer secret-token" {
		t.Errorf("Authorization = %q", gotAuth)
	}
	if f.last == "" || filepath.Base(f.last) != time.Now().Format("2006-01-02")+"_"+shortID(testID) {
		t.Fatalf("delivery folder = %q", f.last)
	}
	for name, want := range map[string]string{"message.txt": "hello", "clip.bin": "0123456789"} {
		if got, err := os.ReadFile(filepath.Join(f.last, name)); err != nil || string(got) != want {
			t.Errorf("%s = %q, err %v; want %q", name, got, err, want)
		}
	}
	if f.toasts != 1 {
		t.Errorf("toasts = %d, want 1", f.toasts)
	}
	if left := f.tempLeftovers(t); len(left) != 0 {
		t.Errorf("temp files left behind: %v", left)
	}
}

func TestReceiveRoutesByTag(t *testing.T) {
	srv := serveBytes(makeZip(t, entry{"a.txt", "x"}))
	defer srv.Close()
	f := newFixture(t, srv)
	workDir := filepath.Join(t.TempDir(), "work")
	f.r.cfg.Tags.Rules = []config.TagRule{{Tag: "work", Folder: workDir}}

	if err := f.r.Receive(store.PayloadReadyMsg{ID: testID, Tags: []string{"WORK"}}); err != nil {
		t.Fatalf("Receive: %v", err)
	}
	if !strings.HasPrefix(f.last, workDir) {
		t.Errorf("delivered to %q, want under %q", f.last, workDir)
	}
}

// A large video must stream through a temp file rather than sit in memory, and
// must arrive byte-for-byte.
func TestReceiveLargePayload(t *testing.T) {
	big := strings.Repeat("0123456789abcdef", 2<<20) // 32 MB
	srv := serveBytes(makeZip(t, entry{"big.mp4", big}))
	defer srv.Close()
	f := newFixture(t, srv)

	if err := f.r.Receive(store.PayloadReadyMsg{ID: testID, FileCount: 1}); err != nil {
		t.Fatalf("Receive: %v", err)
	}
	got, err := os.ReadFile(filepath.Join(f.last, "big.mp4"))
	if err != nil || len(got) != len(big) || string(got) != big {
		t.Errorf("big.mp4 mismatch: len %d (want %d), err %v", len(got), len(big), err)
	}
	if left := f.tempLeftovers(t); len(left) != 0 {
		t.Errorf("temp files left behind: %v", left)
	}
}

// A failed or duplicate delivery must not leave an empty dated folder behind.
func TestReceiveNotFoundCreatesNothing(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "payload not found", http.StatusNotFound)
	}))
	defer srv.Close()
	f := newFixture(t, srv)

	err := f.r.Receive(store.PayloadReadyMsg{ID: testID})
	if err == nil || !strings.Contains(err.Error(), "404") {
		t.Fatalf("err = %v, want a 404 error", err)
	}
	if n := f.folderEntries(); n != 0 {
		t.Errorf("download folder has %d entries after failed delivery, want 0", n)
	}
	if f.toasts != 0 || f.last != "" {
		t.Errorf("notified (toasts=%d, last=%q) despite failure", f.toasts, f.last)
	}
}

func TestReceiveCorruptZipRemovesPartialFolder(t *testing.T) {
	srv := serveBytes([]byte("this is not a zip file"))
	defer srv.Close()
	f := newFixture(t, srv)

	if err := f.r.Receive(store.PayloadReadyMsg{ID: testID}); err == nil {
		t.Fatal("Receive succeeded on a corrupt zip")
	}
	if n := f.folderEntries(); n != 0 {
		t.Errorf("download folder has %d entries after failed delivery, want 0", n)
	}
	if left := f.tempLeftovers(t); len(left) != 0 {
		t.Errorf("temp files left behind: %v", left)
	}
}

// If the destination already held a previous, successful copy, a failed retry
// must not delete it.
func TestReceiveFailureKeepsExistingFolder(t *testing.T) {
	srv := serveBytes([]byte("garbage"))
	defer srv.Close()
	f := newFixture(t, srv)

	dest := filepath.Join(f.folder, time.Now().Format("2006-01-02")+"_"+shortID(testID))
	os.MkdirAll(dest, 0755)
	kept := filepath.Join(dest, "already-delivered.txt")
	os.WriteFile(kept, []byte("keep me"), 0644)

	if err := f.r.Receive(store.PayloadReadyMsg{ID: testID}); err == nil {
		t.Fatal("Receive succeeded on a corrupt zip")
	}
	if b, err := os.ReadFile(kept); err != nil || string(b) != "keep me" {
		t.Errorf("previously delivered file lost: %q, %v", b, err)
	}
}

func TestReceiveFlattensPathTraversalNames(t *testing.T) {
	srv := serveBytes(makeZip(t, entry{"../../evil.txt", "x"}, entry{"sub/dir/ok.txt", "y"}))
	defer srv.Close()
	f := newFixture(t, srv)

	if err := f.r.Receive(store.PayloadReadyMsg{ID: testID}); err != nil {
		t.Fatalf("Receive: %v", err)
	}
	for _, name := range []string{"evil.txt", "ok.txt"} {
		if _, err := os.Stat(filepath.Join(f.last, name)); err != nil {
			t.Errorf("%s not extracted inside the delivery folder: %v", name, err)
		}
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(f.last), "..", "evil.txt")); err == nil {
		t.Error("a file escaped the delivery folder")
	}
}

// A download that stops sending data is abandoned rather than hanging forever.
func TestReceiveStalledDownloadAborts(t *testing.T) {
	release := make(chan struct{})
	srv := httptest.NewServer(noManifest(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte("PK\x03\x04partial"))
		w.(http.Flusher).Flush()
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	defer srv.Close()
	defer close(release)
	f := newFixture(t, srv)
	f.r.stallTimeout = 300 * time.Millisecond

	start := time.Now()
	err := f.r.Receive(store.PayloadReadyMsg{ID: testID})
	if err == nil || !strings.Contains(err.Error(), "no data received") {
		t.Fatalf("err = %v, want a stall error", err)
	}
	if time.Since(start) > 3*time.Second {
		t.Errorf("took %v to give up on a stalled download", time.Since(start))
	}
	if n := f.folderEntries(); n != 0 {
		t.Errorf("download folder has %d entries after stalled delivery, want 0", n)
	}
	if left := f.tempLeftovers(t); len(left) != 0 {
		t.Errorf("temp files left behind: %v", left)
	}
}

// The stall check is about progress, not total time: a slow but steady download
// that takes far longer than the stall timeout must succeed.
func TestReceiveSlowButSteadyDownloadSucceeds(t *testing.T) {
	body := makeZip(t, entry{"slow.bin", strings.Repeat("z", 50_000)})
	srv := httptest.NewServer(noManifest(func(w http.ResponseWriter, r *http.Request) {
		const chunks = 12
		size := (len(body) + chunks - 1) / chunks
		for i := 0; i < len(body); i += size {
			end := i + size
			if end > len(body) {
				end = len(body)
			}
			w.Write(body[i:end])
			w.(http.Flusher).Flush()
			time.Sleep(100 * time.Millisecond)
		}
	}))
	defer srv.Close()
	f := newFixture(t, srv)
	f.r.stallTimeout = 400 * time.Millisecond // total download takes ~1.2s, three times this

	if err := f.r.Receive(store.PayloadReadyMsg{ID: testID}); err != nil {
		t.Fatalf("slow but steady download failed: %v", err)
	}
	if b, err := os.ReadFile(filepath.Join(f.last, "slow.bin")); err != nil || len(b) != 50_000 {
		t.Errorf("slow.bin: len %d, err %v", len(b), err)
	}
}

func TestReceiveVerifiesAgainstManifest(t *testing.T) {
	good := []entry{{"a.txt", "alpha"}, {"b.txt", "beta"}}
	tests := []struct {
		name     string
		manifest store.Manifest
		zip      []byte
		wantErr  string
	}{
		{"changed content", manifestFor(good...), makeZip(t, entry{"a.txt", "alphX"}, entry{"b.txt", "beta"}), "doesn't match"},
		{"missing file", manifestFor(good...), makeZip(t, entry{"a.txt", "alpha"}), "missing"},
		{"extra file", manifestFor(good...), makeZip(t, append(good, entry{"evil.exe", "x"})...), "not in the manifest"},
		{"repeated file", manifestFor(good...), makeZip(t, append(good, entry{"a.txt", "alpha"})...), "twice"},
		{"truncated file", manifestFor(good...), makeZip(t, entry{"a.txt", "alp"}, entry{"b.txt", "beta"}), "doesn't match"},
		{"oversized download", manifestFor(entry{"a.txt", "x"}), makeZip(t, entry{"a.txt", strings.Repeat("x", 1<<20)}), "larger"},
		{"path in entry name", manifestFor(entry{"a.txt", "x"}), makeZip(t, entry{"../a.txt", "x"}), "not in the manifest"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			srv := serveVerified(tt.manifest, tt.zip, nil)
			defer srv.Close()
			f := newFixture(t, srv)

			err := f.r.Receive(store.PayloadReadyMsg{ID: testID})
			if err == nil || !strings.Contains(err.Error(), tt.wantErr) {
				t.Fatalf("err = %v, want one containing %q", err, tt.wantErr)
			}
			if n := f.folderEntries(); n != 0 {
				t.Errorf("download folder has %d entries after a rejected delivery, want 0", n)
			}
			if f.toasts != 0 || f.last != "" {
				t.Error("a rejected delivery was reported as received")
			}
		})
	}
}

func TestReceiveMakesNamesSafeForWindows(t *testing.T) {
	entries := []entry{{"CON.txt", "1"}, {"a:b.txt", "2"}, {"trailing. ", "3"}, {"Photo.JPG", "4"}, {"photo.jpg", "5"}}
	srv := serveVerified(manifestFor(entries...), makeZip(t, entries...), nil)
	defer srv.Close()
	f := newFixture(t, srv)

	if err := f.r.Receive(store.PayloadReadyMsg{ID: testID}); err != nil {
		t.Fatalf("Receive: %v", err)
	}
	for name, want := range map[string]string{"_CON.txt": "1", "a_b.txt": "2", "trailing": "3", "Photo.JPG": "4", "photo (2).jpg": "5"} {
		if got, err := os.ReadFile(filepath.Join(f.last, name)); err != nil || string(got) != want {
			t.Errorf("%s = %q, %v; want %q", name, got, err, want)
		}
	}
}

// A payload re-announced after its acknowledgement was lost is acknowledged
// again without being downloaded or saved twice.
func TestReceiveTwiceSavesOnce(t *testing.T) {
	entries := []entry{{"a.txt", "x"}}
	requests := 0
	srv := serveVerified(manifestFor(entries...), makeZip(t, entries...), &requests)
	defer srv.Close()
	f := newFixture(t, srv)
	f.r.journal = newJournal(filepath.Join(t.TempDir(), "delivered.log"))

	for i := 0; i < 2; i++ {
		if err := f.r.Receive(store.PayloadReadyMsg{ID: testID}); err != nil {
			t.Fatalf("Receive %d: %v", i+1, err)
		}
	}
	if requests != 2 {
		t.Errorf("server saw %d requests, want 2 (one manifest, one download)", requests)
	}
	if n := f.folderEntries(); n != 1 {
		t.Errorf("download folder has %d entries, want 1", n)
	}
	// The record survives a restart.
	if !newJournal(f.r.journal.path).has(testID) {
		t.Error("delivery not recorded on disk")
	}
}

// An existing folder of the same name is never merged into.
func TestReceiveKeepsExistingDestination(t *testing.T) {
	entries := []entry{{"a.txt", "new"}}
	srv := serveVerified(manifestFor(entries...), makeZip(t, entries...), nil)
	defer srv.Close()
	f := newFixture(t, srv)
	dest := filepath.Join(f.folder, time.Now().Format("2006-01-02")+"_"+shortID(testID))
	os.MkdirAll(dest, 0755)
	os.WriteFile(filepath.Join(dest, "a.txt"), []byte("old"), 0644)

	if err := f.r.Receive(store.PayloadReadyMsg{ID: testID}); err != nil {
		t.Fatalf("Receive: %v", err)
	}
	if f.last != dest+" (2)" {
		t.Errorf("delivered to %q, want %q", f.last, dest+" (2)")
	}
	if b, _ := os.ReadFile(filepath.Join(dest, "a.txt")); string(b) != "old" {
		t.Errorf("existing file overwritten: %q", b)
	}
}

func TestReceiveRejectsMalformedID(t *testing.T) {
	requests := 0
	srv := serveVerified(store.Manifest{}, nil, &requests)
	defer srv.Close()
	f := newFixture(t, srv)

	for _, id := range []string{"", "abc", "../../etc", testID + "/x"} {
		if err := f.r.Receive(store.PayloadReadyMsg{ID: id}); err == nil {
			t.Errorf("Receive(%q) succeeded", id)
		}
	}
	if requests != 0 {
		t.Errorf("server saw %d requests for malformed IDs", requests)
	}
}

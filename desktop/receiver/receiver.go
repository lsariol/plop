package receiver

import (
	"archive/zip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"

	"github.com/lsariol/plop/desktop/config"
	"github.com/lsariol/plop/internal/store"
	notify "github.com/lsariol/plop/internal/toast"
)

const (
	// defaultStallTimeout is how long a download may go without receiving a single
	// byte before it is abandoned. There is deliberately no cap on total download
	// time: a large video legitimately takes minutes.
	defaultStallTimeout = 60 * time.Second

	// zipOverhead bounds what a ZIP adds to its files' bytes, per entry.
	zipOverhead = 64 << 10
	// unverifiedLimit caps a download from a server that sends no manifest.
	unverifiedLimit = 2 << 30
	// maxEntries caps the files in one payload (the server allows 20 plus the message).
	maxEntries = 100
)

type Receiver struct {
	mu           sync.RWMutex // guards cfg.Tags, which the config editor changes
	cfg          config.Config
	desktopToken string
	client       *http.Client
	stallTimeout time.Duration
	journal      *journal
	onDelivery   func(folder string) // called after each successful delivery; may be nil
	pushToast    func(title, message, folderPath string) error
}

// New returns a Receiver. journalPath records delivered payloads so a retry
// after a lost acknowledgement isn't saved twice; "" keeps no record.
func New(cfg config.Config, desktopToken, journalPath string, onDelivery func(string)) *Receiver {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.ResponseHeaderTimeout = 60 * time.Second
	return &Receiver{
		cfg:          cfg,
		desktopToken: desktopToken,
		client:       &http.Client{Transport: transport},
		stallTimeout: defaultStallTimeout,
		journal:      newJournal(journalPath),
		onDelivery:   onDelivery,
		pushToast:    notify.PushNotification,
	}
}

// Receive downloads a payload, checks it against its manifest and saves it. The
// files appear in their folder all at once or not at all.
func (r *Receiver) Receive(pm store.PayloadReadyMsg) error {
	if err := uuid.Validate(pm.ID); err != nil {
		return fmt.Errorf("payload id %q is not valid", pm.ID)
	}
	if r.journal.has(pm.ID) {
		log.Printf("payload %s: already saved, acknowledging again", shortID(pm.ID))
		return nil
	}

	manifest, err := r.fetchManifest(pm.ID)
	if err != nil {
		return err
	}
	limit := int64(unverifiedLimit)
	if manifest != nil {
		limit = zipOverhead * int64(len(manifest.Files)+1)
		for _, f := range manifest.Files {
			limit += f.Size
		}
	}

	// Download first, into a temp file. Nothing is created in the user's folders
	// until the whole payload has arrived.
	zipPath, err := r.download(pm.ID, limit)
	if err != nil {
		return err
	}
	defer os.Remove(zipPath)

	r.mu.RLock()
	folder := resolveFolder(pm.Tags, r.cfg.Tags.Rules, r.cfg.Tags.DefaultFolder)
	r.mu.RUnlock()
	if err := os.MkdirAll(folder, 0755); err != nil {
		return fmt.Errorf("create folder %s: %w", folder, err)
	}
	// Staged beside the destination, so the final rename stays on one volume.
	staging, err := os.MkdirTemp(folder, ".plop-partial-")
	if err != nil {
		return fmt.Errorf("create staging folder: %w", err)
	}
	defer os.RemoveAll(staging)

	count, err := extractZip(zipPath, staging, manifest)
	if err != nil {
		return err
	}

	dest, err := promote(staging, filepath.Join(folder, time.Now().Format("2006-01-02")+"_"+shortID(pm.ID)))
	if err != nil {
		return err
	}
	if err := r.journal.add(pm.ID); err != nil {
		log.Printf("payload %s: delivery record not saved: %v", shortID(pm.ID), err)
	}

	msg := fmt.Sprintf("Received %d file(s) → %s", count, dest)
	log.Printf("payload %s: %s", shortID(pm.ID), msg)
	if err := r.pushToast("Plop", msg, dest); err != nil {
		log.Printf("toast notification failed: %v", err)
	}

	if r.onDelivery != nil {
		r.onDelivery(dest)
	}

	return nil
}

// SetTags switches the folder routing for later deliveries.
func (r *Receiver) SetTags(t config.Tags) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.cfg.Tags = t
}

// DefaultFolder returns where untagged deliveries go.
func (r *Receiver) DefaultFolder() string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.cfg.Tags.DefaultFolder
}

// promote renames the finished staging folder to want, or to "want (n)" if a
// folder of that name exists: an earlier copy is never merged into or replaced.
func promote(staging, want string) (string, error) {
	dest := want
	for n := 2; ; n++ {
		if _, err := os.Lstat(dest); errors.Is(err, os.ErrNotExist) {
			break
		}
		if n > 100 {
			return "", fmt.Errorf("too many folders named %s", want)
		}
		dest = fmt.Sprintf("%s (%d)", want, n)
	}
	if err := os.Rename(staging, dest); err != nil {
		return "", fmt.Errorf("move delivery into place: %w", err)
	}
	return dest, nil
}

// fetchManifest returns the payload's manifest, or nil from a server too old to send one.
func (r *Receiver) fetchManifest(id string) (*store.Manifest, error) {
	ctx, cancel := context.WithTimeout(context.Background(), r.stallTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "GET", r.cfg.ServerURL+"/payload/"+id+"/manifest", nil)
	if err != nil {
		return nil, fmt.Errorf("build manifest request: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+r.desktopToken)
	resp, err := r.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("get manifest: %w", err)
	}
	defer resp.Body.Close()

	switch {
	case resp.StatusCode == http.StatusOK:
	case resp.StatusCode == http.StatusNotFound && resp.Header.Get("Content-Type") != "application/json":
		// An older server: its 404 is the unknown route, not a missing payload.
		return nil, nil
	default:
		return nil, fmt.Errorf("server returned %d for payload %s", resp.StatusCode, id)
	}
	var m store.Manifest
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&m); err != nil {
		return nil, fmt.Errorf("read manifest: %w", err)
	}
	if len(m.Files) == 0 || len(m.Files) > maxEntries {
		return nil, fmt.Errorf("manifest lists %d files", len(m.Files))
	}
	return &m, nil
}

// download streams the payload ZIP to a temp file and returns its path. The
// caller removes the file. A download larger than limit, or that stops making
// progress for stallTimeout, is abandoned.
func (r *Receiver) download(id string, limit int64) (string, error) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var stalled atomic.Bool
	timer := time.AfterFunc(r.stallTimeout, func() {
		stalled.Store(true)
		cancel()
	})
	defer timer.Stop()

	fail := func(what string, err error) (string, error) {
		if stalled.Load() {
			return "", fmt.Errorf("%s: no data received for %s", what, r.stallTimeout)
		}
		return "", fmt.Errorf("%s: %w", what, err)
	}

	req, err := http.NewRequestWithContext(ctx, "GET", r.cfg.ServerURL+"/payload/"+id, nil)
	if err != nil {
		return "", fmt.Errorf("build request: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+r.desktopToken)

	resp, err := r.client.Do(req)
	if err != nil {
		return fail("download payload", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("server returned %d for payload %s", resp.StatusCode, id)
	}

	tmp, err := os.CreateTemp("", "plop-*.zip")
	if err != nil {
		return "", fmt.Errorf("create temp file: %w", err)
	}
	body := &progressReader{r: io.LimitReader(resp.Body, limit+1), onRead: func() { timer.Reset(r.stallTimeout) }}
	n, err := io.Copy(tmp, body)
	if err == nil && n > limit {
		err = fmt.Errorf("larger than its manifest allows (%d bytes)", limit)
	}
	if err != nil {
		tmp.Close()
		os.Remove(tmp.Name())
		return fail("download payload", err)
	}
	if err := tmp.Close(); err != nil {
		os.Remove(tmp.Name())
		return "", fmt.Errorf("write temp file: %w", err)
	}
	return tmp.Name(), nil
}

// progressReader calls onRead after every read that returns data.
type progressReader struct {
	r      io.Reader
	onRead func()
}

func (p *progressReader) Read(b []byte) (int, error) {
	n, err := p.r.Read(b)
	if n > 0 {
		p.onRead()
	}
	return n, err
}

// extractZip writes the archive's files into dir and returns how many. With a
// manifest, the archive must hold exactly its files, with their sizes and
// checksums; anything missing, extra, repeated or different fails the whole
// delivery. Without one (an older server) only names and file types are checked.
func extractZip(zipPath, dir string, m *store.Manifest) (int, error) {
	zr, err := zip.OpenReader(zipPath)
	if err != nil {
		return 0, fmt.Errorf("open zip: %w", err)
	}
	defer zr.Close()
	if len(zr.File) > maxEntries {
		return 0, fmt.Errorf("archive holds %d entries, more than %d", len(zr.File), maxEntries)
	}

	var want map[string]store.File
	if m != nil {
		want = make(map[string]store.File, len(m.Files))
		for _, f := range m.Files {
			want[f.Name] = f
		}
	}
	names := newNameSet()
	seen := make(map[string]bool)

	for _, f := range zr.File {
		if f.FileInfo().IsDir() && m == nil {
			continue
		}
		if !f.Mode().IsRegular() {
			return 0, fmt.Errorf("archive entry %q is not a regular file", f.Name)
		}
		spec, listed := want[f.Name]
		if m != nil {
			if !listed {
				return 0, fmt.Errorf("archive entry %q is not in the manifest", f.Name)
			}
			if seen[f.Name] {
				return 0, fmt.Errorf("archive entry %q appears twice", f.Name)
			}
		}
		seen[f.Name] = true

		size := int64(unverifiedLimit)
		if m != nil {
			size = spec.Size
		}
		target := filepath.Join(dir, names.claim(safeName(f.Name)))
		n, sum, err := extractFile(f, target, size)
		if err != nil {
			return 0, fmt.Errorf("extract %s: %w", f.Name, err)
		}
		if m != nil && (n != spec.Size || (spec.SHA256 != "" && sum != spec.SHA256)) {
			return 0, fmt.Errorf("extract %s: content doesn't match the manifest", f.Name)
		}
		markDownloaded(target)
	}

	if m != nil && len(seen) != len(want) {
		for name := range want {
			if !seen[name] {
				return 0, fmt.Errorf("archive is missing %q", name)
			}
		}
	}
	return len(seen), nil
}

// extractFile writes one entry to a new file, reading at most limit bytes, and
// returns its size and hex SHA-256.
func extractFile(f *zip.File, target string, limit int64) (int64, string, error) {
	rc, err := f.Open()
	if err != nil {
		return 0, "", err
	}
	defer rc.Close()

	out, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0644)
	if err != nil {
		return 0, "", err
	}
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(out, h), io.LimitReader(rc, limit+1))
	if closeErr := out.Close(); err == nil {
		err = closeErr
	}
	if err == nil && n > limit {
		err = errors.New("larger than expected")
	}
	if err != nil {
		return n, "", err
	}
	return n, hex.EncodeToString(h.Sum(nil)), nil
}

func shortID(id string) string {
	if len(id) > 8 {
		return id[:8]
	}
	return id
}

func resolveFolder(tags []string, rules []config.TagRule, def string) string {
	for _, rule := range rules {
		for _, tag := range tags {
			if strings.EqualFold(strings.TrimSpace(tag), strings.TrimSpace(rule.Tag)) {
				return rule.Folder
			}
		}
	}
	return def
}

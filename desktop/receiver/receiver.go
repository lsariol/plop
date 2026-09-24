package receiver

import (
	"archive/zip"
	"context"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"

	"github.com/lsariol/plop/desktop/config"
	"github.com/lsariol/plop/internal/store"
	notify "github.com/lsariol/plop/internal/toast"
)

// defaultStallTimeout is how long a download may go without receiving a single
// byte before it is abandoned. There is deliberately no cap on total download
// time: a large video legitimately takes minutes.
const defaultStallTimeout = 60 * time.Second

type Receiver struct {
	cfg          config.Config
	desktopToken string
	client       *http.Client
	stallTimeout time.Duration
	onDelivery   func(folder string) // called after each successful delivery; may be nil
	pushToast    func(title, message, folderPath string) error
}

func New(cfg config.Config, desktopToken string, onDelivery func(string)) *Receiver {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.ResponseHeaderTimeout = 60 * time.Second
	return &Receiver{
		cfg:          cfg,
		desktopToken: desktopToken,
		client:       &http.Client{Transport: transport},
		stallTimeout: defaultStallTimeout,
		onDelivery:   onDelivery,
		pushToast:    notify.PushNotification,
	}
}

func (r *Receiver) Receive(pm store.PayloadReadyMsg) error {
	folder := resolveFolder(pm.Tags, r.cfg.Tags.Rules, r.cfg.Tags.DefaultFolder)
	dest := filepath.Join(folder, time.Now().Format("2006-01-02")+"_"+shortID(pm.ID))

	// Download first, into a temp file. Nothing is created in the user's folders
	// until the whole payload has arrived, so a failed or duplicate delivery
	// leaves no empty folder behind.
	zipPath, err := r.download(pm.ID)
	if err != nil {
		return err
	}
	defer os.Remove(zipPath)

	_, statErr := os.Stat(dest)
	preexisting := statErr == nil
	if err := os.MkdirAll(dest, 0755); err != nil {
		return fmt.Errorf("create dest dir: %w", err)
	}
	if err := extractZip(zipPath, dest); err != nil {
		if !preexisting {
			os.RemoveAll(dest)
		}
		return err
	}

	msg := fmt.Sprintf("Received %d file(s) → %s", pm.FileCount, dest)
	log.Printf("payload %s: %s", shortID(pm.ID), msg)
	if err := r.pushToast("Plop", msg, dest); err != nil {
		log.Printf("toast notification failed: %v", err)
	}

	if r.onDelivery != nil {
		r.onDelivery(dest)
	}

	return nil
}

// download streams the payload ZIP to a temp file and returns its path. The
// caller removes the file. A download that stops making progress is abandoned
// after stallTimeout.
func (r *Receiver) download(id string) (string, error) {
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
	body := &progressReader{r: resp.Body, onRead: func() { timer.Reset(r.stallTimeout) }}
	if _, err := io.Copy(tmp, body); err != nil {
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

func extractZip(zipPath, dest string) error {
	zr, err := zip.OpenReader(zipPath)
	if err != nil {
		return fmt.Errorf("open zip: %w", err)
	}
	defer zr.Close()

	for _, f := range zr.File {
		if f.FileInfo().IsDir() {
			continue
		}
		if err := extractFile(f, dest); err != nil {
			return fmt.Errorf("extract %s: %w", f.Name, err)
		}
	}
	return nil
}

func extractFile(f *zip.File, dest string) error {
	// filepath.Base prevents path traversal (e.g. "../../../etc/passwd")
	target := filepath.Join(dest, filepath.Base(f.Name))

	rc, err := f.Open()
	if err != nil {
		return err
	}
	defer rc.Close()

	out, err := os.Create(target)
	if err != nil {
		return err
	}
	defer out.Close()

	_, err = io.Copy(out, rc)
	return err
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

package site

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io/fs"
	"net/http"
	"path"
	"slices"
	"strings"

	"github.com/lsariol/plop/web"
)

// computeWebVersion returns 8 hex characters that change with the web assets or the release.
func computeWebVersion(release string) string {
	h := sha256.New()
	fmt.Fprintf(h, "%q", release)
	for _, name := range webFiles() {
		data, err := fs.ReadFile(web.Files, name)
		if err != nil {
			panic(fmt.Errorf("web: read %s: %w", name, err))
		}
		fmt.Fprintf(h, "%q %d ", name, len(data))
		h.Write(data)
	}
	return hex.EncodeToString(h.Sum(nil))[:8]
}

// webFiles returns the name of every embedded file, in order.
func webFiles() (names []string) {
	err := fs.WalkDir(web.Files, ".", func(name string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			names = append(names, name)
		}
		return err
	})
	if err != nil {
		panic(fmt.Errorf("web: list files: %w", err))
	}
	return names
}

// offlineFiles returns the addresses the app page needs to open without a connection.
func offlineFiles(build string) []string {
	var files []string
	for _, name := range webFiles() {
		switch {
		case name == "sw.js":
		case slices.Contains([]string{".js", ".css", ".svg", ".woff2"}, path.Ext(name)):
			files = append(files, "/static/"+build+"/"+name)
		}
	}
	return files
}

// ServeServiceWorker serves sw.js with the build, its files and the release filled in, and no-cache so each deploy is noticed.
func (h *Handler) ServeServiceWorker(w http.ResponseWriter, r *http.Request) {
	raw, err := fs.ReadFile(web.Files, "sw.js")
	if err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	files, _ := json.Marshal(offlineFiles(h.webVersion))
	w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	strings.NewReplacer("__BUILD__", h.webVersion, "__FILES__", string(files), "__RELEASE__", clientRelease(h.cfg.Version)).
		WriteString(w, string(raw))
}

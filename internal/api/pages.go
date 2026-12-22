package api

import (
	"bytes"
	"fmt"
	"io/fs"
	"net/http"
	"regexp"
	"strings"

	"github.com/lsariol/plop/web"
)

var (
	// staticRef matches a page's reference to a static file. The manifest and its icons keep their
	// address, since an installed app is known by it.
	staticRef    = regexp.MustCompile(`((?:href|src|srcset)=")/static/([^"]+\.(?:js|css|svg|ico|png|woff2))"`)
	releaseMeta  = []byte(`<meta name="plop-version" content="0.0.0">`)
	releaseShape = regexp.MustCompile(`^v?(\d+\.\d+\.\d+)$`)
)

// clientRelease is the version the web app names itself by: the server's own release. A build that
// isn't a release counts as newer than any, so it's never taken for one that's too old.
func clientRelease(release string) string {
	if m := releaseShape.FindStringSubmatch(release); m != nil {
		return m[1]
	}
	return "99.0.0-dev"
}

// renderPages returns every embedded page with its static files' addresses tied to the build, so a
// page never runs another build's scripts.
func renderPages(build, release string) map[string][]byte {
	names, err := fs.Glob(web.Files, "*.html")
	if err != nil {
		panic(fmt.Errorf("web: list pages: %w", err))
	}
	pages := make(map[string][]byte, len(names))
	for _, name := range names {
		raw, err := fs.ReadFile(web.Files, name)
		if err != nil {
			panic(fmt.Errorf("web: read %s: %w", name, err))
		}
		raw = bytes.Replace(raw, releaseMeta, bytes.Replace(releaseMeta, []byte("0.0.0"), []byte(clientRelease(release)), 1), 1)
		pages[name] = staticRef.ReplaceAll(raw, []byte(`${1}/static/`+build+`/$2"`))
	}
	return pages
}

// page serves one rendered page.
func (h *Handler) page(name string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Write(h.pages[name])
	})
}

// staticFiles serves the embedded assets. Under this build's own address they never change; without
// one they're checked each time.
func (h *Handler) staticFiles() http.Handler {
	files := http.FileServerFS(web.Files)
	versioned := http.StripPrefix(h.webVersion+"/", files)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/") || strings.HasSuffix(r.URL.Path, ".html") {
			http.NotFound(w, r)
			return
		}
		if strings.HasPrefix(r.URL.Path, h.webVersion+"/") {
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
			versioned.ServeHTTP(w, r)
			return
		}
		w.Header().Set("Cache-Control", "no-cache")
		files.ServeHTTP(w, r)
	})
}

// ServeWebVersion says which build is served, for an open page to compare with its own.
func (h *Handler) ServeWebVersion(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	fmt.Fprint(w, h.webVersion)
}

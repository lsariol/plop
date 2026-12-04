package api

import (
	"fmt"
	"io/fs"
	"net/http"
	"path"
	"regexp"

	"github.com/lsariol/plop/web"
)

// staticRef matches a page's reference to one of its own static files, without a query.
var staticRef = regexp.MustCompile(`((?:href|src)="/static/[^"?#]+)"`)

// renderPages returns every embedded page with its static references tied to version.
func renderPages(version string) map[string][]byte {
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
		pages[name] = staticRef.ReplaceAll(raw, []byte(`$1?v=`+version+`"`))
	}
	return pages
}

// page serves one rendered page.
func (h *Handler) page(name string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h.servePage(w, r, name)
	})
}

func (h *Handler) servePage(w http.ResponseWriter, r *http.Request, name string) {
	body, ok := h.pages[name]
	if !ok {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Write(body)
}

// staticFiles serves the embedded assets: this build's versioned addresses never change, anything else is checked each time.
func (h *Handler) staticFiles() http.Handler {
	files := http.FileServerFS(web.Files)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("v") == h.webVersion && path.Ext(r.URL.Path) != ".html" {
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		} else {
			w.Header().Set("Cache-Control", "no-cache")
		}
		files.ServeHTTP(w, r)
	})
}

package api

import (
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
)

func versionedHandler() *Handler {
	return &Handler{webVersion: "abc12345", pages: renderPages("abc12345")}
}

// Every static file a page links to carries the build's version, so a new page never runs an old script.
func TestPagesCarryVersion(t *testing.T) {
	h := versionedHandler()
	ref := regexp.MustCompile(`(?:href|src)="(/static/[^"]*)"`)
	for _, name := range []string{"app.html", "settings.html", "login.html", "home.html", "createaccount.html"} {
		rec := httptest.NewRecorder()
		h.servePage(rec, httptest.NewRequest(http.MethodGet, "/", nil), name)
		if ct := rec.Header().Get("Content-Type"); ct != "text/html; charset=utf-8" {
			t.Errorf("%s: Content-Type = %q", name, ct)
		}
		refs := ref.FindAllStringSubmatch(rec.Body.String(), -1)
		if len(refs) == 0 {
			t.Errorf("%s: no static references found", name)
		}
		for _, m := range refs {
			if !strings.HasSuffix(m[1], "?v=abc12345") {
				t.Errorf("%s: %s has no version", name, m[1])
			}
		}
	}
	if !strings.Contains(string(h.pages["app.html"]), `src="/static/app.js?v=abc12345"`) {
		t.Error("app.html doesn't load the versioned app.js")
	}
}

func TestStaticCacheHeaders(t *testing.T) {
	h := versionedHandler()
	files := http.StripPrefix("/static/", h.staticFiles())
	tests := []struct {
		url, want string
	}{
		{"/static/app.js?v=abc12345", "public, max-age=31536000, immutable"},
		{"/static/app.js", "no-cache"},
		{"/static/app.js?v=00000000", "no-cache"},
		{"/static/offline.html?v=abc12345", "no-cache"},
	}
	for _, tt := range tests {
		rec := httptest.NewRecorder()
		files.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, tt.url, nil))
		if rec.Code != http.StatusOK {
			t.Errorf("%s: status %d", tt.url, rec.Code)
		}
		if got := rec.Header().Get("Cache-Control"); got != tt.want {
			t.Errorf("%s: Cache-Control = %q, want %q", tt.url, got, tt.want)
		}
	}
}

func TestServiceWorkerCarriesVersion(t *testing.T) {
	rec := httptest.NewRecorder()
	versionedHandler().ServeServiceWorker(rec, httptest.NewRequest(http.MethodGet, "/sw.js", nil))
	body := rec.Body.String()
	if strings.Contains(body, "__ASSET_HASH__") || !strings.Contains(body, "const VERSION = 'abc12345';") {
		t.Error("sw.js doesn't carry the build's version")
	}
	if !strings.Contains(body, "cache: 'reload'") {
		t.Error("sw.js precaches through the HTTP cache")
	}
}

package site

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func serveWithHeaders(publicOrigin, path string, inner http.HandlerFunc) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	SecurityHeaders(publicOrigin, inner).ServeHTTP(rec, httptest.NewRequest("GET", path, nil))
	return rec
}

func TestSecurityHeaders(t *testing.T) {
	rec := serveWithHeaders("https://plop.example.com", "/app", func(w http.ResponseWriter, r *http.Request) {})
	h := rec.Header()

	csp := h.Get("Content-Security-Policy")
	for _, want := range []string{
		"default-src 'none'",
		"style-src 'self'",
		"script-src 'self'",
		"connect-src 'self' wss://plop.example.com",
		"manifest-src 'self'",
		"worker-src 'self'",
		"media-src blob:",
		"base-uri 'none'",
		"form-action 'self'",
		"frame-ancestors 'none'",
	} {
		if !strings.Contains(csp, want) {
			t.Errorf("CSP %q is missing %q", csp, want)
		}
	}
	if strings.Contains(csp, "unsafe") || strings.Contains(csp, "data:") {
		t.Errorf("CSP must not allow anything inline: %q", csp)
	}
	for header, want := range map[string]string{
		"X-Frame-Options":           "DENY",
		"X-Content-Type-Options":    "nosniff",
		"Referrer-Policy":           "same-origin",
		"Strict-Transport-Security": "max-age=31536000; includeSubDomains",
	} {
		if got := h.Get(header); got != want {
			t.Errorf("%s = %q, want %q", header, got, want)
		}
	}
	if h.Get("Permissions-Policy") == "" {
		t.Error("Permissions-Policy is not set")
	}
}

func TestSecurityHeadersWithoutPublicOrigin(t *testing.T) {
	csp := serveWithHeaders("", "/", func(w http.ResponseWriter, r *http.Request) {}).Header().Get("Content-Security-Policy")
	if !strings.Contains(csp, "connect-src 'self';") {
		t.Errorf("CSP = %q, want connect-src limited to 'self'", csp)
	}
	if strings.Contains(csp, "wss://") || strings.Contains(csp, "ws://") {
		t.Errorf("CSP = %q must not name a WebSocket host when PUBLIC_ORIGIN is unset", csp)
	}
}

func TestCacheControl(t *testing.T) {
	noop := func(w http.ResponseWriter, r *http.Request) {}
	for _, path := range []string{"/", "/app", "/api/v1/devices", "/health"} {
		if got := serveWithHeaders("", path, noop).Header().Get("Cache-Control"); got != "no-store" {
			t.Errorf("%s: Cache-Control = %q, want no-store", path, got)
		}
	}
	for _, path := range []string{"/static/app.js", "/sw.js"} {
		if got := serveWithHeaders("", path, noop).Header().Get("Cache-Control"); got != "" {
			t.Errorf("%s: Cache-Control = %q, want unset (static assets stay cacheable)", path, got)
		}
	}
	// A handler's own Cache-Control wins (the static files set theirs).
	rec := serveWithHeaders("", "/static/app.js", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-cache")
	})
	if got := rec.Header().Get("Cache-Control"); got != "no-cache" {
		t.Errorf("handler override: Cache-Control = %q, want no-cache", got)
	}
}

func TestWSOriginFor(t *testing.T) {
	for in, want := range map[string]string{
		"https://plop.example.com": "wss://plop.example.com",
		"http://localhost:8080":    "ws://localhost:8080",
		"":                         "",
		"plop.example.com":         "",
	} {
		if got := wsOriginFor(in); got != want {
			t.Errorf("wsOriginFor(%q) = %q, want %q", in, got, want)
		}
	}
}

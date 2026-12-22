package api

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/lsariol/plop/internal/config"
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
	for _, path := range []string{"/", "/app", "/settings", "/desktops", "/auth/login", "/health"} {
		if got := serveWithHeaders("", path, noop).Header().Get("Cache-Control"); got != "no-store" {
			t.Errorf("%s: Cache-Control = %q, want no-store", path, got)
		}
	}
	for _, path := range []string{"/static/app.js", "/sw.js"} {
		if got := serveWithHeaders("", path, noop).Header().Get("Cache-Control"); got != "" {
			t.Errorf("%s: Cache-Control = %q, want unset (static assets stay cacheable)", path, got)
		}
	}
	// A handler's own Cache-Control wins (SSE and the service worker set theirs).
	rec := serveWithHeaders("", "/events", func(w http.ResponseWriter, r *http.Request) {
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

func TestCheckWSOrigin(t *testing.T) {
	tests := []struct {
		name         string
		publicOrigin string
		origin       string
		want         bool
	}{
		{"desktop client sends no Origin", "", "", true},
		{"no Origin, origin configured", "https://plop.example.com", "", true},
		{"browser on the configured origin", "https://plop.example.com", "https://plop.example.com", true},
		{"browser on another origin", "https://plop.example.com", "https://evil.example.net", false},
		{"any browser origin when none configured", "", "https://plop.example.com", false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			h := &Handler{cfg: config.Config{PublicOrigin: tt.publicOrigin}}
			r := httptest.NewRequest("GET", "/ws/client", nil)
			if tt.origin != "" {
				r.Header.Set("Origin", tt.origin)
			}
			if got := h.checkWSOrigin(r); got != tt.want {
				t.Errorf("checkWSOrigin = %v, want %v", got, tt.want)
			}
		})
	}
}

func TestRejectCrossOrigin(t *testing.T) {
	ok := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) })
	tests := []struct {
		name, method, publicOrigin, host string
		headers                          map[string]string
		want                             int
	}{
		{"get is never checked", "GET", "https://plop.example", "plop.example", map[string]string{"Origin": "https://evil.example"}, 204},
		{"desktop client without headers", "POST", "https://plop.example", "plop.example", nil, 204},
		{"own origin", "POST", "https://plop.example", "plop.example", map[string]string{"Origin": "https://plop.example", "Sec-Fetch-Site": "same-origin"}, 204},
		{"foreign origin", "POST", "https://plop.example", "plop.example", map[string]string{"Origin": "https://evil.example"}, 403},
		{"sibling site", "DELETE", "https://plop.example", "plop.example", map[string]string{"Sec-Fetch-Site": "same-site"}, 403},
		{"cross site", "PUT", "https://plop.example", "plop.example", map[string]string{"Sec-Fetch-Site": "cross-site"}, 403},
		{"typed into the address bar", "POST", "https://plop.example", "plop.example", map[string]string{"Sec-Fetch-Site": "none"}, 204},
		{"no public origin: same host", "POST", "", "localhost:8080", map[string]string{"Origin": "http://localhost:8080"}, 204},
		{"no public origin: other host", "POST", "", "localhost:8080", map[string]string{"Origin": "http://evil.example"}, 403},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			r := httptest.NewRequest(tt.method, "http://"+tt.host+"/upload", nil)
			for k, v := range tt.headers {
				r.Header.Set(k, v)
			}
			w := httptest.NewRecorder()
			RejectCrossOrigin(tt.publicOrigin, ok).ServeHTTP(w, r)
			if w.Code != tt.want {
				t.Errorf("status = %d, want %d", w.Code, tt.want)
			}
		})
	}
}

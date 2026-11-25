package wizard

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestLocalOnly(t *testing.T) {
	// Build the handler for a fixed port; Host/Origin are supplied by the test
	// so no real socket is needed.
	const p = 4321
	h := localOnly(p, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	host := fmt.Sprintf("127.0.0.1:%d", p)

	tests := []struct {
		name    string
		method  string
		host    string
		headers map[string]string
		want    int
	}{
		{"GET to 127.0.0.1", "GET", host, nil, 200},
		{"GET to localhost", "GET", fmt.Sprintf("localhost:%d", p), nil, 200},
		{"GET to localhost, mixed case", "GET", fmt.Sprintf("LocalHost:%d", p), nil, 200},
		{"DNS rebinding: attacker hostname", "GET", fmt.Sprintf("evil.example:%d", p), nil, 403},
		{"Host without port", "GET", "127.0.0.1", nil, 403},
		{"Host with wrong port", "GET", "127.0.0.1:9999", nil, 403},

		{"typed URL (Sec-Fetch-Site none)", "GET", host, map[string]string{"Sec-Fetch-Site": "none"}, 200},
		{"same-origin fetch", "GET", host, map[string]string{"Sec-Fetch-Site": "same-origin"}, 200},
		{"cross-site request", "GET", host, map[string]string{"Sec-Fetch-Site": "cross-site"}, 403},
		{"same-site request", "GET", host, map[string]string{"Sec-Fetch-Site": "same-site"}, 403},

		{"POST json from the page itself", "POST", host, map[string]string{"Content-Type": "application/json", "Origin": fmt.Sprintf("http://127.0.0.1:%d", p)}, 200},
		{"POST json with charset", "POST", host, map[string]string{"Content-Type": "application/json; charset=utf-8"}, 200},
		{"POST json from foreign origin", "POST", host, map[string]string{"Content-Type": "application/json", "Origin": "https://evil.example"}, 403},
		{"POST json from opaque origin", "POST", host, map[string]string{"Content-Type": "application/json", "Origin": "null"}, 403},
		{"cross-site form post (text/plain)", "POST", host, map[string]string{"Content-Type": "text/plain"}, 415},
		{"cross-site form post (urlencoded)", "POST", host, map[string]string{"Content-Type": "application/x-www-form-urlencoded"}, 415},
		{"POST with no content type", "POST", host, nil, 415},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req := httptest.NewRequest(tt.method, "/config", strings.NewReader("{}"))
			req.Host = tt.host
			for k, v := range tt.headers {
				req.Header.Set(k, v)
			}
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != tt.want {
				t.Errorf("status = %d, want %d", rec.Code, tt.want)
			}
		})
	}
}

func TestLocalOnlySetsFramingAndCacheHeaders(t *testing.T) {
	h := localOnly(4321, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	req := httptest.NewRequest("GET", "/config", nil)
	req.Host = "127.0.0.1:4321"
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if got := rec.Header().Get("X-Frame-Options"); got != "DENY" {
		t.Errorf("X-Frame-Options = %q, want DENY", got)
	}
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		t.Errorf("Cache-Control = %q, want no-store", got)
	}
}

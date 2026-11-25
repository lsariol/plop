package api

import (
	"net/http/httptest"
	"testing"

	"github.com/lsariol/plop/internal/config"
)

func TestClientIP(t *testing.T) {
	tests := []struct {
		name    string
		trusted bool
		headers map[string]string
		want    string
	}{
		{"untrusted ignores all headers", false, map[string]string{"CF-Connecting-IP": "1.1.1.1", "X-Real-IP": "2.2.2.2", "X-Forwarded-For": "3.3.3.3"}, "9.9.9.9"},
		{"trusted prefers CF-Connecting-IP", true, map[string]string{"CF-Connecting-IP": "1.1.1.1", "X-Real-IP": "2.2.2.2", "X-Forwarded-For": "3.3.3.3"}, "1.1.1.1"},
		{"trusted ignores spoofable X-Real-IP", true, map[string]string{"X-Real-IP": "2.2.2.2"}, "9.9.9.9"},
		{"trusted ignores X-Forwarded-For", true, map[string]string{"X-Forwarded-For": "6.6.6.6, 7.7.7.7"}, "9.9.9.9"},
		{"trusted ignores a malformed CF-Connecting-IP", true, map[string]string{"CF-Connecting-IP": "not an ip"}, "9.9.9.9"},
		{"trusted with no headers falls back to peer", true, nil, "9.9.9.9"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			h := &Handler{cfg: config.Config{TrustedProxy: tt.trusted}}
			r := httptest.NewRequest("GET", "/", nil)
			r.RemoteAddr = "9.9.9.9:1234"
			for k, v := range tt.headers {
				r.Header.Set(k, v)
			}
			if got := h.clientIP(r); got != tt.want {
				t.Errorf("clientIP() = %q, want %q", got, tt.want)
			}
		})
	}
}

package request

import (
	"net/http/httptest"
	"testing"
)

func TestLimitKey(t *testing.T) {
	for ip, want := range map[string]string{
		"203.0.113.7":          "203.0.113.7",
		"::ffff:203.0.113.7":   "203.0.113.7",
		"2001:db8:1:2:3:4:5:6": "2001:db8:1:2::/64",
		"fe80::1%eth0":         "fe80::/64",
		"not an address":       "not an address",
	} {
		if got := LimitKey(ip); got != want {
			t.Errorf("LimitKey(%q) = %q, want %q", ip, got, want)
		}
	}
}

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
			r := httptest.NewRequest("GET", "/", nil)
			r.RemoteAddr = "9.9.9.9:1234"
			for k, v := range tt.headers {
				r.Header.Set(k, v)
			}
			if got := ClientIP(r, tt.trusted); got != tt.want {
				t.Errorf("ClientIP() = %q, want %q", got, tt.want)
			}
		})
	}
}

func TestIsCrossOrigin(t *testing.T) {
	tests := []struct {
		name, publicOrigin, host string
		headers                  map[string]string
		want                     bool
	}{
		{"no browser headers", "https://plop.example", "plop.example", nil, false},
		{"own origin", "https://plop.example", "plop.example", map[string]string{"Origin": "https://plop.example", "Sec-Fetch-Site": "same-origin"}, false},
		{"foreign origin", "https://plop.example", "plop.example", map[string]string{"Origin": "https://evil.example"}, true},
		{"sibling site", "https://plop.example", "plop.example", map[string]string{"Sec-Fetch-Site": "same-site"}, true},
		{"cross site", "https://plop.example", "plop.example", map[string]string{"Sec-Fetch-Site": "cross-site"}, true},
		{"typed into the address bar", "https://plop.example", "plop.example", map[string]string{"Sec-Fetch-Site": "none"}, false},
		{"no public origin: same host", "", "localhost:8080", map[string]string{"Origin": "http://localhost:8080"}, false},
		{"no public origin: other host", "", "localhost:8080", map[string]string{"Origin": "http://evil.example"}, true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			r := httptest.NewRequest("POST", "http://"+tt.host+"/api/v1/transfers", nil)
			for k, v := range tt.headers {
				r.Header.Set(k, v)
			}
			if got := IsCrossOrigin(r, tt.publicOrigin); got != tt.want {
				t.Errorf("IsCrossOrigin() = %v, want %v", got, tt.want)
			}
		})
	}
}

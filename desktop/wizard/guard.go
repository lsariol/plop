package wizard

import (
	"mime"
	"net/http"
	"strconv"
	"strings"
)

// localOnly protects the wizard's loopback HTTP servers (setup and config
// editor) from web pages the user happens to be browsing. Those servers have no
// login, so without this any site could POST to them: overwrite the download
// folders, or re-pair the client against an attacker's server.
//
// It requires that a request:
//   - is addressed to 127.0.0.1:port or localhost:port (defeats DNS rebinding),
//   - carries no foreign Origin and isn't a cross-site fetch per Sec-Fetch-Site,
//   - if it changes state, sends application/json (a cross-site page can't send
//     that without a CORS preflight, which these servers never approve).
func localOnly(port int, next http.Handler) http.Handler {
	p := strconv.Itoa(port)
	hosts := map[string]bool{"127.0.0.1:" + p: true, "localhost:" + p: true}
	origins := map[string]bool{"http://127.0.0.1:" + p: true, "http://localhost:" + p: true}

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !hosts[strings.ToLower(r.Host)] {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if o := r.Header.Get("Origin"); o != "" && !origins[o] {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if s := r.Header.Get("Sec-Fetch-Site"); s != "" && s != "same-origin" && s != "none" {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
			if err != nil || mt != "application/json" {
				http.Error(w, "content type must be application/json", http.StatusUnsupportedMediaType)
				return
			}
		}
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Cache-Control", "no-store")
		next.ServeHTTP(w, r)
	})
}

package api

import (
	"bufio"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/lsariol/blackboxlog"
)

// Middleware wraps the routes in what every request passes through, outermost
// first: security headers, request logging, the cross-origin check.
func Middleware(publicOrigin string, log *slog.Logger, routes http.Handler) http.Handler {
	return SecurityHeaders(publicOrigin, RequestLogger(log, RejectCrossOrigin(publicOrigin, routes)))
}

// RequestLogger logs every request except health checks, with a short request ID.
func RequestLogger(log *slog.Logger, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		reqID := uuid.New().String()[:8]
		w.Header().Set("X-Request-ID", reqID)

		rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
		ctx := blackboxlog.WithRequestID(r.Context(), reqID)
		next.ServeHTTP(rec, r.WithContext(ctx))

		if r.URL.Path == "/health" {
			return
		}
		log.InfoContext(ctx, "request",
			"method", r.Method,
			"path", r.URL.Path,
			"status", rec.status,
			"duration_ms", time.Since(start).Milliseconds(),
		)
	})
}

type statusRecorder struct {
	http.ResponseWriter
	status int
	wrote  bool
}

func (r *statusRecorder) WriteHeader(code int) {
	if !r.wrote {
		r.status = code
		r.wrote = true
		r.ResponseWriter.WriteHeader(code)
	}
}

func (r *statusRecorder) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	h, ok := r.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, fmt.Errorf("underlying ResponseWriter does not implement http.Hijacker")
	}
	return h.Hijack()
}

func (r *statusRecorder) Flush() {
	if f, ok := r.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

// Unwrap lets http.ResponseController traverse this wrapper to reach the real writer.
func (r *statusRecorder) Unwrap() http.ResponseWriter {
	return r.ResponseWriter
}

// RejectCrossOrigin refuses state-changing requests a browser sent from another
// site, on top of the SameSite cookie: a foreign Origin, or Sec-Fetch-Site other
// than same-origin. Requests without these headers (the desktop client, curl)
// aren't browsers acting for a page and pass.
func RejectCrossOrigin(publicOrigin string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet, http.MethodHead, http.MethodOptions:
			next.ServeHTTP(w, r)
			return
		}
		site := r.Header.Get("Sec-Fetch-Site")
		origin := r.Header.Get("Origin")
		if (site != "" && site != "same-origin" && site != "none") || (origin != "" && !isOwnOrigin(origin, publicOrigin, r)) {
			writeError(w, "cross-site request refused", http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// isOwnOrigin reports whether origin is this site: PUBLIC_ORIGIN when set,
// otherwise the host the request was sent to.
func isOwnOrigin(origin, publicOrigin string, r *http.Request) bool {
	if publicOrigin != "" {
		return origin == publicOrigin
	}
	u, err := url.Parse(origin)
	return err == nil && u.Host == r.Host
}

// SecurityHeaders sets the security response headers on every response.
// publicOrigin (e.g. "https://plop.example.com") is optional; when set, its
// WebSocket equivalent is added to the CSP connect-src.
//
// Everything outside /static/ and /sw.js is marked no-store so authenticated
// pages and API responses are never kept in a browser or proxy cache. Handlers
// that set their own Cache-Control (events, sw.js) override this.
func SecurityHeaders(publicOrigin string, next http.Handler) http.Handler {
	connectSrc := "'self'"
	if wsOrigin := wsOriginFor(publicOrigin); wsOrigin != "" {
		connectSrc += " " + wsOrigin
	}
	csp := "default-src 'self'; " +
		"script-src 'self'; " +
		"connect-src " + connectSrc + "; " +
		"img-src 'self' data: blob:; " +
		"style-src 'self' 'unsafe-inline'; " +
		"object-src 'none'; " +
		"base-uri 'self'; " +
		"form-action 'self'; " +
		"frame-ancestors 'none'"

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Referrer-Policy", "same-origin")
		h.Set("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
		h.Set("Content-Security-Policy", csp)
		if !strings.HasPrefix(r.URL.Path, "/static/") && r.URL.Path != "/sw.js" {
			h.Set("Cache-Control", "no-store")
		}
		next.ServeHTTP(w, r)
	})
}

// wsOriginFor converts an http(s) origin to its ws(s) equivalent, or "" if
// origin is empty or not http(s).
func wsOriginFor(origin string) string {
	switch {
	case strings.HasPrefix(origin, "https://"):
		return "wss://" + strings.TrimPrefix(origin, "https://")
	case strings.HasPrefix(origin, "http://"):
		return "ws://" + strings.TrimPrefix(origin, "http://")
	}
	return ""
}

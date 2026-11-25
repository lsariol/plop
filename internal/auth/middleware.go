// Cookie extraction and route protections
package auth

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/lsariol/plop/internal/store"
)

// ctxKey is an unexported type for context keys in this package.
type ctxKey string

// UsernameKey is the context key under which RequireSession stores the
// authenticated username. Handlers can read it with:
//
//	username, _ := r.Context().Value(auth.UsernameKey).(string)
const UsernameKey ctxKey = "username"

// DesktopUserKey is the context key under which RequireDesktopToken stores the
// user ID associated with the authenticated desktop token.
const DesktopUserKey ctxKey = "desktop_user"

// DesktopIDKey is the context key under which RequireDesktopToken stores the
// authenticated desktop's ID.
const DesktopIDKey ctxKey = "desktop_id"

// RequireSession is middleware that protects a route behind a valid session cookie.
// On success it stores the authenticated username in the request context under
// UsernameKey before calling the next handler. Without one, page navigations are
// redirected to /login and everything else gets a 401.
func RequireSession(s *store.Store, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cookie, err := r.Cookie("session")
		if err != nil {
			denySession(w, r)
			return
		}

		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()

		username, err := s.SessionUser(ctx, cookie.Value)
		if errors.Is(err, store.ErrNotFound) {
			denySession(w, r)
			return
		}
		if err != nil {
			http.Error(w, "internal error", http.StatusInternalServerError)
			return
		}

		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), UsernameKey, username)))
	})
}

// denySession rejects a request without a valid session. Page navigations are
// redirected to /login; everything else (fetch, XHR, EventSource) gets a 401
// JSON body, because following a redirect would hand the caller the login page
// with a 200 status.
func denySession(w http.ResponseWriter, r *http.Request) {
	if isPageRequest(r) {
		http.Redirect(w, r, "/login", http.StatusFound)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusUnauthorized)
	w.Write([]byte(`{"error":"unauthorized"}`))
}

// isPageRequest reports whether the request is a browser page navigation.
// Sec-Fetch-Mode is authoritative when present; older clients fall back to
// an Accept header that asks for HTML.
func isPageRequest(r *http.Request) bool {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		return false
	}
	if mode := r.Header.Get("Sec-Fetch-Mode"); mode != "" {
		return mode == "navigate"
	}
	return strings.Contains(r.Header.Get("Accept"), "text/html")
}

// RequireDesktopToken is middleware that protects desktop routes (WS, payload download).
// It looks up the Bearer token and stores the desktop's ID and owning user ID in
// the request context.
func RequireDesktopToken(s *store.Store, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if !ok || token == "" || strings.ContainsAny(token, " \t") {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}

		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()

		d, err := s.AuthenticateDesktop(ctx, token)
		if errors.Is(err, store.ErrNotFound) {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		if err != nil {
			http.Error(w, "internal error", http.StatusInternalServerError)
			return
		}

		reqCtx := context.WithValue(r.Context(), DesktopUserKey, d.UserID)
		next.ServeHTTP(w, r.WithContext(context.WithValue(reqCtx, DesktopIDKey, d.ID)))
	})
}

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

// UsernameKey holds the username RequireSession authenticated.
const UsernameKey ctxKey = "username"

// DesktopUserKey holds the user of the desktop RequireDesktopToken authenticated.
const DesktopUserKey ctxKey = "desktop_user"

// DesktopIDKey holds the ID of the desktop RequireDesktopToken authenticated.
const DesktopIDKey ctxKey = "desktop_id"

// RequireSession puts the session's username under UsernameKey, or denies the request.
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

// denySession redirects page navigations to /login and gives the rest a 401, not a login page as a 200.
func denySession(w http.ResponseWriter, r *http.Request) {
	if isPageRequest(r) {
		http.Redirect(w, r, "/login", http.StatusFound)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusUnauthorized)
	w.Write([]byte(`{"error":"unauthorized"}`))
}

// isPageRequest reports a page navigation, by Sec-Fetch-Mode or else an Accept header asking for HTML.
func isPageRequest(r *http.Request) bool {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		return false
	}
	if mode := r.Header.Get("Sec-Fetch-Mode"); mode != "" {
		return mode == "navigate"
	}
	return strings.Contains(r.Header.Get("Accept"), "text/html")
}

// RequireDesktopToken puts the Bearer token's desktop and user in the request context.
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

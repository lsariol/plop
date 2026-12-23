// Cookie extraction and route protections
package auth

import (
	"context"
	"errors"
	"log/slog"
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
func RequireSession(s *store.Store, log *slog.Logger, next http.Handler) http.Handler {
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
			refuseUnchecked(w, r, log, "session not checked", err)
			return
		}

		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), UsernameKey, username)))
	})
}

// refuseUnchecked answers for a lookup that broke, and logs it unless the client just left.
func refuseUnchecked(w http.ResponseWriter, r *http.Request, log *slog.Logger, msg string, err error) {
	if r.Context().Err() == nil {
		log.ErrorContext(r.Context(), msg, "err", err)
	}
	http.Error(w, "internal error", http.StatusInternalServerError)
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
func RequireDesktopToken(s *store.Store, log *slog.Logger, next http.Handler) http.Handler {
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
			refuseUnchecked(w, r, log, "desktop token not checked", err)
			return
		}

		reqCtx := context.WithValue(r.Context(), DesktopUserKey, d.UserID)
		next.ServeHTTP(w, r.WithContext(context.WithValue(reqCtx, DesktopIDKey, d.ID)))
	})
}

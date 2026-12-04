package api

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/lsariol/plop/web"
)

func (h *Handler) Login(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 1<<10)
	var body struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, "invalid request body", http.StatusBadRequest)
		return
	}
	if body.Username == "" || body.Password == "" {
		writeError(w, "username and password are required", http.StatusBadRequest)
		return
	}

	authenticated, err := h.store.Authenticate(r.Context(), body.Username, body.Password)
	if err != nil {
		h.log.ErrorContext(r.Context(), "authenticate", "user", body.Username, "err", err)
		writeError(w, "internal error", http.StatusInternalServerError)
		return
	}
	if !authenticated {
		h.log.WarnContext(r.Context(), "login failed", "user", body.Username, "ip", h.clientIP(r))
		writeError(w, "invalid credentials", http.StatusUnauthorized)
		return
	}

	token, err := h.store.CreateSession(r.Context(), body.Username, sessionTTL)
	if err != nil {
		h.log.ErrorContext(r.Context(), "create session", "user", body.Username, "err", err)
		writeError(w, "internal error", http.StatusInternalServerError)
		return
	}

	h.log.InfoContext(r.Context(), "login", "user", body.Username, "ip", h.clientIP(r))

	h.setSessionCookie(w, r, token)
	w.WriteHeader(http.StatusOK)
}

// sessionTTL is how long a login lasts.
const sessionTTL = 30 * 24 * time.Hour

// setSessionCookie sets the session cookie; an empty token clears it.
func (h *Handler) setSessionCookie(w http.ResponseWriter, r *http.Request, token string) {
	maxAge := int(sessionTTL.Seconds())
	if token == "" {
		maxAge = -1
	}
	http.SetCookie(w, &http.Cookie{
		Name:     "session",
		Value:    token,
		HttpOnly: true,
		Secure:   h.isHTTPS(r),
		SameSite: http.SameSiteLaxMode,
		Path:     "/",
		MaxAge:   maxAge,
	})
}

// isHTTPS reports whether the browser used HTTPS; X-Forwarded-Proto counts only behind the trusted proxy.
func (h *Handler) isHTTPS(r *http.Request) bool {
	return r.TLS != nil || (h.cfg.TrustedProxy && r.Header.Get("X-Forwarded-Proto") == "https")
}

func (h *Handler) ServeLogin(w http.ResponseWriter, r *http.Request) {
	if cookie, err := r.Cookie("session"); err == nil {
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		if _, err := h.store.SessionUser(ctx, cookie.Value); err == nil {
			http.Redirect(w, r, "/app", http.StatusFound)
			return
		}
	}
	http.ServeFileFS(w, r, web.Files, "login.html")
}

func (h *Handler) Logout(w http.ResponseWriter, r *http.Request) {
	cookie, err := r.Cookie("session")
	if err != nil {
		w.WriteHeader(http.StatusOK)
		return
	}

	if err := h.store.DeleteSession(r.Context(), cookie.Value); err != nil {
		h.log.ErrorContext(r.Context(), "delete session", "err", err)
		writeError(w, "internal error", http.StatusInternalServerError)
		return
	}

	h.log.InfoContext(r.Context(), "logout", "user", usernameFromCtx(r), "ip", h.clientIP(r))
	// Open event streams reconnect; the one from this browser is then refused.
	h.sseHub.CloseUser(usernameFromCtx(r))
	h.setSessionCookie(w, r, "")
	w.WriteHeader(http.StatusOK)
}

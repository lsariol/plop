package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"regexp"

	"github.com/lsariol/plop/internal/store"
	"github.com/lsariol/plop/web"
)

// ServeCreateAccount shows the sign-up page, or sends people to login while sign-ups are closed.
func (h *Handler) ServeCreateAccount(w http.ResponseWriter, r *http.Request) {
	if !h.cfg.AllowRegistration {
		http.Redirect(w, r, "/login", http.StatusFound)
		return
	}
	http.ServeFileFS(w, r, web.Files, "createaccount.html")
}

// RegistrationOpen tells the pages whether to offer sign-up.
func (h *Handler) RegistrationOpen(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]bool{"open": h.cfg.AllowRegistration})
}

func (h *Handler) Register(w http.ResponseWriter, r *http.Request) {
	if !h.cfg.AllowRegistration {
		writeError(w, "registration is disabled", http.StatusForbidden)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 1<<10)
	var body struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, "invalid request body", http.StatusBadRequest)
		return
	}

	if !usernamePattern.MatchString(body.Username) {
		writeError(w, "username must be 2–40 characters: lowercase letters, numbers, dots, dashes or underscores", http.StatusBadRequest)
		return
	}
	if msg := passwordProblem(body.Password); msg != "" {
		writeError(w, msg, http.StatusBadRequest)
		return
	}

	if err := h.store.CreateUser(r.Context(), body.Username, body.Password); err != nil {
		if errors.Is(err, store.ErrUserExists) {
			h.log.WarnContext(r.Context(), "register conflict", "user", body.Username, "ip", h.clientIP(r))
			writeError(w, "username already taken", http.StatusConflict)
			return
		}
		h.log.ErrorContext(r.Context(), "register user", "user", body.Username, "err", err)
		writeError(w, "internal error", http.StatusInternalServerError)
		return
	}

	h.log.InfoContext(r.Context(), "register", "user", body.Username, "ip", h.clientIP(r))
	w.WriteHeader(http.StatusCreated)
}

var usernamePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_.-]{1,39}$`)

// passwordProblem says why a new password is unacceptable, including over bcrypt's 72 bytes, or "".
func passwordProblem(pw string) string {
	switch {
	case len(pw) < 8:
		return "password must be at least 8 characters"
	case len(pw) > 72:
		return "password must be at most 72 bytes"
	}
	return ""
}

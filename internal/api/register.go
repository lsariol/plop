package api

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/lsariol/plop/internal/store"
)

// RegistrationOpen tells an app that hasn't updated yet whether to offer sign-up.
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

	if msg := store.UsernameProblem(body.Username); msg != "" {
		writeError(w, msg, http.StatusBadRequest)
		return
	}
	if msg := store.PasswordProblem(body.Password); msg != "" {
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

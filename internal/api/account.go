package api

import (
	"encoding/json"
	"net/http"

	"golang.org/x/crypto/bcrypt"

	"github.com/lsariol/plop/internal/store"
)

func (h *Handler) ChangePassword(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 1<<10)
	var body struct {
		CurrentPassword string `json:"current_password"`
		NewPassword     string `json:"new_password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, "invalid request body", http.StatusBadRequest)
		return
	}
	if body.CurrentPassword == "" || body.NewPassword == "" {
		writeError(w, "current_password and new_password are required", http.StatusBadRequest)
		return
	}
	if msg := store.PasswordProblem(body.NewPassword); msg != "" {
		writeError(w, "new "+msg, http.StatusBadRequest)
		return
	}

	username := usernameFromCtx(r)

	oldHash, err := h.store.CheckPassword(r.Context(), username, body.CurrentPassword)
	if err != nil {
		h.log.ErrorContext(r.Context(), "change password: authenticate", "user", username, "err", err)
		writeError(w, "internal error", http.StatusInternalServerError)
		return
	}
	if oldHash == "" {
		writeError(w, "current password is incorrect", http.StatusForbidden)
		return
	}

	newHash, err := bcrypt.GenerateFromPassword([]byte(body.NewPassword), 12)
	if err != nil {
		h.log.ErrorContext(r.Context(), "change password: hash", "user", username, "err", err)
		writeError(w, "internal error", http.StatusInternalServerError)
		return
	}

	changed, err := h.store.UpdatePassword(r.Context(), username, oldHash, string(newHash))
	if err != nil {
		h.log.ErrorContext(r.Context(), "change password: update", "user", username, "err", err)
		writeError(w, "internal error", http.StatusInternalServerError)
		return
	}
	if !changed {
		writeError(w, "current password is incorrect", http.StatusForbidden)
		return
	}

	// Every other login ends; this browser gets a fresh session.
	h.sseHub.CloseUser(username)
	if err := h.store.DeleteUserSessions(r.Context(), username); err != nil {
		h.log.ErrorContext(r.Context(), "change password: end other sessions", "user", username, "err", err)
		writeError(w, "your password was changed, but other devices are still signed in: sign out and in again", http.StatusInternalServerError)
		return
	}
	token, err := h.store.SignIn(r.Context(), username, string(newHash), sessionTTL)
	if err != nil {
		h.log.ErrorContext(r.Context(), "change password: new session", "user", username, "err", err)
		h.setSessionCookie(w, r, "")
	} else {
		h.setSessionCookie(w, r, token)
	}

	h.log.InfoContext(r.Context(), "password changed", "user", username, "ip", h.clientIP(r))
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) DeleteAccount(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 1<<10)
	var body struct {
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, "invalid request body", http.StatusBadRequest)
		return
	}
	if body.Password == "" {
		writeError(w, "password is required", http.StatusBadRequest)
		return
	}

	username := usernameFromCtx(r)

	ok, err := h.store.Authenticate(r.Context(), username, body.Password)
	if err != nil {
		h.log.ErrorContext(r.Context(), "delete account: authenticate", "user", username, "err", err)
		writeError(w, "internal error", http.StatusInternalServerError)
		return
	}
	if !ok {
		writeError(w, "incorrect password", http.StatusForbidden)
		return
	}

	if err := h.store.DeleteUser(r.Context(), username); err != nil {
		h.log.ErrorContext(r.Context(), "delete account: delete user", "user", username, "err", err)
		writeError(w, "internal error", http.StatusInternalServerError)
		return
	}

	h.hub.CloseUser(username)
	h.sseHub.CloseUser(username)
	h.log.InfoContext(r.Context(), "account deleted", "user", username, "ip", h.clientIP(r))

	h.setSessionCookie(w, r, "")
	w.WriteHeader(http.StatusNoContent)
}

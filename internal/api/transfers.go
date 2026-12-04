package api

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/lsariol/plop/internal/store"
)

// recentTransfers is how many transfers the send page lists.
const recentTransfers = 20

// ListTransfers returns the user's recent transfers, newest first, without contents.
func (h *Handler) ListTransfers(w http.ResponseWriter, r *http.Request) {
	userID := usernameFromCtx(r)
	list, err := h.store.ListTransfers(r.Context(), userID, recentTransfers)
	if err != nil {
		h.log.ErrorContext(r.Context(), "list transfers", "user", userID, "err", err)
		writeError(w, "internal error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, list)
}

// GetTransfer returns where one transfer stands.
func (h *Handler) GetTransfer(w http.ResponseWriter, r *http.Request) {
	userID := usernameFromCtx(r)
	t, err := h.store.GetTransfer(r.Context(), r.PathValue("id"), userID)
	if errors.Is(err, store.ErrNotFound) {
		writeError(w, "transfer not found", http.StatusNotFound)
		return
	}
	if err != nil {
		h.log.ErrorContext(r.Context(), "get transfer", "user", userID, "err", err)
		writeError(w, "internal error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, t)
}

// CancelTransfer stops a transfer that hasn't been delivered yet.
func (h *Handler) CancelTransfer(w http.ResponseWriter, r *http.Request) {
	userID := usernameFromCtx(r)
	id := r.PathValue("id")
	if err := h.store.CancelTransfer(r.Context(), id, userID); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeError(w, "this transfer can no longer be canceled", http.StatusConflict)
			return
		}
		h.log.ErrorContext(r.Context(), "cancel transfer", "user", userID, "err", err)
		writeError(w, "internal error", http.StatusInternalServerError)
		return
	}
	h.log.InfoContext(r.Context(), "transfer canceled", "id", id, "user", userID)
	h.publishStatus(userID, id, "canceled", "")
	w.WriteHeader(http.StatusNoContent)
}

// Session tells the page who is signed in and the upload limits.
func (h *Handler) Session(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"username":         usernameFromCtx(r),
		"max_upload_bytes": h.cfg.MaxUploadBytes,
		"max_files":        maxFiles,
		"max_text_bytes":   maxTextBytes,
		"payload_ttl_secs": int(h.cfg.PayloadTTL.Seconds()),
	})
}

// publishStatus tells the user's open pages that a transfer changed state.
func (h *Handler) publishStatus(userID, id, status, reason string) {
	data, _ := json.Marshal(map[string]string{"id": id, "status": status, "error": reason})
	h.sseHub.Publish(userID, string(data))
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

package api

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/lsariol/plop/internal/store"
)

func (h *Handler) GetDesktops(w http.ResponseWriter, r *http.Request) {
	userID := usernameFromCtx(r)
	desktops, err := h.store.GetUserDesktops(r.Context(), userID)
	if err != nil {
		h.log.ErrorContext(r.Context(), "get desktops", "user", userID, "err", err)
		writeError(w, "internal error", http.StatusInternalServerError)
		return
	}
	if desktops == nil {
		desktops = []store.DesktopInfo{}
	}
	for i := range desktops {
		desktops[i].Online = h.hub.IsDesktopConnected(desktops[i].ID)
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(desktops)
}

func (h *Handler) DeleteDesktop(w http.ResponseWriter, r *http.Request) {
	userID := usernameFromCtx(r)
	desktopID := r.PathValue("id")

	if err := h.store.DeleteDesktop(r.Context(), desktopID, userID); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeError(w, "desktop not found", http.StatusNotFound)
			return
		}
		h.log.ErrorContext(r.Context(), "delete desktop", "desktop_id", desktopID, "user", userID, "err", err)
		writeError(w, "internal error", http.StatusInternalServerError)
		return
	}

	h.hub.CloseDesktop(desktopID)
	h.log.InfoContext(r.Context(), "desktop revoked", "desktop_id", desktopID, "user", userID)
	w.WriteHeader(http.StatusNoContent)
}

// SetDefaultDesktop makes a desktop the one sends go to when they name none.
func (h *Handler) SetDefaultDesktop(w http.ResponseWriter, r *http.Request) {
	userID := usernameFromCtx(r)
	desktopID := r.PathValue("id")

	if err := h.store.SetDefaultDesktop(r.Context(), desktopID, userID); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeError(w, "desktop not found", http.StatusNotFound)
			return
		}
		h.log.ErrorContext(r.Context(), "set default desktop", "desktop_id", desktopID, "user", userID, "err", err)
		writeError(w, "internal error", http.StatusInternalServerError)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

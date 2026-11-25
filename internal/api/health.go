package api

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"time"
)

// Health answers 200 when the database answers and the payload folder is there.
func (h *Handler) Health(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	if err := h.pool.Ping(ctx); err != nil {
		writeError(w, "database unreachable", http.StatusServiceUnavailable)
		return
	}
	if info, err := os.Stat(h.cfg.PayloadDir); err != nil || !info.IsDir() {
		writeError(w, "payload folder missing", http.StatusServiceUnavailable)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]string{"status": "ok"})
}

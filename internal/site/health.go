package site

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"time"
)

// Health answers 200 when the database answers and the payload folder is there.
func (h *Handler) Health(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	if err := h.pool.Ping(ctx); err != nil {
		if r.Context().Err() == nil {
			h.log.ErrorContext(r.Context(), "health check failed", "err", fmt.Errorf("database: %w: check that Postgres is up", err))
		}
		writeError(w, "database unreachable", http.StatusServiceUnavailable)
		return
	}
	info, err := os.Stat(h.cfg.PayloadDir)
	if err == nil && !info.IsDir() {
		err = errors.New("it isn't a folder")
	}
	if err != nil {
		h.log.ErrorContext(r.Context(), "health check failed", "err", fmt.Errorf("disk: %w: check PAYLOAD_DIR and its volume", err))
		writeError(w, "payload folder missing", http.StatusServiceUnavailable)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]string{"status": "ok"})
}

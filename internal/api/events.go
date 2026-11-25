package api

import (
	"context"
	"fmt"
	"net/http"
	"time"
)

const (
	// sseHeartbeat keeps proxies from closing an idle stream and is when the
	// session is checked again.
	sseHeartbeat    = 25 * time.Second
	sseWriteTimeout = 10 * time.Second
)

// Events streams delivery events to the browser until it leaves, the session
// ends, or the server shuts down.
func (h *Handler) Events(w http.ResponseWriter, r *http.Request) {
	userID := usernameFromCtx(r)
	cookie, _ := r.Cookie("session")

	events, unsubscribe, ok := h.sseHub.Subscribe(userID)
	if !ok {
		writeError(w, "too many open event streams", http.StatusTooManyRequests)
		return
	}
	defer unsubscribe()

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no") // disable nginx buffering if behind proxy

	rc := http.NewResponseController(w)
	write := func(format string, args ...any) bool {
		// Each write gets its own deadline, replacing the server-wide one.
		rc.SetWriteDeadline(time.Now().Add(sseWriteTimeout))
		if _, err := fmt.Fprintf(w, format, args...); err != nil {
			return false
		}
		return rc.Flush() == nil
	}
	if !write(": connected\n\n") {
		return
	}

	heartbeat := time.NewTicker(sseHeartbeat)
	defer heartbeat.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case data, ok := <-events:
			if !ok {
				return
			}
			if !write("event: delivered\ndata: %s\n\n", data) {
				return
			}
		case <-heartbeat.C:
			if !h.sessionStillValid(r.Context(), cookie) || !write(": ping\n\n") {
				return
			}
		}
	}
}

// sessionStillValid reports whether a long-lived request's session hasn't
// expired or been signed out since it started.
func (h *Handler) sessionStillValid(ctx context.Context, cookie *http.Cookie) bool {
	if cookie == nil {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_, err := h.store.SessionUser(ctx, cookie.Value)
	return err == nil
}

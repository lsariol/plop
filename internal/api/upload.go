package api

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/lsariol/plop/internal/notify"
	"github.com/lsariol/plop/internal/store"
)

const (
	// uploadTimeout lets a large file on a slow phone finish; the server-wide ReadTimeout is far shorter.
	uploadTimeout = 15 * time.Minute

	maxTextBytes = 256 << 10 // message text
	maxTagsBytes = 4 << 10   // raw "tags" form value
	maxTags      = 20
	maxTagLen    = 50
	maxFiles     = 20

	errQuotaFull = "too many undelivered items are waiting on the server; they will clear once your desktop receives them"
)

// errReader keeps the body's first read error, to tell a failed read from a failed write.
type errReader struct {
	r   io.Reader
	err error
}

func (e *errReader) Read(p []byte) (int, error) {
	n, err := e.r.Read(p)
	if err != nil && err != io.EOF {
		e.err = err
	}
	return n, err
}

// Upload streams the multipart body to disk part by part, never holding a file in memory.
func (h *Handler) Upload(w http.ResponseWriter, r *http.Request) {
	userID := usernameFromCtx(r)

	// The per-upload cap, lowered to the room left in the user's quota.
	limit := h.cfg.MaxUploadBytes
	quotaBound := false
	if h.cfg.MaxPendingPayloads > 0 || h.cfg.MaxPendingBytes > 0 {
		count, used, err := h.store.PendingUsage(r.Context(), userID)
		if err != nil {
			h.log.ErrorContext(r.Context(), "pending usage", "user", userID, "err", err)
			writeError(w, "internal error", http.StatusInternalServerError)
			return
		}
		if h.cfg.MaxPendingPayloads > 0 && count >= h.cfg.MaxPendingPayloads {
			h.log.WarnContext(r.Context(), "upload rejected: pending payload quota", "user", userID, "pending", count)
			writeError(w, errQuotaFull, http.StatusTooManyRequests)
			return
		}
		if h.cfg.MaxPendingBytes > 0 {
			remaining := h.cfg.MaxPendingBytes - used
			if remaining <= 0 {
				h.log.WarnContext(r.Context(), "upload rejected: pending bytes quota", "user", userID, "pending_bytes", used)
				writeError(w, errQuotaFull, http.StatusTooManyRequests)
				return
			}
			if remaining < limit {
				limit = remaining
				quotaBound = true
			}
		}
	}

	if r.ContentLength > limit {
		if quotaBound {
			writeError(w, errQuotaFull, http.StatusTooManyRequests)
		} else {
			writeError(w, "payload too large", http.StatusRequestEntityTooLarge)
		}
		return
	}

	rc := http.NewResponseController(w)
	deadline := time.Now().Add(uploadTimeout)
	if err := rc.SetReadDeadline(deadline); err != nil {
		h.log.DebugContext(r.Context(), "upload: could not extend read deadline", "err", fmt.Errorf("http: %w", err))
	}
	if err := rc.SetWriteDeadline(deadline.Add(time.Minute)); err != nil {
		h.log.DebugContext(r.Context(), "upload: could not extend write deadline", "err", fmt.Errorf("http: %w", err))
	}

	r.Body = http.MaxBytesReader(w, r.Body, limit)
	mr, err := r.MultipartReader()
	if err != nil {
		writeError(w, "invalid upload", http.StatusBadRequest)
		return
	}

	id := uuid.New().String()
	pw, err := h.store.NewPayloadWriter(id)
	if err != nil {
		h.log.ErrorContext(r.Context(), "create payload writer", "id", id, "err", err)
		writeError(w, "internal error", http.StatusInternalServerError)
		return
	}
	committed := false
	defer func() {
		if !committed {
			pw.Abort()
		}
	}()

	var (
		text      string
		textSeen  bool
		tags      []string
		uploaded  int
		desktopID string
		key       string
	)
	for {
		part, err := mr.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			h.writeUploadFailure(w, r, err, quotaBound)
			return
		}

		switch part.FormName() {
		case "text":
			if textSeen {
				io.Copy(io.Discard, part)
				continue
			}
			textSeen = true
			b, err := io.ReadAll(io.LimitReader(part, maxTextBytes+1))
			if err != nil {
				h.writeUploadFailure(w, r, err, quotaBound)
				return
			}
			if len(b) > maxTextBytes {
				writeError(w, "message is too long", http.StatusRequestEntityTooLarge)
				return
			}
			text = string(b)
			if err := pw.SetText(text); err != nil {
				h.log.ErrorContext(r.Context(), "write message", "id", id, "err", err)
				writeError(w, "internal error", http.StatusInternalServerError)
				return
			}

		case "tags":
			b, err := io.ReadAll(io.LimitReader(part, maxTagsBytes+1))
			if err != nil {
				h.writeUploadFailure(w, r, err, quotaBound)
				return
			}
			if len(b) > maxTagsBytes {
				writeError(w, "too many tags", http.StatusBadRequest)
				return
			}
			tags = splitTags(string(b))
			if err := validateTags(tags); err != nil {
				writeError(w, err.Error(), http.StatusBadRequest)
				return
			}

		case "idempotency_key":
			b, err := io.ReadAll(io.LimitReader(part, 100))
			if err != nil {
				h.writeUploadFailure(w, r, err, quotaBound)
				return
			}
			key = strings.TrimSpace(string(b))

		case "desktop_id":
			b, err := io.ReadAll(io.LimitReader(part, 100))
			if err != nil {
				h.writeUploadFailure(w, r, err, quotaBound)
				return
			}
			desktopID = strings.TrimSpace(string(b))

		case "files":
			if part.FileName() == "" {
				io.Copy(io.Discard, part)
				continue
			}
			if uploaded >= maxFiles {
				writeError(w, "too many files", http.StatusBadRequest)
				return
			}
			src := &errReader{r: part}
			if err := pw.AddFile(part.FileName(), part.Header.Get("Content-Type"), src); err != nil {
				if src.err != nil {
					h.writeUploadFailure(w, r, src.err, quotaBound)
					return
				}
				h.log.ErrorContext(r.Context(), "write upload", "id", id, "err", err)
				writeError(w, "internal error", http.StatusInternalServerError)
				return
			}
			uploaded++

		default:
			io.Copy(io.Discard, part)
		}
	}

	if text == "" && uploaded == 0 {
		writeError(w, "nothing to send", http.StatusBadRequest)
		return
	}

	desktopID, ok := h.targetDesktop(w, r, userID, desktopID)
	if !ok {
		return
	}

	payload := store.Payload{
		ID:        id,
		ExpiresAt: time.Now().Add(h.cfg.PayloadTTL),
		UserID:    userID,
		Text:      text,
		Tags:      tags,
		DesktopID: desktopID,

		IdempotencyKey: key,
	}
	err = pw.Commit(r.Context(), payload)
	if errors.Is(err, store.ErrDuplicate) {
		// A retry of a send that already arrived: answer as the first time.
		committed = true
		h.replyDuplicate(w, r, userID, key)
		return
	}
	if err != nil {
		h.log.ErrorContext(r.Context(), "save payload", "id", id, "err", err)
		writeError(w, "internal error", http.StatusInternalServerError)
		return
	}
	committed = true

	h.log.InfoContext(r.Context(), "upload", "user", userID, "desktop_id", desktopID, "files", uploaded, "tags", tags, "ip", h.clientIP(r))

	// Counted as the pending list counts it: the message is saved as a file too.
	fileCount := uploaded
	if text != "" {
		fileCount++
	}
	readyJSON, _ := json.Marshal(store.PayloadReadyMsg{
		ID:        payload.ID,
		Text:      payload.Text,
		Tags:      payload.Tags,
		FileCount: fileCount,
	})
	msg := notify.WSMessage{Type: "payload_ready", Payload: readyJSON}
	connected := false
	if desktopID != "" {
		h.hub.SendToDesktop(desktopID, msg)
		connected = h.hub.IsDesktopConnected(desktopID)
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusAccepted)
	json.NewEncoder(w).Encode(map[string]any{
		"id":                id,
		"desktop_id":        desktopID,
		"desktop_connected": connected,
	})
}

// replyDuplicate answers a retried upload with the transfer the first attempt made.
func (h *Handler) replyDuplicate(w http.ResponseWriter, r *http.Request, userID, key string) {
	t, err := h.store.TransferByKey(r.Context(), key, userID)
	if err != nil {
		h.log.ErrorContext(r.Context(), "find repeated upload", "user", userID, "err", err)
		writeError(w, "internal error", http.StatusInternalServerError)
		return
	}
	h.log.InfoContext(r.Context(), "upload repeated", "user", userID, "id", t.ID)
	writeJSON(w, http.StatusAccepted, map[string]any{
		"id":                t.ID,
		"desktop_id":        t.DesktopID,
		"desktop_connected": t.DesktopID != "" && h.hub.IsDesktopConnected(t.DesktopID),
		"repeated":          true,
	})
}

// targetDesktop picks the named desktop or the default, writing the error when !ok; "" means none is paired yet.
func (h *Handler) targetDesktop(w http.ResponseWriter, r *http.Request, userID, named string) (id string, ok bool) {
	if named != "" {
		mine, err := h.store.DesktopBelongsTo(r.Context(), named, userID)
		if err != nil {
			h.log.ErrorContext(r.Context(), "check upload target", "user", userID, "err", err)
			writeError(w, "internal error", http.StatusInternalServerError)
			return "", false
		}
		if !mine {
			writeError(w, "that computer isn't paired with your account", http.StatusBadRequest)
			return "", false
		}
		return named, true
	}
	id, err := h.store.DefaultDesktop(r.Context(), userID)
	if err != nil {
		h.log.ErrorContext(r.Context(), "find default desktop", "user", userID, "err", err)
		writeError(w, "internal error", http.StatusInternalServerError)
		return "", false
	}
	return id, true
}

// writeUploadFailure answers a body read error with 413 (too large), 408 (timeout) or 400.
func (h *Handler) writeUploadFailure(w http.ResponseWriter, r *http.Request, err error, quotaBound bool) {
	var maxBytesErr *http.MaxBytesError
	var netErr net.Error
	switch {
	case errors.As(err, &maxBytesErr):
		if quotaBound {
			writeError(w, errQuotaFull, http.StatusTooManyRequests)
		} else {
			writeError(w, "payload too large", http.StatusRequestEntityTooLarge)
		}
	case errors.As(err, &netErr) && netErr.Timeout():
		writeError(w, "upload timed out", http.StatusRequestTimeout)
	default:
		h.log.WarnContext(r.Context(), "read upload", "err", fmt.Errorf("http: %w", err))
		writeError(w, "invalid upload", http.StatusBadRequest)
	}
}

func validateTags(tags []string) error {
	if len(tags) > maxTags {
		return errors.New("too many tags")
	}
	for _, t := range tags {
		if len(t) > maxTagLen {
			return errors.New("tag is too long")
		}
	}
	return nil
}

func splitTags(s string) []string {
	var tags []string
	for _, t := range strings.Split(s, ",") {
		if trimmed := strings.TrimSpace(t); trimmed != "" {
			tags = append(tags, trimmed)
		}
	}
	return tags
}

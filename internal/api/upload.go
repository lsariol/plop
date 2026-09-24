package api

import (
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/lsariol/plop/internal/notify"
	"github.com/lsariol/plop/internal/store"
)

const (
	// uploadTimeout is the total time one upload request may take to send its
	// body. The server-wide ReadTimeout is far too short for a large file on a
	// slow mobile connection, so Upload extends the deadline for its own request.
	uploadTimeout = 15 * time.Minute

	maxTextBytes = 256 << 10 // message text
	maxTagsBytes = 4 << 10   // raw "tags" form value
	maxTags      = 20
	maxTagLen    = 50
	maxFiles     = 20
)

// errReader remembers the first error returned by the wrapped reader so a
// failed write can be told apart from a failed read of the request body.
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

// Upload streams the multipart body straight to disk: parts are handled in
// the order they arrive and no file is ever held in memory.
func (h *Handler) Upload(w http.ResponseWriter, r *http.Request) {
	if r.ContentLength > h.cfg.MaxUploadBytes {
		writeError(w, "payload too large", http.StatusRequestEntityTooLarge)
		return
	}

	rc := http.NewResponseController(w)
	deadline := time.Now().Add(uploadTimeout)
	if err := rc.SetReadDeadline(deadline); err != nil {
		slog.Debug("upload: could not extend read deadline", "error", err)
	}
	if err := rc.SetWriteDeadline(deadline.Add(time.Minute)); err != nil {
		slog.Debug("upload: could not extend write deadline", "error", err)
	}

	r.Body = http.MaxBytesReader(w, r.Body, h.cfg.MaxUploadBytes)
	mr, err := r.MultipartReader()
	if err != nil {
		writeError(w, "invalid upload", http.StatusBadRequest)
		return
	}

	id := uuid.New().String()
	pw, err := h.store.NewPayloadWriter(id)
	if err != nil {
		slog.Error("create payload writer", "id", id, "error", err)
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
		text     string
		textSeen bool
		tags     []string
		uploaded int
	)
	for {
		part, err := mr.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			h.writeUploadFailure(w, err)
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
				h.writeUploadFailure(w, err)
				return
			}
			if len(b) > maxTextBytes {
				writeError(w, "message is too long", http.StatusRequestEntityTooLarge)
				return
			}
			text = string(b)
			if err := pw.SetText(text); err != nil {
				slog.Error("write message", "id", id, "error", err)
				writeError(w, "internal error", http.StatusInternalServerError)
				return
			}

		case "tags":
			b, err := io.ReadAll(io.LimitReader(part, maxTagsBytes+1))
			if err != nil {
				h.writeUploadFailure(w, err)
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
					h.writeUploadFailure(w, src.err)
					return
				}
				slog.Error("write upload", "id", id, "error", err)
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

	userID := usernameFromCtx(r)
	payload := store.Payload{
		ID:        id,
		ExpiresAt: time.Now().Add(h.cfg.PayloadTTL),
		UserID:    userID,
		Text:      text,
		Tags:      tags,
	}
	if err := pw.Commit(r.Context(), payload); err != nil {
		slog.Error("save payload", "id", id, "error", err)
		writeError(w, "internal error", http.StatusInternalServerError)
		return
	}
	committed = true

	slog.Info("upload", "user", userID, "files", uploaded, "tags", tags, "ip", h.clientIP(r))

	readyJSON, _ := json.Marshal(store.PayloadReadyMsg{
		ID:        payload.ID,
		Text:      payload.Text,
		Tags:      payload.Tags,
		FileCount: uploaded,
	})
	h.hub.SendToUser(userID, notify.WSMessage{
		Type:    "payload_ready",
		Payload: readyJSON,
	})

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusAccepted)
	json.NewEncoder(w).Encode(map[string]any{
		"id":                id,
		"desktop_connected": h.hub.HasConnectedClients(userID),
	})
}

// writeUploadFailure maps an error from reading the request body to a status:
// 413 for an oversized body, 408 for a timeout, 400 for anything malformed.
func (h *Handler) writeUploadFailure(w http.ResponseWriter, err error) {
	var maxBytesErr *http.MaxBytesError
	var netErr net.Error
	switch {
	case errors.As(err, &maxBytesErr):
		writeError(w, "payload too large", http.StatusRequestEntityTooLarge)
	case errors.As(err, &netErr) && netErr.Timeout():
		writeError(w, "upload timed out", http.StatusRequestTimeout)
	default:
		slog.Warn("read upload", "error", err)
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

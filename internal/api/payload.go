package api

import (
	"archive/zip"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"github.com/lsariol/plop/internal/store"
)

// downloadTimeout is how long one payload download may take to write.
const downloadTimeout = 30 * time.Minute

func (h *Handler) GetPayload(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	userID := desktopUserFromCtx(r)

	payload, err := h.store.GetPayload(r.Context(), id, userID)
	if errors.Is(err, store.ErrNotFound) {
		writeError(w, "payload not found", http.StatusNotFound)
		return
	}
	if err != nil {
		slog.Error("get payload", "id", id, "error", err)
		writeError(w, "internal error", http.StatusInternalServerError)
		return
	}

	// A large payload can take far longer to send than the server-wide
	// WriteTimeout allows, so extend the deadline for this response only.
	if err := http.NewResponseController(w).SetWriteDeadline(time.Now().Add(downloadTimeout)); err != nil {
		slog.Debug("download: could not extend write deadline", "error", err)
	}

	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", `attachment; filename="payload.zip"`)

	zw := zip.NewWriter(w)

	for _, f := range payload.Files {
		path := filepath.Join(h.cfg.PayloadDir, id, "files", f.Name)
		if err := addFileToZip(zw, f.Name, path); err != nil {
			slog.Error("zip file", "file", f.Name, "payload", id, "error", err)
			// Abort the connection so the client sees a failed download. Returning
			// normally would end the response as a valid ZIP missing this file, which
			// the desktop would extract and acknowledge as delivered.
			panic(http.ErrAbortHandler)
		}
	}
	if err := zw.Close(); err != nil {
		slog.Warn("finish zip", "payload", id, "error", err)
	}
}

func (h *Handler) AckPayload(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	userID := desktopUserFromCtx(r)

	if err := h.markDelivered(r.Context(), id, userID); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeError(w, "payload not found", http.StatusNotFound)
			return
		}
		slog.Error("ack payload", "id", id, "error", err)
		writeError(w, "internal error", http.StatusInternalServerError)
		return
	}

	w.WriteHeader(http.StatusOK)
}

func addFileToZip(zw *zip.Writer, name, path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()

	// Store, don't compress: uploads are mostly media that is already compressed,
	// so Deflate would spend CPU for no size benefit.
	fw, err := zw.CreateHeader(&zip.FileHeader{Name: name, Method: zip.Store})
	if err != nil {
		return err
	}

	_, err = io.Copy(fw, f)
	return err
}

// markDelivered records a successful delivery: it removes the payload and tells
// the user's browser, which is waiting on the "delivered" event. The WebSocket
// ack and the REST ack both go through here so they can't drift apart.
func (h *Handler) markDelivered(ctx context.Context, id, userID string) error {
	if err := h.store.AckPayload(ctx, id, userID); err != nil {
		return err
	}
	slog.Info("payload delivered", "id", id, "user", userID)
	data, _ := json.Marshal(map[string]string{"id": id})
	h.sseHub.Publish(userID, string(data))
	return nil
}

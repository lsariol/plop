package api

import (
	"archive/zip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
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
	desktop := desktopFromCtx(r)

	payload, err := h.store.GetPayload(r.Context(), id, desktop)
	if errors.Is(err, store.ErrNotFound) {
		writeError(w, "payload not found", http.StatusNotFound)
		return
	}
	if err != nil {
		h.log.ErrorContext(r.Context(), "get payload", "id", id, "err", err)
		writeError(w, "internal error", http.StatusInternalServerError)
		return
	}

	// A large payload outlasts the server's WriteTimeout, so extend this response's deadline.
	if err := http.NewResponseController(w).SetWriteDeadline(time.Now().Add(downloadTimeout)); err != nil {
		h.log.DebugContext(r.Context(), "download: could not extend write deadline", "err", fmt.Errorf("http: %w", err))
	}

	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", `attachment; filename="payload.zip"`)

	zw := zip.NewWriter(w)

	for _, f := range payload.Files {
		path := filepath.Join(h.cfg.PayloadDir, id, "files", f.Name)
		if err := addFileToZip(zw, f.Name, path); err != nil {
			h.logDownloadFailure(r, "zip file", "file", f.Name, "payload", id, "err", err)
			// Abort, or the desktop would get a valid ZIP missing this file and acknowledge it.
			panic(http.ErrAbortHandler)
		}
	}
	if err := zw.Close(); err != nil {
		h.logDownloadFailure(r, "finish zip", "payload", id, "err", fmt.Errorf("zip: %w", err))
		panic(http.ErrAbortHandler)
	}
}

// GetManifest lists the files a payload's download holds, with sizes and checksums.
func (h *Handler) GetManifest(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	payload, err := h.store.GetPayload(r.Context(), id, desktopFromCtx(r))
	if errors.Is(err, store.ErrNotFound) {
		writeError(w, "payload not found", http.StatusNotFound)
		return
	}
	if err != nil {
		h.log.ErrorContext(r.Context(), "get manifest", "id", id, "err", err)
		writeError(w, "internal error", http.StatusInternalServerError)
		return
	}
	files := payload.Files
	if files == nil {
		files = []store.File{}
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(store.Manifest{Files: files})
}

func (h *Handler) AckPayload(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")

	if err := h.markDelivered(r.Context(), id, desktopFromCtx(r)); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeError(w, "payload not found", http.StatusNotFound)
			return
		}
		h.log.ErrorContext(r.Context(), "ack payload", "id", id, "err", err)
		writeError(w, "internal error", http.StatusInternalServerError)
		return
	}

	w.WriteHeader(http.StatusOK)
}

// logDownloadFailure warns when the desktop went away mid-download and errors otherwise.
func (h *Handler) logDownloadFailure(r *http.Request, msg string, args ...any) {
	if r.Context().Err() != nil {
		h.log.WarnContext(r.Context(), msg+": desktop disconnected", args...)
		return
	}
	h.log.ErrorContext(r.Context(), msg, args...)
}

func addFileToZip(zw *zip.Writer, name, path string) error {
	f, err := os.Open(path)
	if err != nil {
		return fmt.Errorf("disk: %w", err)
	}
	defer f.Close()

	// Store, don't deflate: uploads are mostly media that's already compressed.
	fw, err := zw.CreateHeader(&zip.FileHeader{Name: name, Method: zip.Store})
	if err != nil {
		return fmt.Errorf("zip: %w", err)
	}
	if _, err := io.Copy(fw, f); err != nil {
		return fmt.Errorf("zip: %w", err)
	}
	return nil
}

// markDelivered records a delivery once and tells the browser; the WebSocket and REST acks both use it.
func (h *Handler) markDelivered(ctx context.Context, id string, d store.Desktop) error {
	newly, err := h.store.MarkDelivered(ctx, id, d)
	if err != nil || !newly {
		return err
	}
	h.log.InfoContext(ctx, "payload delivered", "id", id, "user", d.UserID, "desktop_id", d.ID)
	h.publishStatus(d.UserID, id, "delivered", "")
	return nil
}

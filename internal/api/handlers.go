package api

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/lsariol/plop/internal/auth"
	"github.com/lsariol/plop/internal/config"
	"github.com/lsariol/plop/internal/notify"
	"github.com/lsariol/plop/internal/request"
	"github.com/lsariol/plop/internal/sse"
	"github.com/lsariol/plop/internal/store"
)

type Handler struct {
	pool       *pgxpool.Pool
	hub        *notify.Hub
	sseHub     *sse.Hub
	store      *store.Store
	cfg        config.Config
	log        *slog.Logger
	webVersion string // the build: a hash of the embedded web assets and the release
	pages      map[string][]byte

	signOutEverywhere func(ctx context.Context, username string) error
}

// New's signOutEverywhere ends every session of a user, in all versions of the API.
func New(pool *pgxpool.Pool, hub *notify.Hub, sseHub *sse.Hub, store *store.Store, signOutEverywhere func(context.Context, string) error, cfg config.Config, log *slog.Logger) *Handler {
	version := computeWebVersion(cfg.Version)
	return &Handler{
		pool:       pool,
		hub:        hub,
		sseHub:     sseHub,
		store:      store,
		cfg:        cfg,
		log:        log,
		webVersion: version,
		pages:      renderPages(version, cfg.Version),

		signOutEverywhere: signOutEverywhere,
	}
}

func writeError(w http.ResponseWriter, message string, status int) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(map[string]string{"error": message})
}

// usernameFromCtx returns the authenticated username stored by RequireSession middleware.
func usernameFromCtx(r *http.Request) string {
	u, _ := r.Context().Value(auth.UsernameKey).(string)
	return u
}

// desktopFromCtx returns the desktop authenticated by RequireDesktopToken middleware.
func desktopFromCtx(r *http.Request) store.Desktop {
	u, _ := r.Context().Value(auth.DesktopUserKey).(string)
	id, _ := r.Context().Value(auth.DesktopIDKey).(string)
	return store.Desktop{ID: id, UserID: u}
}

func (h *Handler) clientIP(r *http.Request) string {
	return request.ClientIP(r, h.cfg.TrustedProxy)
}

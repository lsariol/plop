package api

import (
	"encoding/json"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"strings"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/lsariol/plop/internal/auth"
	"github.com/lsariol/plop/internal/config"
	"github.com/lsariol/plop/internal/notify"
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
	webVersion string // hash of embedded web assets; injected into sw.js CACHE_NAME
}

func New(pool *pgxpool.Pool, hub *notify.Hub, sseHub *sse.Hub, store *store.Store, cfg config.Config, log *slog.Logger) *Handler {
	return &Handler{
		pool:       pool,
		hub:        hub,
		sseHub:     sseHub,
		store:      store,
		cfg:        cfg,
		log:        log,
		webVersion: computeWebVersion(),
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

// clientIP returns the client's address. With TRUSTED_PROXY=true it's
// CF-Connecting-IP, which Cloudflare's edge sets; X-Forwarded-For and X-Real-IP
// are ignored because anyone can send them. Only enable this when the server is
// reachable solely through Cloudflare.
func (h *Handler) clientIP(r *http.Request) string {
	if h.cfg.TrustedProxy {
		if ip, err := netip.ParseAddr(strings.TrimSpace(r.Header.Get("CF-Connecting-IP"))); err == nil {
			return ip.String()
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

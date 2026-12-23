// Package site serves the web app and its pages, the health check, and the headers around every answer.
package site

import (
	"encoding/json"
	"log/slog"
	"net/http"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/lsariol/plop/internal/config"
)

type Handler struct {
	pool       *pgxpool.Pool
	cfg        config.Config
	log        *slog.Logger
	webVersion string // the build: a hash of the embedded web assets and the release
	pages      map[string][]byte
}

func New(pool *pgxpool.Pool, cfg config.Config, log *slog.Logger) *Handler {
	version := computeWebVersion(cfg.Version)
	return &Handler{
		pool:       pool,
		cfg:        cfg,
		log:        log,
		webVersion: version,
		pages:      renderPages(version, cfg.Version),
	}
}

func writeError(w http.ResponseWriter, message string, status int) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(map[string]string{"error": message})
}

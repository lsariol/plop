package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/joho/godotenv"
	"github.com/lsariol/blackboxlog"
	"github.com/lsariol/plop/internal/api"
	"github.com/lsariol/plop/internal/auth"
	"github.com/lsariol/plop/internal/config"
	"github.com/lsariol/plop/internal/db"
	"github.com/lsariol/plop/internal/notify"
	"github.com/lsariol/plop/internal/sse"
	"github.com/lsariol/plop/internal/store"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "health" {
		os.Exit(runHealth())
	}

	if err := godotenv.Load(); err != nil {
		// Not fatal — production runs on real env vars, not a .env file.
	}

	log := blackboxlog.New(blackboxlog.Options{})
	slog.SetDefault(log)

	cfg, err := config.Load()
	if err != nil {
		log.Error("configuration invalid", "err", fmt.Errorf("config: %w", err))
		os.Exit(1)
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	if err := db.Migrate(ctx, cfg.MigratorURL, log); err != nil {
		log.Error("migrations failed", "err", err)
		os.Exit(1)
	}

	pool, err := db.New(ctx, cfg.DatabaseURL)
	if err != nil {
		log.Error("database unreachable", "err", fmt.Errorf("database: %w", err))
		os.Exit(1)
	}
	defer pool.Close()

	s := store.New(pool, cfg.PayloadDir, log)
	s.StartCleanup(ctx, 5*time.Minute)

	hub := notify.NewHub(log)
	sseHub := sse.NewHub()
	h := api.New(pool, hub, sseHub, s, cfg, log)

	requireSession := func(next http.Handler) http.Handler {
		return auth.RequireSession(pool, next)
	}
	requireClient := func(next http.Handler) http.Handler {
		return auth.RequireDesktopToken(pool, next)
	}

	mux := http.NewServeMux()
	api.RegisterRoutes(mux, h, ctx, requireSession, requireClient)

	srv := &http.Server{
		Addr:              ":" + cfg.ServerPort,
		Handler:           api.SecurityHeaders(cfg.PublicOrigin, api.RequestLogger(log, mux)),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       60 * time.Second,
		WriteTimeout:      120 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	go func() {
		log.Info("listening", "port", cfg.ServerPort)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Error("server stopped", "err", fmt.Errorf("http: %w", err))
			os.Exit(1)
		}
	}()

	<-ctx.Done()
	stop()

	log.Info("shutting down")
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		log.Warn("shutdown cut short", "err", fmt.Errorf("http: %w", err))
	}
	log.Info("shutdown complete")
}

// runHealth asks the server in this container; the compose healthcheck runs it.
func runHealth() int {
	port := os.Getenv("SERVER_PORT")
	if port == "" {
		port = "8080"
	}
	client := http.Client{Timeout: 3 * time.Second}
	resp, err := client.Get("http://localhost:" + port + "/health")
	if err != nil {
		fmt.Fprintf(os.Stderr, "✗ health: %v\n", err)
		return 1
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		fmt.Fprintf(os.Stderr, "✗ health: the server answered %s\n", resp.Status)
		return 1
	}
	return 0
}

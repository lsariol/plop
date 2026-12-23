package main

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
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
	v1 "github.com/lsariol/plop/internal/v1"
	"github.com/lsariol/plop/internal/v1/storage"
)

func main() {
	if len(os.Args) > 1 {
		os.Exit(runCommand(os.Args[1], os.Args[2:]))
	}

	// Production has no .env file; a broken one locally is an error.
	envErr := godotenv.Load()

	log := blackboxlog.New(blackboxlog.Options{})
	slog.SetDefault(log)

	if envErr != nil && !errors.Is(envErr, fs.ErrNotExist) {
		log.Error(".env unreadable", "err", fmt.Errorf("config: %w: fix or remove .env", envErr))
		os.Exit(1)
	}

	cfg, err := config.Load()
	if err != nil {
		log.Error("configuration invalid", "err", fmt.Errorf("config: %w", err))
		os.Exit(1)
	}

	if err := checkPayloadDir(cfg.PayloadDir); err != nil {
		log.Error("payload folder unusable", "err", err)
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
		log.Error("database unreachable", "err", err)
		os.Exit(1)
	}
	defer pool.Close()

	s := store.New(pool, cfg.PayloadDir, log)
	s.StartCleanup(ctx, 5*time.Minute)

	hub := notify.NewHub(log)
	sseHub := sse.NewHub()
	v1Storage := storage.New(pool, cfg.PayloadDir, time.Now, log)
	h := api.New(pool, hub, sseHub, s, v1Storage.SignOutEverywhere, cfg, log)

	requireSession := func(next http.Handler) http.Handler {
		return auth.RequireSession(s, log, next)
	}
	requireClient := func(next http.Handler) http.Handler {
		return auth.RequireDesktopToken(s, log, next)
	}

	v1Server := v1.New(v1.Config{
		Users:         s,
		Storage:       v1Storage,
		Version:       cfg.Version,
		PublicOrigin:  cfg.PublicOrigin,
		TrustedProxy:  cfg.TrustedProxy,
		Now:           time.Now,
		Heartbeat:     30 * time.Second,
		Oldest:        v1.OldestClients,
		Log:           log,
		UserSignedOut: sseHub.CloseUser,
		UserRemoved: func(username string) {
			hub.CloseUser(username)
			sseHub.CloseUser(username)
		},
	})
	go v1Server.Run(ctx)

	mux := http.NewServeMux()
	api.RegisterRoutes(mux, h, ctx, requireSession, requireClient)
	mux.Handle("/api/v1/", v1Server)

	srv := &http.Server{
		Addr:              ":" + cfg.ServerPort,
		Handler:           api.Middleware(cfg.PublicOrigin, log, mux),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       60 * time.Second,
		WriteTimeout:      120 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	// Shutdown doesn't wait for WebSockets (hijacked) or event streams; end them.
	eventsClosed := make(chan struct{})
	srv.RegisterOnShutdown(func() {
		defer close(eventsClosed)
		hub.CloseAll()
		sseHub.CloseAll()
		closeCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		v1Server.CloseEvents(closeCtx)
	})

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
	// Docker kills the container 10 seconds after SIGTERM.
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		log.Warn("shutdown cut short", "err", fmt.Errorf("http: %w", err))
	}
	<-eventsClosed
	log.Info("shutdown complete")
}

// checkPayloadDir makes sure payloads can be written, so a bad volume fails at startup.
func checkPayloadDir(dir string) error {
	if err := os.MkdirAll(dir, 0750); err != nil {
		return fmt.Errorf("disk: %w: check PAYLOAD_DIR and the volume's owner", err)
	}
	f, err := os.CreateTemp(dir, ".write-check-*")
	if err != nil {
		return fmt.Errorf("disk: %s isn't writable: %w: check the volume's owner (the server runs as 10001)", dir, err)
	}
	f.Close()
	if err := os.Remove(f.Name()); err != nil {
		return fmt.Errorf("disk: %w", err)
	}
	return nil
}

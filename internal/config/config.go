package config

import (
	"fmt"
	"log"
	"os"
	"strconv"
	"strings"
	"time"
)

type Config struct {
	ServerPort         string
	PayloadDir         string
	MaxUploadBytes     int64
	MaxPendingBytes    int64 // per-user cap on undelivered file bytes; 0 disables
	MaxPendingPayloads int   // per-user cap on undelivered payloads; 0 disables
	PayloadTTL         time.Duration
	DatabaseURL        string
	LogFormat          string
	LogLevel           string
	AllowRegistration  bool
	TrustedProxy       bool
	PublicOrigin       string // e.g. https://plop.example.com; used for the CSP and WebSocket origin check
}

func Load() (Config, error) {
	ttlHours, err := strconv.Atoi(getEnv("PAYLOAD_TTL_HOURS", "1"))
	if err != nil {
		return Config{}, fmt.Errorf("invalid PAYLOAD_TTL_HOURS: %w", err)
	}
	maxMB, err := strconv.ParseInt(getEnv("MAX_UPLOAD_MB", "50"), 10, 64)
	if err != nil {
		return Config{}, fmt.Errorf("invalid MAX_UPLOAD_MB: %w", err)
	}

	pendingMB, err := strconv.ParseInt(getEnv("MAX_PENDING_MB", "500"), 10, 64)
	if err != nil {
		return Config{}, fmt.Errorf("invalid MAX_PENDING_MB: %w", err)
	}
	pendingCount, err := strconv.Atoi(getEnv("MAX_PENDING_PAYLOADS", "50"))
	if err != nil {
		return Config{}, fmt.Errorf("invalid MAX_PENDING_PAYLOADS: %w", err)
	}

	publicOrigin := strings.TrimRight(getEnv("PUBLIC_ORIGIN", ""), "/")
	if publicOrigin != "" && !strings.HasPrefix(publicOrigin, "https://") && !strings.HasPrefix(publicOrigin, "http://") {
		return Config{}, fmt.Errorf("invalid PUBLIC_ORIGIN %q: must start with http:// or https://", publicOrigin)
	}

	return Config{
		ServerPort:         getEnv("SERVER_PORT", "8080"),
		PayloadDir:         getEnv("PAYLOAD_DIR", "/var/plop/payloads"),
		MaxUploadBytes:     maxMB * 1024 * 1024,
		MaxPendingBytes:    pendingMB * 1024 * 1024,
		MaxPendingPayloads: pendingCount,
		PayloadTTL:         time.Duration(ttlHours) * time.Hour,
		DatabaseURL:        requireEnv("DATABASE_URL"),
		LogFormat:          getEnv("LOG_FORMAT", "text"),
		LogLevel:           getEnv("LOG_LEVEL", "info"),
		AllowRegistration:  getEnv("ALLOW_REGISTRATION", "false") == "true",
		TrustedProxy:       getEnv("TRUSTED_PROXY", "false") == "true",
		PublicOrigin:       publicOrigin,
	}, nil
}

func getEnv(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func requireEnv(key string) string {
	v := os.Getenv(key)
	if v == "" {
		log.Fatalf("required environment variable %s is not set", key)
	}
	return v
}

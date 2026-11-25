package config

import (
	"errors"
	"fmt"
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
	MigratorURL        string // runs migrations; DATABASE_MIGRATOR_URL, else DatabaseURL
	LogFormat          string
	LogLevel           string
	AllowRegistration  bool
	TrustedProxy       bool
	PublicOrigin       string // e.g. https://plop.example.com; used for the CSP and WebSocket origin check
}

// Load reads the server configuration from environment variables. Unset or
// empty variables take their defaults; malformed or out-of-range values are an
// error, so a typo fails at startup instead of silently changing behaviour.
func Load() (Config, error) {
	var errs []error
	fail := func(err error) { errs = append(errs, err) }

	dbURL := os.Getenv("DATABASE_URL")
	if dbURL == "" {
		fail(errors.New("required environment variable DATABASE_URL is not set"))
	}
	migratorURL := getEnv("DATABASE_MIGRATOR_URL", dbURL)

	port := getEnv("SERVER_PORT", "8080")
	if n, err := strconv.Atoi(port); err != nil || n < 1 || n > 65535 {
		fail(fmt.Errorf("invalid SERVER_PORT %q: must be a port number between 1 and 65535", port))
	}

	payloadDir := getEnv("PAYLOAD_DIR", "/var/plop/payloads")

	ttlHours := intEnv("PAYLOAD_TTL_HOURS", 1, 1, 24*365, fail)
	maxUploadMB := intEnv("MAX_UPLOAD_MB", 50, 1, 10240, fail)
	pendingMB := intEnv("MAX_PENDING_MB", 500, 0, 1<<20, fail)
	pendingCount := intEnv("MAX_PENDING_PAYLOADS", 50, 0, 1<<20, fail)

	logFormat := getEnv("LOG_FORMAT", "text")
	if logFormat != "text" && logFormat != "json" {
		fail(fmt.Errorf("invalid LOG_FORMAT %q: must be text or json", logFormat))
	}
	logLevel := getEnv("LOG_LEVEL", "info")
	switch logLevel {
	case "debug", "info", "warn", "error":
	default:
		fail(fmt.Errorf("invalid LOG_LEVEL %q: must be debug, info, warn or error", logLevel))
	}

	allowRegistration := boolEnv("ALLOW_REGISTRATION", false, fail)
	trustedProxy := boolEnv("TRUSTED_PROXY", false, fail)

	publicOrigin := strings.TrimRight(getEnv("PUBLIC_ORIGIN", ""), "/")
	if publicOrigin != "" && !strings.HasPrefix(publicOrigin, "https://") && !strings.HasPrefix(publicOrigin, "http://") {
		fail(fmt.Errorf("invalid PUBLIC_ORIGIN %q: must start with http:// or https://", publicOrigin))
	}

	if len(errs) > 0 {
		return Config{}, errors.Join(errs...)
	}

	return Config{
		ServerPort:         port,
		PayloadDir:         payloadDir,
		MaxUploadBytes:     int64(maxUploadMB) * 1024 * 1024,
		MaxPendingBytes:    int64(pendingMB) * 1024 * 1024,
		MaxPendingPayloads: pendingCount,
		PayloadTTL:         time.Duration(ttlHours) * time.Hour,
		DatabaseURL:        dbURL,
		MigratorURL:        migratorURL,
		LogFormat:          logFormat,
		LogLevel:           logLevel,
		AllowRegistration:  allowRegistration,
		TrustedProxy:       trustedProxy,
		PublicOrigin:       publicOrigin,
	}, nil
}

func getEnv(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

// intEnv parses an integer variable within [min, max], reporting problems via fail.
func intEnv(key string, fallback, min, max int, fail func(error)) int {
	raw := getEnv(key, strconv.Itoa(fallback))
	n, err := strconv.Atoi(raw)
	if err != nil {
		fail(fmt.Errorf("invalid %s %q: must be a whole number", key, raw))
		return fallback
	}
	if n < min || n > max {
		fail(fmt.Errorf("invalid %s %d: must be between %d and %d", key, n, min, max))
		return fallback
	}
	return n
}

// boolEnv parses a boolean variable (true/false/1/0/...), reporting problems via fail.
func boolEnv(key string, fallback bool, fail func(error)) bool {
	raw := getEnv(key, strconv.FormatBool(fallback))
	b, err := strconv.ParseBool(raw)
	if err != nil {
		fail(fmt.Errorf("invalid %s %q: must be true or false", key, raw))
		return fallback
	}
	return b
}

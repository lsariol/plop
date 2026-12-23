package config

import (
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"unicode/utf8"
)

type Config struct {
	ServerPort   string
	PayloadDir   string
	DatabaseURL  string
	MigratorURL  string // runs migrations; DATABASE_MIGRATOR_URL, else DatabaseURL
	TrustedProxy bool
	PublicOrigin string // e.g. https://plop.example.com; used for the CSP and WebSocket origin check
	Version      string // the deployed release, shown to clients
	// WebPushSecret is what the key for waking web apps comes from; empty turns that off.
	WebPushSecret string
}

const minWebPushSecret = 32 // characters

// Load reads the settings from the environment; a malformed value is an error, so a typo fails at startup.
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

	trustedProxy := boolEnv("TRUSTED_PROXY", false, fail)

	publicOrigin := strings.TrimRight(getEnv("PUBLIC_ORIGIN", ""), "/")
	if publicOrigin != "" && !strings.HasPrefix(publicOrigin, "https://") && !strings.HasPrefix(publicOrigin, "http://") {
		fail(fmt.Errorf("invalid PUBLIC_ORIGIN %q: must start with http:// or https://", publicOrigin))
	}

	webPushSecret := os.Getenv("WEBPUSH_SECRET")
	if n := utf8.RuneCountInString(webPushSecret); n > 0 && n < minWebPushSecret {
		fail(fmt.Errorf("invalid WEBPUSH_SECRET: it has %d characters and needs at least %d", n, minWebPushSecret))
	}
	if webPushSecret != "" && publicOrigin == "" {
		fail(errors.New("WEBPUSH_SECRET needs PUBLIC_ORIGIN, which tells the push services whose server this is"))
	}

	if len(errs) > 0 {
		return Config{}, errors.Join(errs...)
	}

	return Config{
		ServerPort:    port,
		PayloadDir:    payloadDir,
		DatabaseURL:   dbURL,
		MigratorURL:   migratorURL,
		TrustedProxy:  trustedProxy,
		PublicOrigin:  publicOrigin,
		Version:       getEnv("PLOP_VERSION", "dev"),
		WebPushSecret: webPushSecret,
	}, nil
}

func getEnv(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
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

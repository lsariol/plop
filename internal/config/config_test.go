package config

import (
	"strings"
	"testing"
	"time"
)

// setEnv clears every variable Load reads, then applies overrides.
func setEnv(t *testing.T, overrides map[string]string) {
	t.Helper()
	for _, k := range []string{
		"DATABASE_URL", "SERVER_PORT", "PAYLOAD_DIR", "PAYLOAD_TTL_HOURS", "MAX_UPLOAD_MB",
		"MAX_PENDING_MB", "MAX_PENDING_PAYLOADS", "LOG_FORMAT", "LOG_LEVEL",
		"ALLOW_REGISTRATION", "TRUSTED_PROXY", "PUBLIC_ORIGIN",
	} {
		t.Setenv(k, "")
	}
	for k, v := range overrides {
		t.Setenv(k, v)
	}
}

func TestLoadDefaults(t *testing.T) {
	setEnv(t, map[string]string{"DATABASE_URL": "postgres://x"})
	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.ServerPort != "8080" || cfg.PayloadTTL != time.Hour || cfg.MaxUploadBytes != 50<<20 ||
		cfg.MaxPendingBytes != 500<<20 || cfg.MaxPendingPayloads != 50 ||
		cfg.LogFormat != "text" || cfg.LogLevel != "info" ||
		cfg.AllowRegistration || cfg.TrustedProxy || cfg.PublicOrigin != "" {
		t.Errorf("unexpected defaults: %+v", cfg)
	}
}

// The values in docker-compose.yaml must always load cleanly.
func TestLoadProductionValues(t *testing.T) {
	setEnv(t, map[string]string{
		"DATABASE_URL": "postgres://x", "SERVER_PORT": "3110", "PAYLOAD_DIR": "/var/plop/payloads",
		"PAYLOAD_TTL_HOURS": "24", "MAX_UPLOAD_MB": "95", "MAX_PENDING_MB": "1000", "LOG_FORMAT": "json", "LOG_LEVEL": "info",
		"ALLOW_REGISTRATION": "false", "TRUSTED_PROXY": "true", "PUBLIC_ORIGIN": "https://plop.mobasity.com",
	})
	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.PayloadTTL != 24*time.Hour || !cfg.TrustedProxy || cfg.AllowRegistration {
		t.Errorf("unexpected config: %+v", cfg)
	}
}

func TestLoadNormalizesPublicOrigin(t *testing.T) {
	setEnv(t, map[string]string{"DATABASE_URL": "postgres://x", "PUBLIC_ORIGIN": "https://plop.example.com/"})
	cfg, err := Load()
	if err != nil || cfg.PublicOrigin != "https://plop.example.com" {
		t.Errorf("PublicOrigin = %q, err = %v; want trailing slash trimmed", cfg.PublicOrigin, err)
	}
}

func TestLoadZeroDisablesQuotas(t *testing.T) {
	setEnv(t, map[string]string{"DATABASE_URL": "postgres://x", "MAX_PENDING_MB": "0", "MAX_PENDING_PAYLOADS": "0"})
	cfg, err := Load()
	if err != nil || cfg.MaxPendingBytes != 0 || cfg.MaxPendingPayloads != 0 {
		t.Errorf("got %+v, err %v; want both quotas 0", cfg, err)
	}
}

func TestLoadRejectsBadValues(t *testing.T) {
	tests := []struct {
		name string
		env  map[string]string
		want string // substring of the error
	}{
		{"missing database url", map[string]string{"DATABASE_URL": ""}, "DATABASE_URL"},
		{"port not a number", map[string]string{"SERVER_PORT": "abc"}, "SERVER_PORT"},
		{"port out of range", map[string]string{"SERVER_PORT": "70000"}, "SERVER_PORT"},
		{"ttl zero", map[string]string{"PAYLOAD_TTL_HOURS": "0"}, "PAYLOAD_TTL_HOURS"},
		{"ttl negative", map[string]string{"PAYLOAD_TTL_HOURS": "-5"}, "PAYLOAD_TTL_HOURS"},
		{"ttl fractional", map[string]string{"PAYLOAD_TTL_HOURS": "1.5"}, "PAYLOAD_TTL_HOURS"},
		{"upload size zero", map[string]string{"MAX_UPLOAD_MB": "0"}, "MAX_UPLOAD_MB"},
		{"pending mb negative", map[string]string{"MAX_PENDING_MB": "-1"}, "MAX_PENDING_MB"},
		{"registration typo", map[string]string{"ALLOW_REGISTRATION": "yes"}, "ALLOW_REGISTRATION"},
		{"trusted proxy typo", map[string]string{"TRUSTED_PROXY": "enabled"}, "TRUSTED_PROXY"},
		{"log format", map[string]string{"LOG_FORMAT": "xml"}, "LOG_FORMAT"},
		{"log level", map[string]string{"LOG_LEVEL": "verbose"}, "LOG_LEVEL"},
		{"public origin without scheme", map[string]string{"PUBLIC_ORIGIN": "plop.example.com"}, "PUBLIC_ORIGIN"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			env := map[string]string{"DATABASE_URL": "postgres://x"}
			for k, v := range tt.env {
				env[k] = v
			}
			setEnv(t, env)
			_, err := Load()
			if err == nil || !strings.Contains(err.Error(), tt.want) {
				t.Errorf("Load error = %v, want one mentioning %s", err, tt.want)
			}
		})
	}
}

func TestLoadReportsAllProblemsAtOnce(t *testing.T) {
	setEnv(t, map[string]string{"DATABASE_URL": "postgres://x", "SERVER_PORT": "abc", "LOG_LEVEL": "loud"})
	_, err := Load()
	if err == nil || !strings.Contains(err.Error(), "SERVER_PORT") || !strings.Contains(err.Error(), "LOG_LEVEL") {
		t.Errorf("error = %v, want both SERVER_PORT and LOG_LEVEL reported", err)
	}
}

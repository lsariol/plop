package config

import (
	"strings"
	"testing"
)

// setEnv clears every variable Load reads, then applies overrides.
func setEnv(t *testing.T, overrides map[string]string) {
	t.Helper()
	for _, k := range []string{
		"DATABASE_URL", "SERVER_PORT", "PAYLOAD_DIR", "DATABASE_MIGRATOR_URL", "TRUSTED_PROXY", "PUBLIC_ORIGIN", "WEBPUSH_SECRET",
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
	if cfg.ServerPort != "8080" || cfg.MigratorURL != "postgres://x" || cfg.TrustedProxy || cfg.PublicOrigin != "" || cfg.WebPushSecret != "" {
		t.Errorf("unexpected defaults: %+v", cfg)
	}
}

// The values in docker-compose.yaml must always load cleanly.
func TestLoadProductionValues(t *testing.T) {
	setEnv(t, map[string]string{
		"DATABASE_URL": "postgres://x", "SERVER_PORT": "3110", "PAYLOAD_DIR": "/var/plop/payloads",
		"TRUSTED_PROXY": "true", "PUBLIC_ORIGIN": "https://plop.mobasity.com", "WEBPUSH_SECRET": strings.Repeat("ä", 32),
	})
	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.ServerPort != "3110" || !cfg.TrustedProxy || cfg.WebPushSecret != strings.Repeat("ä", 32) {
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

func TestLoadRejectsBadValues(t *testing.T) {
	tests := []struct {
		name string
		env  map[string]string
		want string // substring of the error
	}{
		{"missing database url", map[string]string{"DATABASE_URL": ""}, "DATABASE_URL"},
		{"port not a number", map[string]string{"SERVER_PORT": "abc"}, "SERVER_PORT"},
		{"port out of range", map[string]string{"SERVER_PORT": "70000"}, "SERVER_PORT"},
		{"trusted proxy typo", map[string]string{"TRUSTED_PROXY": "enabled"}, "TRUSTED_PROXY"},
		{"short push secret", map[string]string{"WEBPUSH_SECRET": strings.Repeat("ä", 31), "PUBLIC_ORIGIN": "https://plop.example.com"}, "WEBPUSH_SECRET"},
		{"push secret without origin", map[string]string{"WEBPUSH_SECRET": strings.Repeat("x", 32)}, "PUBLIC_ORIGIN"},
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
			if secret := tt.env["WEBPUSH_SECRET"]; err != nil && secret != "" && strings.Contains(err.Error(), secret) {
				t.Error("the error holds the secret")
			}
		})
	}
}

func TestLoadReportsAllProblemsAtOnce(t *testing.T) {
	setEnv(t, map[string]string{"DATABASE_URL": "postgres://x", "SERVER_PORT": "abc", "TRUSTED_PROXY": "maybe"})
	_, err := Load()
	if err == nil || !strings.Contains(err.Error(), "SERVER_PORT") || !strings.Contains(err.Error(), "TRUSTED_PROXY") {
		t.Errorf("error = %v, want both SERVER_PORT and TRUSTED_PROXY reported", err)
	}
}

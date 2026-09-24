package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestValidateServerURL(t *testing.T) {
	tests := []struct {
		url     string
		wantErr bool
	}{
		{"https://plop.example.com", false},
		{"https://plop.example.com:8443/base", false},
		{"http://localhost:8080", false},
		{"http://127.0.0.1:8080", false},
		{"http://[::1]:8080", false},
		{"http://plop.example.com", true}, // token would travel in clear text
		{"http://192.168.1.10:3110", true},
		{"ftp://plop.example.com", true},
		{"plop.example.com", true},
		{"https://", true},
		{"", true},
	}
	for _, tt := range tests {
		err := ValidateServerURL(tt.url)
		if (err != nil) != tt.wantErr {
			t.Errorf("ValidateServerURL(%q) error = %v, wantErr %v", tt.url, err, tt.wantErr)
		}
	}
}

func TestLoadRejectsInsecureServerURL(t *testing.T) {
	write := func(serverURL string) string {
		path := filepath.Join(t.TempDir(), "config.toml")
		content := "server_url = \"" + serverURL + "\"\nmachine_name = \"pc\"\n[tags]\ndefault_folder = \"C:/Plop\"\n"
		if err := os.WriteFile(path, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
		return path
	}

	if _, err := Load(write("https://plop.example.com")); err != nil {
		t.Errorf("https server_url rejected: %v", err)
	}
	_, err := Load(write("http://plop.example.com"))
	if err == nil || !strings.Contains(err.Error(), "https") {
		t.Errorf("http server_url on a remote host: err = %v, want an error mentioning https", err)
	}
}

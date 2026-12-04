package config

import (
	"os"
	"path/filepath"
	"reflect"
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

// Folder names that Go's %q quoting would have turned into invalid TOML survive
// a save and load, and a one-time pairing code is never written back.
func TestSaveRoundTrip(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.toml")
	in := Config{
		ServerURL:   "https://plop.example.com",
		MachineName: "Sam's PC",
		PairingCode: "ABCD1234",
		Tags: Tags{
			DefaultFolder: `C:\Users\sam\Desktop\Plop`,
			Rules:         []TagRule{{Tag: "café", Folder: "C:/Users/sam/Documents/\"Quotes\" \x7f"}},
		},
	}
	if err := Save(path, in); err != nil {
		t.Fatalf("Save: %v", err)
	}
	out, err := Load(path)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if out.PairingCode != "" {
		t.Error("pairing code was written back")
	}
	in.PairingCode = ""
	if !reflect.DeepEqual(in, out) {
		t.Errorf("round trip changed the config:\n got %+v\nwant %+v", out, in)
	}
	if matches, _ := filepath.Glob(filepath.Join(filepath.Dir(path), ".config.toml.*")); len(matches) != 0 {
		t.Errorf("temporary files left: %v", matches)
	}
}

func TestValidateTags(t *testing.T) {
	ok := Tags{DefaultFolder: `C:\Plop`, Rules: []TagRule{{Tag: "work", Folder: "D:/Work"}, {Tag: "nas", Folder: `\\nas\share`}}}
	if err := ValidateTags(ok); err != nil {
		t.Errorf("valid routing refused: %v", err)
	}
	bad := map[string]Tags{
		"relative default": {DefaultFolder: "Plop"},
		"drive-relative":   {DefaultFolder: "C:Plop"},
		"empty tag":        {DefaultFolder: `C:\Plop`, Rules: []TagRule{{Tag: " ", Folder: `C:\x`}}},
		"repeated tag":     {DefaultFolder: `C:\Plop`, Rules: []TagRule{{Tag: "Work", Folder: `C:\a`}, {Tag: "work", Folder: `C:\b`}}},
		"relative rule":    {DefaultFolder: `C:\Plop`, Rules: []TagRule{{Tag: "w", Folder: "work"}}},
	}
	for name, tags := range bad {
		if err := ValidateTags(tags); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

package config

import (
	"fmt"
	"net/url"
	"os"

	"github.com/BurntSushi/toml"
)

type TagRule struct {
	Tag    string `toml:"tag"`
	Folder string `toml:"folder"`
}

type Tags struct {
	DefaultFolder string    `toml:"default_folder"`
	Rules         []TagRule `toml:"rules"`
}

type Config struct {
	ServerURL   string `toml:"server_url"`
	MachineName string `toml:"machine_name"`
	PairingCode string `toml:"pairing_code,omitempty"`
	Tags        Tags   `toml:"tags"`
}

const defaultTemplate = `server_url   = "https://your-server-here.com"
machine_name = "My PC"

# Step 1: Log in at your server and click "Pair Desktop" to get a code
# Step 2: Add it below and restart:
# pairing_code = "XXXXXXXX"

[tags]
default_folder = "C:/Users/You/Desktop/Plop"

# [[tags.rules]]
# tag    = "work"
# folder = "C:/Users/You/Documents/Work"
`

func Load(path string) (Config, error) {
	if _, err := os.Stat(path); os.IsNotExist(err) {
		if writeErr := os.WriteFile(path, []byte(defaultTemplate), 0644); writeErr != nil {
			return Config{}, fmt.Errorf("config not found and could not write default to %s: %w", path, writeErr)
		}
		return Config{}, fmt.Errorf("config not found — default written to %s\nEdit it and restart", path)
	}

	var cfg Config
	if _, err := toml.DecodeFile(path, &cfg); err != nil {
		return Config{}, fmt.Errorf("parse config %s: %w", path, err)
	}

	if cfg.ServerURL == "" {
		return Config{}, fmt.Errorf("server_url is required in %s", path)
	}
	if err := ValidateServerURL(cfg.ServerURL); err != nil {
		return Config{}, fmt.Errorf("%s: %w", path, err)
	}
	if cfg.MachineName == "" {
		return Config{}, fmt.Errorf("machine_name is required in %s", path)
	}
	if cfg.Tags.DefaultFolder == "" {
		return Config{}, fmt.Errorf("tags.default_folder is required in %s", path)
	}

	return cfg, nil
}

// ValidateServerURL checks that raw is an http(s) URL and that anything other
// than a loopback address uses https: the desktop token is sent on every
// request, so plain http would expose it on the network.
func ValidateServerURL(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return fmt.Errorf("server_url %q is not a valid URL", raw)
	}
	switch u.Scheme {
	case "https":
		return nil
	case "http":
		switch u.Hostname() {
		case "localhost", "127.0.0.1", "::1":
			return nil
		}
		return fmt.Errorf("server_url must use https (http is only allowed for localhost): the pairing token would be sent unencrypted")
	}
	return fmt.Errorf("server_url must start with https://")
}

package main

import (
	"testing"

	"github.com/lsariol/plop/internal/v1/storage"
)

func TestParseLimits(t *testing.T) {
	hold := int64(86_400)
	before := storage.Policy{Name: storage.Queue, HoldSeconds: &hold, PendingBytes: 1, PendingTransfers: 2, MaxTransferBytes: 3}
	seconds := func(n int64) *int64 { return &n }
	tests := []struct {
		name  string
		given flags
		want  storage.Policy
	}{
		{"one size", flags{"--waiting": "5GB"}, storage.Policy{Name: storage.Queue, HoldSeconds: &hold, PendingBytes: 5 << 30, PendingTransfers: 2, MaxTransferBytes: 3}},
		{"everything", flags{"--waiting": "500 mb", "--largest": "1TB", "--transfers": "80", "--keep": "7d"},
			storage.Policy{Name: storage.Queue, HoldSeconds: seconds(604_800), PendingBytes: 500 << 20, PendingTransfers: 80, MaxTransferBytes: 1 << 40}},
		{"hours", flags{"--keep": "12h"}, storage.Policy{Name: storage.Queue, HoldSeconds: seconds(43_200), PendingBytes: 1, PendingTransfers: 2, MaxTransferBytes: 3}},
		{"until delivered", flags{"--keep": "delivered"}, storage.Policy{Name: storage.Vault, PendingBytes: 1, PendingTransfers: 2, MaxTransferBytes: 3}},
		{"not kept", flags{"--keep": "no"}, storage.Policy{Name: storage.Relay, HoldSeconds: &hold, PendingBytes: 1, PendingTransfers: 2, MaxTransferBytes: 3}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			change, err := parseLimits(tt.given)
			if err != nil {
				t.Fatal(err)
			}
			got := before
			change(&got)
			if (got.HoldSeconds == nil) != (tt.want.HoldSeconds == nil) || got.HoldSeconds != nil && *got.HoldSeconds != *tt.want.HoldSeconds {
				t.Errorf("hold = %v, want %v", got.HoldSeconds, tt.want.HoldSeconds)
			}
			got.HoldSeconds, tt.want.HoldSeconds = nil, nil
			if got != tt.want {
				t.Errorf("got %+v, want %+v", got, tt.want)
			}
		})
	}
	if change, err := parseLimits(flags{}); change != nil || err != nil {
		t.Errorf("no flags must change nothing, got error %v", err)
	}
	for flag, values := range map[string][]string{
		"--waiting":   {"", "5", "0GB", "-1GB", "1.5GB", "GB", "5KB", "99999999999999TB"},
		"--largest":   {"big"},
		"--transfers": {"", "0", "-1", "many", "100001"},
		"--keep":      {"", "7", "0d", "-1h", "366d", "8761h", "forever", "d", "7days", "2147483647d"},
	} {
		for _, value := range values {
			if _, err := parseLimits(flags{flag: value}); err == nil {
				t.Errorf("%s %q was accepted", flag, value)
			}
		}
	}
}

func TestLimitWords(t *testing.T) {
	for bytes, want := range map[int64]string{0: "0 MB", 1000: "under 1 MB", 1_048_576_000: "1000 MB", 5 << 30: "5 GB", 3 << 29: "1.5 GB"} {
		if got := sizeWords(bytes); got != want {
			t.Errorf("sizeWords(%d) = %q, want %q", bytes, got, want)
		}
	}
	for text, want := range map[string]string{"7d": "7 days", "24h": "24 hours", "1h": "1 hour", "36h": "36 hours",
		"delivered": "until delivered", "no": "not at all: both devices must be online"} {
		name, hold, err := parseKeep(text)
		if err != nil {
			t.Fatal(err)
		}
		if got := keptFor(storage.Policy{Name: name, HoldSeconds: hold}); got != want {
			t.Errorf("--keep %s shows as %q, want %q", text, got, want)
		}
	}
}

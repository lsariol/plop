package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/lsariol/plop/internal/v1/storage"
)

func runLimits(username string, given flags) error {
	change, err := parseLimits(given)
	if err != nil {
		return err
	}
	return withStorage(func(ctx context.Context, s *storage.Store) error {
		policy, used, err := s.Limits(ctx, username, change)
		var refused *storage.Refusal
		if errors.As(err, &refused) {
			return fmt.Errorf("%s Check the spelling of \"%s\"", refused.Message, username)
		}
		if err != nil {
			return err
		}
		fmt.Printf("Kept for:  %s\nWaiting:   %s of %s, %d of %d transfers\nLargest:   %s\n", keptFor(policy),
			sizeWords(used.Bytes), sizeWords(policy.PendingBytes), used.Transfers, policy.PendingTransfers, sizeWords(policy.MaxTransferBytes))
		if change != nil {
			fmt.Fprintf(os.Stderr, "✓ Changed for \"%s\".\n", username)
		}
		return nil
	})
}

// parseLimits turns the flags into one change of a policy, or nil without flags.
func parseLimits(given flags) (func(*storage.Policy), error) {
	if len(given) == 0 {
		return nil, nil
	}
	var changes []func(*storage.Policy)
	if text, ok := given["--keep"]; ok {
		name, hold, err := parseKeep(text)
		if err != nil {
			return nil, err
		}
		changes = append(changes, func(p *storage.Policy) { p.Name, p.HoldSeconds = name, hold })
	}
	for _, size := range []struct {
		flag  string
		field func(*storage.Policy) *int64
	}{
		{"--waiting", func(p *storage.Policy) *int64 { return &p.PendingBytes }},
		{"--largest", func(p *storage.Policy) *int64 { return &p.MaxTransferBytes }},
	} {
		if text, ok := given[size.flag]; ok {
			bytes, err := parseSize(text)
			if err != nil {
				return nil, fmt.Errorf("%s: %w", size.flag, err)
			}
			changes = append(changes, func(p *storage.Policy) { *size.field(p) = bytes })
		}
	}
	if text, ok := given["--transfers"]; ok {
		n, err := strconv.ParseInt(text, 10, 64)
		if err != nil || n < 1 || n > 100_000 {
			return nil, fmt.Errorf("--transfers: \"%s\" isn't a number from 1 to 100000", text)
		}
		changes = append(changes, func(p *storage.Policy) { p.PendingTransfers = n })
	}
	return func(p *storage.Policy) {
		for _, change := range changes {
			change(p)
		}
	}, nil
}

// parseKeep returns the policy for how long sends wait, and the seconds when that's limited.
func parseKeep(text string) (policy string, hold *int64, err error) {
	seconds := func(n int64) *int64 { return &n }
	switch text {
	case "delivered":
		return storage.Vault, nil, nil
	case "no":
		// It must be set, though a relayed send never waits for it.
		return storage.Relay, seconds(int64((24 * time.Hour).Seconds())), nil
	}
	unit := time.Hour
	number, isDays := strings.CutSuffix(text, "d")
	if isDays {
		unit = 24 * time.Hour
	} else if number, isDays = strings.CutSuffix(text, "h"); !isDays {
		number = ""
	}
	n, err := strconv.ParseInt(number, 10, 32)
	if err != nil || n < 1 || time.Duration(n) > 365*24*time.Hour/unit {
		return "", nil, fmt.Errorf("--keep: \"%s\" isn't a time. Use hours or days up to a year, such as 12h or 7d, or: delivered, no", text)
	}
	return storage.Queue, seconds(n * int64(unit.Seconds())), nil
}

// Sizes count in 1024s, as the apps and Windows show them.
var sizeUnits = []struct {
	name  string
	bytes int64
}{{"TB", 1 << 40}, {"GB", 1 << 30}, {"MB", 1 << 20}}

func parseSize(text string) (int64, error) {
	for _, unit := range sizeUnits {
		number, ok := strings.CutSuffix(strings.ToUpper(text), unit.name)
		if !ok {
			continue
		}
		n, err := strconv.ParseInt(strings.TrimSpace(number), 10, 64)
		if err == nil && n >= 1 && n <= 1<<50/unit.bytes {
			return n * unit.bytes, nil
		}
	}
	return 0, fmt.Errorf("\"%s\" isn't a size. Use whole MB, GB or TB, such as 500MB or 5GB", text)
}

func sizeWords(bytes int64) string {
	for _, unit := range sizeUnits {
		if bytes >= unit.bytes {
			return strings.TrimSuffix(strconv.FormatFloat(float64(bytes)/float64(unit.bytes), 'f', 1, 64), ".0") + " " + unit.name
		}
	}
	if bytes == 0 {
		return "0 MB"
	}
	return "under 1 MB"
}

func keptFor(p storage.Policy) string {
	switch {
	case p.Name == storage.Relay:
		return "not at all: both devices must be online"
	case p.HoldSeconds == nil:
		return "until delivered"
	case *p.HoldSeconds%86_400 == 0 && *p.HoldSeconds > 86_400:
		return fmt.Sprintf("%d days", *p.HoldSeconds/86_400)
	}
	switch hours := *p.HoldSeconds / 3600; {
	case *p.HoldSeconds%3600 != 0:
		return time.Duration(*p.HoldSeconds * int64(time.Second)).String()
	case hours == 1:
		return "1 hour"
	default:
		return fmt.Sprintf("%d hours", hours)
	}
}

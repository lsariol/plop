// Background TTL expiry goroutine

package store

import (
	"context"
	"time"
)

func (s *Store) StartCleanup(ctx context.Context, interval time.Duration) {
	ticker := time.NewTicker(interval)
	go func() {
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				s.log.Info("cleanup stopped")
				return
			case <-ticker.C:
				bg := context.Background()
				if err := s.DeleteExpiredPayloads(bg); err != nil {
					s.log.Error("payload cleanup", "err", err)
				}
				if err := s.DeleteExpiredSessions(bg); err != nil {
					s.log.Error("session cleanup", "err", err)
				}
				if err := s.DeleteExpiredPairingCodes(bg); err != nil {
					s.log.Error("pairing code cleanup", "err", err)
				}
			}
		}
	}()
}

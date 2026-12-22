package api

import (
	"context"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/lsariol/plop/internal/request"
)

type ipLimiter struct {
	mu      sync.Mutex
	entries map[string]*rlBucket
	max     int
	window  time.Duration
}

type rlBucket struct {
	count   int
	resetAt time.Time
}

// newIPLimiter makes a per-IP fixed-window limiter whose cleanup runs until ctx ends.
func newIPLimiter(ctx context.Context, max int, window time.Duration) *ipLimiter {
	l := &ipLimiter{entries: make(map[string]*rlBucket), max: max, window: window}
	go func() {
		t := time.NewTicker(5 * time.Minute)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				now := time.Now()
				l.mu.Lock()
				for ip, b := range l.entries {
					if now.After(b.resetAt) {
						delete(l.entries, ip)
					}
				}
				l.mu.Unlock()
			}
		}
	}()
	return l
}

func (l *ipLimiter) allow(ip string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	b, ok := l.entries[ip]
	now := time.Now()
	if !ok || now.After(b.resetAt) {
		l.entries[ip] = &rlBucket{count: 1, resetAt: now.Add(l.window)}
		return true
	}
	if b.count >= l.max {
		return false
	}
	b.count++
	return true
}

// withRateLimit limits a handler per IP, as ipFn reads it (h.clientIP respects TRUSTED_PROXY).
func withRateLimit(l *ipLimiter, ipFn func(*http.Request) string) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !l.allow(request.LimitKey(ipFn(r))) {
				w.Header().Set("Retry-After", strconv.Itoa(int(l.window.Seconds())))
				writeError(w, "too many requests", http.StatusTooManyRequests)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

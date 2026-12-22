package v1

import (
	"sync"
	"time"

	"github.com/lsariol/plop/internal/request"
	"github.com/lsariol/plop/internal/v1/storage"
)

const limitWindow = time.Minute

// limiter allows max uses a minute for each device or address.
type limiter struct {
	max       int
	perDevice bool
	now       func() time.Time
	mu        sync.Mutex
	windows   map[string]window
}

type window struct {
	used int
	ends time.Time
}

func perAddress(max int, now func() time.Time) *limiter {
	return &limiter{max: max, now: now, windows: make(map[string]window)}
}

func perDevice(max int, now func() time.Time) *limiter {
	return &limiter{max: max, perDevice: true, now: now, windows: make(map[string]window)}
}

// take counts one use, or refuses it.
func (l *limiter) take(key string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	w := l.windows[key]
	if !now.Before(w.ends) {
		w = window{ends: now.Add(limitWindow)}
	}
	if w.used >= l.max {
		return &storage.Refusal{Code: storage.RateLimited, Message: "Too many requests. Try again in a minute.", RetryAfter: w.ends.Sub(now)}
	}
	w.used++
	l.windows[key] = w
	return nil
}

func (l *limiter) forgetOld() {
	l.mu.Lock()
	defer l.mu.Unlock()
	for key, w := range l.windows {
		if !l.now().Before(w.ends) {
			delete(l.windows, key)
		}
	}
}

// inFlight allows max requests of one kind at once for each device.
type inFlight struct {
	max     int
	mu      sync.Mutex
	running map[connKey]int
}

func newInFlight(max int) *inFlight { return &inFlight{max: max, running: make(map[connKey]int)} }

// start counts a request until done is called, or refuses it.
func (f *inFlight) start(key connKey) (done func(), err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.running[key] >= f.max {
		return nil, &storage.Refusal{Code: storage.RateLimited, Message: "Too many uploads at once. Let one finish first.", RetryAfter: time.Second}
	}
	f.running[key]++
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		if f.running[key]--; f.running[key] == 0 {
			delete(f.running, key)
		}
	}, nil
}

// limit counts a request against its route's limit, if it has one.
func (s *Server) limit(c *call, l *limiter) error {
	switch {
	case l == nil:
		return nil
	case l.perDevice:
		return l.take(connKey{c.caller.Account, c.caller.Device.ID}.String())
	}
	return l.take(request.LimitKey(request.ClientIP(c.r, s.cfg.TrustedProxy)))
}

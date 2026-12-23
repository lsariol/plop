package v1

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/lsariol/plop/internal/protocol"
	"github.com/lsariol/plop/internal/v1/storage"
	"github.com/lsariol/plop/internal/webpush"
)

const (
	// quietTime is how long a connected device may say nothing about a transfer before it counts as asleep.
	quietTime = 15 * time.Second
	// pushInterval is how often the waiting pushes are looked at, besides when something happens.
	pushInterval = 5 * time.Second
	// pushesAtOnce is for each push service, so one that doesn't answer holds up only its own.
	pushesAtOnce = 4

	listTimeout = 5 * time.Second
	// With the 5 seconds a push may take, these fit in the 8 a stopping server has.
	claimTimeout  = time.Second
	settleTimeout = time.Second
)

// pushPauses come before each new try of a push that failed; after the last it's given up.
var pushPauses = []time.Duration{10 * time.Second, time.Minute, 5 * time.Minute, 30 * time.Minute}

// pushMessage is all a push says; the app asks the API for the rest.
type pushMessage struct {
	V          int         `json:"v"`
	Type       string      `json:"type"`
	TransferID protocol.ID `json:"transfer_id"`
}

// subscriptionBody never goes into a log: with it, the browser can be reached.
type subscriptionBody struct {
	Endpoint string         `json:"endpoint"`
	P256DH   protocol.Bytes `json:"p256dh"`
	Auth     protocol.Bytes `json:"auth"`
}

func (s *Server) setSubscription(c *call) error {
	if s.push == nil {
		return storage.Refuse(storage.NotFound, "This server doesn't send push notifications.")
	}
	var body subscriptionBody
	if err := c.decode(&body); err != nil {
		return err
	}
	sub := webpush.Subscription{Endpoint: body.Endpoint, P256DH: body.P256DH, Auth: body.Auth}
	if err := s.push.Check(sub); err != nil {
		return storage.Refuse(storage.InvalidRequest, err.Error()+".")
	}
	d, err := s.storage.SetSubscription(c.r.Context(), c.caller, sub, s.push.PublicKey())
	return s.deviceSaved(c, d, err)
}

func (s *Server) removeSubscription(c *call) error {
	if err := s.storage.RemoveSubscription(c.r.Context(), c.caller); err != nil {
		return err
	}
	s.devicesChanged(c.caller.Account)
	return c.noContent()
}

// canWake reports whether a subscription was made with the key this server signs with now.
func (s *Server) canWake(d storage.Device) bool {
	return s.push != nil && bytes.Equal(d.PushKey, s.push.PublicKey())
}

// lookForPushes makes the push loop look now instead of at its next turn.
func (s *Server) lookForPushes() {
	select {
	case s.pushNow <- struct{}{}:
	default: // it's about to look anyway
	}
}

// pushLoop pushes what's waiting until ctx ends, then lets the pushes under way finish.
func (s *Server) pushLoop(ctx context.Context) {
	var running sync.WaitGroup
	defer running.Wait()
	ticker := time.NewTicker(pushInterval)
	defer ticker.Stop()
	for ctx.Err() == nil {
		s.startPushes(ctx, &running)
		select {
		case <-ctx.Done():
		case <-ticker.C:
		case <-s.pushNow:
		}
	}
}

// Push looks once for devices to wake, and returns when that's done.
func (s *Server) Push(ctx context.Context) {
	var running sync.WaitGroup
	defer running.Wait()
	s.startPushes(ctx, &running)
}

// startPushes looks for devices to wake, and doesn't wait for the pushes it starts.
func (s *Server) startPushes(ctx context.Context, running *sync.WaitGroup) {
	if s.push == nil {
		return
	}
	listing, cancel := context.WithTimeout(ctx, listTimeout)
	defer cancel()
	waiting, err := s.storage.WaitingPushes(listing, s.push.PublicKey())
	if err != nil {
		if ctx.Err() == nil {
			s.log.Error("waiting pushes not read, will retry", "err", err)
		}
		return
	}
	for _, w := range waiting {
		if !s.asleep(w) || !s.pushing.begin(w) {
			continue
		}
		slots := s.pushing.slotsOf(s.push.Service(w.Host))
		running.Go(func() {
			defer s.pushing.end(w)
			slots <- struct{}{}
			defer func() { <-slots }()
			// It may have waited for its turn, or the server may be stopping, which disconnects everyone.
			if ctx.Err() == nil && s.asleep(w) {
				s.wake(context.WithoutCancel(ctx), w)
			}
		})
	}
}

// pushing keeps track of the pushes under way, those waiting for a slot included.
type pushing struct {
	mu       sync.Mutex
	underWay map[transferKey]bool
	slots    map[string]chan struct{} // by push service
}

// transferKey has the account too: clients choose the IDs of transfers.
type transferKey struct{ account, transfer protocol.ID }

func newPushing() *pushing {
	return &pushing{underWay: make(map[transferKey]bool), slots: make(map[string]chan struct{})}
}

// begin reports whether a push may start: not if it's under way already.
func (p *pushing) begin(w storage.WaitingPush) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	key := transferKey{w.Account, w.Transfer}
	if p.underWay[key] {
		return false
	}
	p.underWay[key] = true
	return true
}

func (p *pushing) end(w storage.WaitingPush) {
	p.mu.Lock()
	defer p.mu.Unlock()
	delete(p.underWay, transferKey{w.Account, w.Transfer})
}

func (p *pushing) slotsOf(service string) chan struct{} {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.slots[service] == nil {
		p.slots[service] = make(chan struct{}, pushesAtOnce)
	}
	return p.slots[service]
}

// heardAbout notes that a transfer's destination is busy with it, so it needn't be woken.
func (s *Server) heardAbout(t storage.Transfer) {
	if s.push != nil && (t.State == storage.Open || t.State == storage.Ready) {
		s.hub.heardAbout(connKey{t.Account, t.Destination}, t.ID)
	}
}

// asleep reports whether a transfer's destination needs a push to notice it.
func (s *Server) asleep(w storage.WaitingPush) bool {
	online, heard := s.hub.lastHeard(connKey{w.Account, w.Destination}, w.Transfer)
	if !online {
		// After a start, devices need a moment to connect again.
		heard = s.started
	} else if heard.Before(w.ReadyAt) {
		heard = w.ReadyAt
	}
	return s.cfg.Now().Sub(heard) >= quietTime
}

// wake sends one push and settles what follows from the answer. No lock is held while it waits.
func (s *Server) wake(ctx context.Context, w storage.WaitingPush) {
	log := s.log.With("transfer_id", w.Transfer.String(), "device_id", w.Destination.String())
	claiming, cancel := context.WithTimeout(ctx, claimTimeout)
	defer cancel()
	push, err := s.storage.ClaimPush(claiming, w, s.push.PublicKey())
	if err != nil {
		log.Error("push not claimed, will retry", "err", err)
		return
	}
	if push == nil {
		return
	}
	ttl := webpush.MaxTTL
	if push.ExpiresAt != nil {
		ttl = min(ttl, push.ExpiresAt.Sub(s.cfg.Now()))
	}
	message, _ := json.Marshal(pushMessage{1, "transfer", w.Transfer})

	err = s.push.Send(ctx, push.To, message, ttl)
	ctx, cancelSettling := context.WithTimeout(ctx, settleTimeout)
	defer cancelSettling()
	var failure *webpush.Failure
	switch {
	case err == nil:
		log.Info("push sent", "tries", push.Tries)
	case !errors.As(err, &failure):
		log.Error("push failed", "err", err)
	case failure.Gone:
		log.Info("push subscription gone, removed", "err", err)
		if err := s.storage.DropSubscription(ctx, w, push.To.Endpoint); err != nil {
			log.Error("push subscription not removed", "err", err)
			return
		}
		// The device may subscribe again while this still waits.
		s.pushAgain(ctx, w, 0)
		s.devicesChanged(w.Account)
	case failure.Retry && push.Tries <= len(pushPauses):
		pause := max(pushPauses[push.Tries-1], failure.RetryAfter)
		log.Warn("push failed, will retry", "tries", push.Tries, "retry_in_s", int(pause/time.Second), "err", err)
		s.pushAgain(ctx, w, pause)
	case failure.Unclear:
		log.Warn("push not answered, it won't be sent again", "tries", push.Tries, "err", err)
	default:
		log.Error("push failed", "tries", push.Tries, "err", err)
	}
}

func (s *Server) pushAgain(ctx context.Context, w storage.WaitingPush, after time.Duration) {
	if err := s.storage.PushAgain(ctx, w, after); err != nil {
		s.log.Error("push not put off, it won't be sent again", "transfer_id", w.Transfer.String(), "err", err)
	}
}

// Package v1 serves protocol v1 under /api/v1.
package v1

import (
	"context"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/lsariol/plop/internal/store"
	"github.com/lsariol/plop/internal/v1/storage"
	"github.com/lsariol/plop/internal/webpush"
)

const (
	basePath        = "/api/v1"
	cleanupInterval = time.Minute
	// straySweepEvery runs the slower sweep once in this many cleanups.
	straySweepEvery = 60
)

// Config is what the server needs from the rest of the program.
type Config struct {
	Users        *store.Store
	Storage      *storage.Store
	Version      string
	PublicOrigin string
	TrustedProxy bool
	Now          func() time.Time
	Heartbeat    time.Duration // between pings on an event connection
	// Oldest is the oldest accepted version of each kind of client.
	Oldest map[string]Version
	Push   *webpush.Sender // nil: devices aren't woken
	Log    *slog.Logger
}

// Server answers protocol v1's requests and keeps its event connections.
type Server struct {
	cfg     Config
	users   *store.Store
	storage *storage.Store
	log     *slog.Logger
	mux     *http.ServeMux
	hub     *hub
	push    *webpush.Sender
	pushNow chan struct{}
	pushing *pushing
	started time.Time

	signIns, registrations, joins, newTransfers, signals, tagLists, tagChanges *limiter
	uploads                                                                    *inFlight

	noticed time.Time // when noticeResets last looked; only cleanup uses it
}

func New(cfg Config) *Server {
	s := &Server{
		cfg: cfg, users: cfg.Users, storage: cfg.Storage, log: cfg.Log, mux: http.NewServeMux(),
		push: cfg.Push, pushNow: make(chan struct{}, 1), pushing: newPushing(), started: cfg.Now(), noticed: cfg.Now(),
	}
	s.hub = newHub(s.checkConnection, cfg.Heartbeat, cfg.Now, cfg.Log)

	s.signIns = perAddress(5, cfg.Now)
	s.registrations = perAddress(3, cfg.Now)
	s.joins = perAddress(10, cfg.Now)
	s.newTransfers = perDevice(60, cfg.Now)
	s.signals = perDevice(600, cfg.Now)
	s.tagLists = perDevice(300, cfg.Now)
	s.tagChanges = perDevice(60, cfg.Now)
	s.uploads = newInFlight(maxUploads)

	for _, rt := range s.routes() {
		s.mux.HandleFunc(rt.method+" "+basePath+rt.path, s.handle(rt))
	}
	s.mux.HandleFunc(basePath+"/", func(w http.ResponseWriter, r *http.Request) {
		s.writeError(w, r, storage.Refuse(storage.NotFound, "There's no such request."))
	})
	return s
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) { s.mux.ServeHTTP(w, r) }

// route is one request of the API. A route without who panics at startup, so none can forget it.
type route struct {
	method, path string
	who          access
	run          func(*call) error
	limit        *limiter
}

func (s *Server) routes() []route {
	return []route{
		{"GET", "/server", anyClient, s.getServer, nil},
		{"POST", "/auth/register", anyone, s.register, s.registrations},
		{"POST", "/auth/login", anyone, s.login, s.signIns},
		{"POST", "/auth/reset", anyone, s.resetPassword, s.signIns},
		{"POST", "/auth/join", anyone, s.join, s.joins},
		{"POST", "/auth/challenge", session, s.challenge, nil},
		{"POST", "/auth/logout", session, s.logout, nil},
		{"PUT", "/auth/password", trustedDevice, s.changePassword, nil},

		{"POST", "/devices", session, s.registerDevice, nil},
		{"GET", "/devices", anyDevice, s.listDevices, nil},
		{"PATCH", "/devices/{id}", trustedDevice, s.changeDevice, nil},
		{"PUT", "/devices/self/capabilities", trustedDevice, s.setCapabilities, nil},
		{"PUT", "/devices/self/keys", trustedDevice, s.setKey, nil},
		{"PUT", "/devices/self/push", trustedDevice, s.setSubscription, nil},
		{"DELETE", "/devices/self/push", trustedDevice, s.removeSubscription, nil},
		{"POST", "/devices/statements", anyDevice, s.addStatements, nil},
		{"DELETE", "/devices/self", evenRevoked, s.leave, nil},

		{"POST", "/pairings", trustedDevice, s.createPairing, nil},
		{"DELETE", "/pairings/{id}", trustedDevice, s.cancelPairing, nil},
		{"POST", "/pairings/requests/{id}/messages", anyDevice, s.addPairingStep, nil},
		{"GET", "/pairings/requests/{id}/messages", anyDevice, s.listPairingSteps, nil},

		{"POST", "/transfers", trustedDevice, s.createTransfer, s.newTransfers},
		{"GET", "/transfers", trustedDevice, s.listTransfers, nil},
		{"GET", "/transfers/{id}", eitherEnd, s.getTransfer, nil},
		{"PATCH", "/transfers/{id}", sender, s.setRoute, nil},
		{"GET", "/transfers/{id}/chunks", eitherEnd, s.listChunks, nil},
		{"PUT", "/transfers/{id}/chunks/{n}", sender, s.putChunk, nil},
		{"GET", "/transfers/{id}/chunks/{n}", destination, s.getChunk, nil},
		{"POST", "/transfers/{id}/received", destination, s.received, nil},
		{"POST", "/transfers/{id}/complete", sender, s.complete, nil},
		{"POST", "/transfers/{id}/cancel", sender, s.cancel, nil},
		{"POST", "/transfers/{id}/receipt", destination, s.receipt, nil},

		{"GET", "/tags", trustedDevice, s.listTags, s.tagLists},
		{"POST", "/tags", trustedDevice, s.changeTags, s.tagChanges},

		{"GET", "/account", trustedDevice, s.getAccount, nil},
		{"PATCH", "/account", trustedDevice, s.changeAccount, nil},
		{"DELETE", "/account", trustedDevice, s.deleteAccount, s.signIns},

		{"GET", "/events", eventStream, s.streamEvents, nil},
	}
}

// Run wakes devices, and cleans up now and then every minute, until ctx ends.
func (s *Server) Run(ctx context.Context) {
	if s.push != nil {
		var pushing sync.WaitGroup
		pushing.Go(func() { s.pushLoop(ctx) })
		defer pushing.Wait()
	}
	if err := s.storage.RemoveOlderSends(); err != nil {
		s.log.Warn("older API's sends not removed, will retry at the next start", "err", err)
	}
	ticker := time.NewTicker(cleanupInterval)
	defer ticker.Stop()
	for i := 0; ; i++ {
		s.cleanup(ctx, i%straySweepEvery == 0)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// Cleanup runs every cleanup once.
func (s *Server) Cleanup(ctx context.Context) { s.cleanup(ctx, true) }

func (s *Server) cleanup(parent context.Context, strays bool) {
	passes := []struct {
		name string
		run  func(context.Context) error
	}{
		{"notice reset accounts", s.noticeResets},
		{"expire transfers", s.expireTransfers},
		{"remove finished chunks", s.storage.RemoveFinishedContent},
		{"remove waiting devices", s.removeWaitingDevices},
		{"delete expired records", s.storage.DeleteExpired},
		{"forget old tags", s.storage.ForgetTags},
		{"sweep transfer folders", s.storage.SweepFolders},
		{"sweep stray chunks", s.storage.SweepStrays},
	}
	if !strays {
		passes = passes[:len(passes)-1]
	}
	for _, p := range passes {
		if parent.Err() != nil {
			return
		}
		ctx, cancel := context.WithTimeout(parent, time.Minute)
		if err := p.run(ctx); err != nil && parent.Err() == nil {
			s.log.Error("cleanup pass failed", "pass", p.name, "err", err)
		}
		cancel()
	}
	for _, l := range []*limiter{s.signIns, s.registrations, s.joins, s.newTransfers, s.signals, s.tagLists, s.tagChanges} {
		l.forgetOld()
	}
}

func (s *Server) expireTransfers(ctx context.Context) error {
	ended, err := s.storage.ExpireTransfers(ctx)
	s.transfersEnded(ctx, ended...)
	return err
}

func (s *Server) removeWaitingDevices(ctx context.Context) error {
	accounts, err := s.storage.RemoveWaitingDevices(ctx)
	for _, account := range accounts {
		s.devicesChanged(account)
	}
	return err
}

// noticeResets ends the open connections of accounts that the operator's command, another process, has reset.
func (s *Server) noticeResets(ctx context.Context) error {
	// Looking back a little further finds resets that were committed late.
	const overlap = 10 * time.Second
	now := s.cfg.Now()
	reset, err := s.storage.ResetSince(ctx, s.noticed.Add(-overlap))
	if err != nil {
		return err
	}
	s.noticed = now
	for _, account := range reset {
		s.hub.recheck(account)
	}
	return nil
}

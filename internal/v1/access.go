package v1

import (
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"github.com/gorilla/websocket"

	"github.com/lsariol/plop/internal/protocol"
	"github.com/lsariol/plop/internal/request"
	"github.com/lsariol/plop/internal/v1/storage"
)

// access says who may make a request.
type access int

const (
	_             access = iota // a route has to say
	anyClient                   // even one that's too old or doesn't say what it is
	anyone                      // no session needed
	session                     // any session, a sign-in's included
	evenRevoked                 // a device, whatever its state
	anyDevice                   // a waiting or trusted device
	trustedDevice               // a trusted device
	eitherEnd                   // a trusted device that sends or receives the transfer in the path
	sender                      // the one that sends it
	destination                 // the one that receives it
	eventStream                 // like anyDevice, but a refusal is a close code
)

// call is one request, with what authorize found out about it.
type call struct {
	w        http.ResponseWriter
	r        *http.Request
	caller   storage.Caller
	transfer storage.Transfer // for eitherEnd, sender and destination
}

func (s *Server) handle(rt route) http.HandlerFunc {
	if rt.who == 0 {
		panic(fmt.Sprintf("v1: %s %s doesn't say who may use it", rt.method, rt.path))
	}
	return func(w http.ResponseWriter, r *http.Request) {
		c := &call{w: w, r: r}
		err := s.authorize(c, rt.who)
		if err != nil && rt.who == eventStream {
			s.refuseStream(c, err)
			return
		}
		if err == nil {
			err = s.limit(c, rt.limit)
		}
		if err == nil {
			err = rt.run(c)
		}
		if err != nil {
			s.writeError(w, r, err)
		}
	}
}

// authorize decides whether the request may be made at all; every route goes through it.
func (s *Server) authorize(c *call, who access) error {
	if who == anyClient {
		return nil
	}
	if err := s.checkClient(c.r, who == eventStream); err != nil {
		return err
	}
	if who == anyone {
		return nil
	}

	token, fromCookie := sessionToken(c.r, who == eventStream)
	if token == "" {
		return storage.Refuse(storage.SignedOut, "You're signed out.")
	}
	// Another site can make a browser send its cookie, but not a token.
	changes := c.r.Method != http.MethodGet && c.r.Method != http.MethodHead
	if fromCookie && (changes || who == eventStream) && request.IsCrossOrigin(c.r, s.cfg.PublicOrigin) {
		return errCrossOrigin
	}
	caller, err := s.storage.Authenticate(c.r.Context(), storage.HashToken(token))
	if err != nil {
		return err
	}
	if caller.Cookie != fromCookie {
		return storage.Refuse(storage.SignedOut, "You're signed out.")
	}
	c.caller = caller

	switch {
	case who == session && caller.SignIn:
		return nil
	case caller.SignIn:
		return storage.Refuse(storage.NotTrusted, "Register this device first.")
	case who == evenRevoked:
		return nil
	case caller.Device.State == storage.Revoked:
		return storage.Refuse(storage.DeviceRevoked, "This device was removed from the account.")
	case who == session || who == anyDevice || who == eventStream:
		return nil
	case caller.Device.State != storage.Trusted:
		return storage.Refuse(storage.NotTrusted, "This device is waiting for approval.")
	case who == trustedDevice:
		return nil
	}
	return s.authorizeEnd(c, who)
}

var errCrossOrigin = storage.Refuse(storage.CrossOrigin, "This request came from another site.")

// authorizeEnd loads the transfer in the path for a device at one of its ends; to others it doesn't exist.
func (s *Server) authorizeEnd(c *call, who access) error {
	id, err := c.pathID()
	if err != nil {
		return err
	}
	t, err := s.storage.Transfer(c.r.Context(), c.caller.Account, id)
	if err != nil {
		return err
	}
	if t.Overdue(s.cfg.Now()) {
		if err := s.expireTransfers(c.r.Context()); err != nil {
			return err
		}
		if t, err = s.storage.Transfer(c.r.Context(), c.caller.Account, id); err != nil {
			return err
		}
	}
	isSender, isDestination := t.Sender == c.caller.Device.ID, t.Destination == c.caller.Device.ID
	switch {
	case !isSender && !isDestination:
		return storage.Refuse(storage.NotFound, "There's no such transfer.")
	case who == sender && !isSender:
		return storage.Refuse(storage.Forbidden, "Only the sender can do this.")
	case who == destination && !isDestination:
		return storage.Refuse(storage.Forbidden, "Only the destination can do this.")
	case who != eitherEnd && who != sender && who != destination:
		return fmt.Errorf("v1: access %d isn't handled", who)
	}
	if isDestination {
		s.heardAbout(t)
	}
	c.transfer = t
	return nil
}

func (c *call) pathID() (protocol.ID, error) {
	id, err := protocol.ParseID(c.r.PathValue("id"))
	if err != nil {
		return id, storage.Refuse(storage.NotFound, "There's nothing with this ID.")
	}
	return id, nil
}

// sessionToken finds the request's token: in a header, in the cookie or, for a stream, in a subprotocol.
func sessionToken(r *http.Request, stream bool) (token string, fromCookie bool) {
	if token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer "); ok {
		return strings.TrimSpace(token), false
	}
	if stream { // browsers can't set headers on a WebSocket
		for _, p := range websocket.Subprotocols(r) {
			if token, ok := strings.CutPrefix(p, "bearer."); ok {
				return token, false
			}
		}
	}
	if cookie, err := r.Cookie(cookieName); err == nil {
		return cookie.Value, true
	}
	return "", false
}

// Version is a client's major, minor and patch number.
type Version [3]int

// OldestClients are the oldest versions this server works with.
var OldestClients = map[string]Version{"desktop": {0, 1, 0}, "web": {0, 1, 0}, "extension": {0, 1, 0}}

func (v Version) String() string { return fmt.Sprintf("%d.%d.%d", v[0], v[1], v[2]) }

func (v Version) olderThan(o Version) bool {
	for i := range v {
		if v[i] != o[i] {
			return v[i] < o[i]
		}
	}
	return false
}

// parseClient reads "desktop/0.1.0"; anything after the numbers, such as "-dev", is ignored.
func parseClient(text string) (kind string, v Version, ok bool) {
	kind, version, ok := strings.Cut(text, "/")
	if i := strings.IndexAny(version, "-+"); i >= 0 {
		version = version[:i]
	}
	parts := strings.Split(version, ".")
	if !ok || len(parts) != len(v) {
		return "", v, false
	}
	for i, p := range parts {
		n, err := strconv.ParseUint(p, 10, 31)
		if err != nil {
			return "", v, false
		}
		v[i] = int(n)
	}
	return kind, v, true
}

// checkClient refuses a client the server no longer supports, or one that doesn't say what it is.
func (s *Server) checkClient(r *http.Request, stream bool) error {
	text := r.Header.Get("Plop-Client")
	if text == "" && stream {
		text = r.URL.Query().Get("client")
	}
	kind, version, ok := parseClient(text)
	oldest, known := s.cfg.Oldest[kind]
	if !ok || !known {
		return storage.Refuse(storage.InvalidRequest, "Plop-Client must name the client and its version, such as desktop/0.1.0.")
	}
	if version.olderThan(oldest) {
		return storage.Refuse(storage.ClientTooOld, "This version of Plop is too old. Update it to go on.")
	}
	return nil
}

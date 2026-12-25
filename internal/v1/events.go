package v1

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/gorilla/websocket"

	"github.com/lsariol/plop/internal/protocol"
	"github.com/lsariol/plop/internal/v1/storage"
)

// Why the server closes an event connection; clients don't reconnect after these by themselves.
const (
	closeRevoked   = 4001
	closeSignedOut = 4002
	closeTooOld    = 4003
	closeReplaced  = 4004
)

// maxEvent bounds what a client may send in one message: a signal with a session description.
const maxEvent = 64 << 10

type typeOnly struct {
	Type string `json:"type"`
}

type helloEvent struct {
	Type             string `json:"type"`
	ServerVersion    string `json:"server_version"`
	HeartbeatSeconds int    `json:"heartbeat_seconds"`
}

type transferEvent struct {
	Type     string      `json:"type"`
	ID       protocol.ID `json:"id"`
	State    string      `json:"state"`
	Reason   *string     `json:"reason,omitempty"`
	Stored   int64       `json:"stored"`
	Received int64       `json:"received"`
}

type presenceEvent struct {
	Type     string      `json:"type"`
	DeviceID protocol.ID `json:"device_id"`
	Online   bool        `json:"online"`
}

type tagsEvent struct {
	Type     string `json:"type"`
	Revision int64  `json:"revision"`
}

type pairingRequestEvent struct {
	Type     string      `json:"type"`
	DeviceID protocol.ID `json:"device_id"`
	Name     string      `json:"name"`
	Kind     string      `json:"kind"`
	Platform string      `json:"platform"`
}

// pairingEvent is a step; DeviceID is the device being introduced, as in the request's address.
type pairingEvent struct {
	Type     string      `json:"type"`
	DeviceID protocol.ID `json:"device_id"`
	storage.PairingStep
}

// signalEvent sets up a direct connection; the server passes it on without looking into it.
type signalEvent struct {
	Type       string          `json:"type"`
	To         protocol.ID     `json:"to"`
	From       protocol.ID     `json:"from"`
	TransferID protocol.ID     `json:"transfer_id"`
	Session    protocol.Bytes  `json:"session"`
	Kind       string          `json:"kind"`
	Data       json.RawMessage `json:"data,omitempty"`
	Sig        protocol.Bytes  `json:"sig,omitempty"`
}

// upgrade accepts any origin: authorize has checked it where it matters.
func (s *Server) upgrade(c *call) (*websocket.Conn, error) {
	if !websocket.IsWebSocketUpgrade(c.r) {
		return nil, storage.Refuse(storage.InvalidRequest, "This address is a WebSocket.")
	}
	u := websocket.Upgrader{
		Subprotocols: []string{"plop.v1"},
		CheckOrigin:  func(*http.Request) bool { return true },
		Error: func(w http.ResponseWriter, r *http.Request, _ int, reason error) {
			s.writeError(w, r, storage.Refuse(storage.InvalidRequest, "This isn't a valid WebSocket request."))
		},
	}
	return u.Upgrade(c.w, c.r, nil)
}

// refuseStream lets the client in to close with a code, since a browser can't see why an upgrade failed.
func (s *Server) refuseStream(c *call, err error) {
	var refused *storage.Refusal
	code := 0
	if errors.As(err, &refused) && websocket.IsWebSocketUpgrade(c.r) {
		code = map[storage.Code]int{
			storage.DeviceRevoked: closeRevoked,
			storage.SignedOut:     closeSignedOut,
			storage.NotTrusted:    closeSignedOut, // a sign-in that never registered its device
			storage.ClientTooOld:  closeTooOld,
		}[refused.Code]
	}
	if code == 0 {
		s.writeError(c.w, c.r, err)
		return
	}
	ws, err := s.upgrade(c)
	if err != nil {
		return
	}
	defer ws.Close()
	ws.SetReadLimit(maxEvent) // anyone can get this far
	deadline := time.Now().Add(closeTimeout)
	ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, string(refused.Code)), deadline)
	ws.SetReadDeadline(deadline)
	for {
		if _, _, err := ws.ReadMessage(); err != nil {
			return
		}
	}
}

func (s *Server) streamEvents(c *call) error {
	ws, err := s.upgrade(c)
	var refused *storage.Refusal
	if errors.As(err, &refused) {
		return err
	}
	if err != nil {
		return nil // the upgrader has answered
	}
	device := c.caller.Device
	conn := newConn(ws, connKey{c.caller.Account, device.ID}, c.caller.TokenHash, device.State == storage.Trusted)
	conn.queue(helloEvent{"hello", s.cfg.Version, int(s.cfg.Heartbeat / time.Second)})
	if !s.hub.add(conn) {
		ws.Close() // shutting down
		return nil
	}
	defer s.lookForPushes() // for what it didn't get to
	defer s.hub.remove(conn)
	log := s.log.With("user", c.caller.Username, "device_id", device.ID.String())
	log.InfoContext(c.r.Context(), "events connected")
	defer log.InfoContext(c.r.Context(), "events disconnected")
	// It may have been signed out or trusted just before it was added.
	s.hub.recheckConn(conn)

	ws.SetReadLimit(maxEvent)
	for {
		_, message, err := ws.ReadMessage()
		if err != nil {
			return nil
		}
		conn.heard()
		var signal signalEvent
		if json.Unmarshal(message, &signal) != nil || signal.Type != "signal" {
			continue
		}
		if err := s.passOn(c.r.Context(), conn, signal); err != nil {
			log.DebugContext(c.r.Context(), "signal not passed on", "err", err)
		}
	}
}

// passOn sends a signal to the other end of the transfer it's about.
func (s *Server) passOn(ctx context.Context, conn *conn, e signalEvent) error {
	if err := s.signals.take(conn.key.String()); err != nil {
		return err
	}
	from := conn.key.device
	if e.From != from && e.From != (protocol.ID{}) {
		return storage.Refuse(storage.Forbidden, "signal: from isn't the sender")
	}
	e.From = from
	switch e.Kind {
	case "offer", "answer", "candidate", "end":
	default:
		return storage.Refuse(storage.InvalidRequest, "signal: unknown kind")
	}
	if len(e.Session) != 16 {
		return storage.Refuse(storage.InvalidRequest, "signal: session must be 16 bytes")
	}
	t, err := s.storage.Transfer(ctx, conn.key.account, e.TransferID)
	if err != nil {
		return err
	}
	between := (t.Sender == from && t.Destination == e.To) || (t.Destination == from && t.Sender == e.To)
	if !between || (t.State != storage.Open && t.State != storage.Ready) || t.Overdue(s.cfg.Now()) {
		return storage.Refuse(storage.Forbidden, "signal: not between the ends of an unfinished transfer")
	}
	s.hub.toDevice(connKey{conn.key.account, e.To}, e)
	return nil
}

// checkConnection reports whether a connection's session still holds: the code to close it with, or 0.
func (s *Server) checkConnection(tokenHash []byte) (trusted bool, code int) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	caller, err := s.storage.Authenticate(ctx, tokenHash)
	var refused *storage.Refusal
	switch {
	case errors.As(err, &refused):
		return false, closeSignedOut
	case err != nil:
		s.log.Warn("event connection not checked, will retry", "err", fmt.Errorf("events: %w", err))
		return false, checkFailed
	case caller.Device.State == storage.Revoked:
		return false, closeRevoked
	}
	return caller.Device.State == storage.Trusted, 0
}

// CloseEvents tells every client the server is going and closes its connection, for shutdown.
func (s *Server) CloseEvents(ctx context.Context) { s.hub.closeAll(ctx) }

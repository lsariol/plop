package v1

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"github.com/lsariol/plop/internal/protocol"
)

const (
	writeTimeout = 10 * time.Second
	// closeTimeout is how long a closing connection has to take its last events and answer.
	closeTimeout = 2 * time.Second
	// silenceLimit in heartbeats: a connection that answers no ping for this long is dead.
	silenceLimit = 2.5
	// sendBuffer is how many events may wait for a slow client before it's cut off to start afresh.
	sendBuffer = 256

	// checkFailed is checkConnection's answer when it couldn't find out.
	checkFailed = -1
)

// connKey names a device's connection: the same keys may be registered in two accounts.
type connKey struct{ account, device protocol.ID }

func (k connKey) String() string { return k.account.String() + "/" + k.device.String() }

// conn is one device's event connection. Its writer goroutine alone writes and closes the socket.
type conn struct {
	key       connKey
	tokenHash []byte
	ws        *websocket.Conn
	send      chan []byte

	// These are guarded by the hub's lock.
	trusted bool
	since   time.Time
	heardOf map[protocol.ID]time.Time // when it last did something about a transfer that isn't over

	closing   chan struct{} // closed to make the writer finish, with code set
	closeOnce sync.Once
	code      int
	gone      chan struct{} // closed once the reader has returned
	silence   time.Duration
}

func newConn(ws *websocket.Conn, key connKey, tokenHash []byte, trusted bool) *conn {
	return &conn{
		key: key, tokenHash: tokenHash, ws: ws, trusted: trusted,
		heardOf: make(map[protocol.ID]time.Time),
		send:    make(chan []byte, sendBuffer), closing: make(chan struct{}), gone: make(chan struct{}),
	}
}

// queue adds an event for the client, cutting off one that stopped reading.
func (c *conn) queue(event any) {
	message, err := json.Marshal(event)
	if err != nil {
		panic(fmt.Errorf("v1: event %T: %w", event, err)) // only for types JSON can't hold
	}
	select {
	case c.send <- message:
	default:
		c.close(websocket.CloseTryAgainLater)
	}
}

func (c *conn) close(code int) {
	c.closeOnce.Do(func() {
		c.code = code
		close(c.closing)
	})
}

func (c *conn) isClosing() bool {
	select {
	case <-c.closing:
		return true
	default:
		return false
	}
}

// heard notes a sign of life.
func (c *conn) heard() { c.ws.SetReadDeadline(time.Now().Add(c.silence)) }

// hub keeps the event connections, one for each device.
type hub struct {
	check     func(tokenHash []byte) (trusted bool, code int)
	heartbeat time.Duration
	now       func() time.Time
	log       *slog.Logger

	mu      sync.Mutex
	conns   map[connKey]*conn
	closed  bool
	writers sync.WaitGroup
}

func newHub(check func([]byte) (bool, int), heartbeat time.Duration, now func() time.Time, log *slog.Logger) *hub {
	return &hub{check: check, heartbeat: heartbeat, now: now, log: log, conns: make(map[connKey]*conn)}
}

// add takes over the socket, replacing the device's earlier connection. It refuses during shutdown.
func (h *hub) add(c *conn) bool {
	c.silence = time.Duration(silenceLimit * float64(h.heartbeat))
	c.heard()
	c.ws.SetPongHandler(func(string) error { c.heard(); return nil })

	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return false
	}
	c.since = h.now()
	old := h.conns[c.key]
	h.conns[c.key] = c
	h.writers.Add(1)
	go h.write(c)
	if old != nil {
		old.close(closeReplaced)
	} else if c.trusted {
		h.toTrustedLocked(c.key.account, c.key.device, presenceEvent{"presence", c.key.device, true})
	}
	return true
}

// remove forgets a connection whose reader has returned.
func (h *hub) remove(c *conn) {
	close(c.gone)
	c.close(websocket.CloseNormalClosure)
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.conns[c.key] != c {
		return // replaced
	}
	delete(h.conns, c.key)
	if c.trusted {
		h.toTrustedLocked(c.key.account, c.key.device, presenceEvent{"presence", c.key.device, false})
	}
}

func (h *hub) online(key connKey) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	c := h.conns[key]
	return c != nil && !c.isClosing()
}

// heardAbout notes that a connected device is busy with a transfer.
func (h *hub) heardAbout(key connKey, transfer protocol.ID) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if c := h.conns[key]; c != nil {
		c.heardOf[transfer] = h.now()
	}
}

// forgetTransfer drops what heardAbout noted, once the transfer is over.
func (h *hub) forgetTransfer(key connKey, transfer protocol.ID) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if c := h.conns[key]; c != nil {
		delete(c.heardOf, transfer)
	}
}

// lastHeard returns when a connected device last did something about a transfer, or else connected.
func (h *hub) lastHeard(key connKey, transfer protocol.ID) (online bool, at time.Time) {
	h.mu.Lock()
	defer h.mu.Unlock()
	c := h.conns[key]
	if c == nil || c.isClosing() {
		return false, time.Time{}
	}
	if at, ok := c.heardOf[transfer]; ok {
		return true, at
	}
	return true, c.since
}

func (h *hub) toDevice(key connKey, event any) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if c := h.conns[key]; c != nil && !c.isClosing() {
		c.queue(event)
	}
}

// toTrusted sends an event to the account's trusted devices, but the one named.
func (h *hub) toTrusted(account, except protocol.ID, event any) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.toTrustedLocked(account, except, event)
}

func (h *hub) toTrustedLocked(account, except protocol.ID, event any) {
	for key, c := range h.conns {
		if key.account == account && key.device != except && c.trusted && !c.isClosing() {
			c.queue(event)
		}
	}
}

// recheck ends the account's connections whose session is over, and updates which are trusted.
func (h *hub) recheck(account protocol.ID) {
	h.mu.Lock()
	var conns []*conn
	for key, c := range h.conns {
		if key.account == account {
			conns = append(conns, c)
		}
	}
	h.mu.Unlock()
	for _, c := range conns {
		h.recheckConn(c)
	}
}

func (h *hub) recheckConn(c *conn) {
	trusted, code := h.check(c.tokenHash)
	if code == checkFailed {
		return // the next heartbeat tries again
	}
	if code != 0 {
		c.close(code)
		return
	}
	h.mu.Lock()
	c.trusted = trusted
	h.mu.Unlock()
}

// closeAll ends every connection and waits for them, or for ctx.
func (h *hub) closeAll(ctx context.Context) {
	h.mu.Lock()
	h.closed = true
	for _, c := range h.conns {
		c.queue(typeOnly{"closing"})
		c.close(websocket.CloseGoingAway)
	}
	h.mu.Unlock()
	done := make(chan struct{})
	go func() {
		h.writers.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-ctx.Done():
	}
}

// write sends a connection's events and heartbeats until it's closed.
func (h *hub) write(c *conn) {
	defer h.writers.Done()
	defer c.ws.Close()
	ping, _ := json.Marshal(typeOnly{"ping"})
	ticker := time.NewTicker(h.heartbeat)
	defer ticker.Stop()
	for {
		select {
		case message := <-c.send:
			if !h.writeMessage(c, message, time.Now().Add(writeTimeout)) {
				return
			}
		case <-ticker.C:
			deadline := time.Now().Add(writeTimeout)
			// The event is for the client; the control ping makes even an idle one answer.
			if !h.writeMessage(c, ping, deadline) || c.ws.WriteControl(websocket.PingMessage, nil, deadline) != nil {
				return
			}
			// Another process, such as an operator's command, may have ended the session.
			h.recheckConn(c)
		case <-c.closing:
			h.finish(c)
			return
		}
	}
}

// finish sends what's still waiting and the close code, and gives the client a moment to answer.
func (h *hub) finish(c *conn) {
	deadline := time.Now().Add(closeTimeout)
	for len(c.send) > 0 {
		if !h.writeMessage(c, <-c.send, deadline) {
			return
		}
	}
	if c.ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(c.code, ""), deadline) != nil {
		return
	}
	select {
	case <-c.gone:
	case <-time.After(time.Until(deadline)):
	}
}

func (h *hub) writeMessage(c *conn, message []byte, deadline time.Time) bool {
	c.ws.SetWriteDeadline(deadline)
	err := c.ws.WriteMessage(websocket.TextMessage, message)
	if err != nil {
		h.log.Debug("event not sent", "device_id", c.key.device.String(), "err", fmt.Errorf("websocket: %w", err))
	}
	return err == nil
}

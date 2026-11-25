package notify

import (
	"encoding/json"
	"log/slog"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

const (
	pingInterval = 30 * time.Second
	writeTimeout = 10 * time.Second
	sendBuffer   = 32
)

// WSMessage is the envelope for all WebSocket messages.
type WSMessage struct {
	Type    string          `json:"type"`
	Payload json.RawMessage `json:"payload,omitempty"`
}

// Client is one connected desktop.
type Client struct {
	id        string
	userID    string
	desktopID string
	conn      *websocket.Conn
	send      chan WSMessage
	log       *slog.Logger
}

// Hub tracks connected desktops. A client's send channel is closed only under
// the write lock and sent to only under the read lock, so a send never races a close.
type Hub struct {
	mu      sync.RWMutex
	clients map[string]*Client
	log     *slog.Logger
}

func NewHub(log *slog.Logger) *Hub {
	return &Hub{
		clients: make(map[string]*Client),
		log:     log,
	}
}

// Register adds a connected desktop and starts its writer.
func (h *Hub) Register(id, userID, desktopID string, conn *websocket.Conn) *Client {
	c := &Client{
		id:        id,
		userID:    userID,
		desktopID: desktopID,
		conn:      conn,
		send:      make(chan WSMessage, sendBuffer),
		log:       h.log,
	}
	h.mu.Lock()
	h.clients[id] = c
	h.mu.Unlock()

	go c.writePump()
	return c
}

// Unregister removes a client; its writer sends a close frame and closes the socket.
func (h *Hub) Unregister(id string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.removeLocked(id)
}

func (h *Hub) removeLocked(id string) {
	if c, ok := h.clients[id]; ok {
		close(c.send)
		delete(h.clients, id)
	}
}

// CloseDesktop disconnects every connection of a desktop, for example on revoke.
func (h *Hub) CloseDesktop(desktopID string) {
	h.closeWhere(func(c *Client) bool { return c.desktopID == desktopID })
}

// CloseUser disconnects every desktop of a user, for example on account deletion.
func (h *Hub) CloseUser(userID string) {
	h.closeWhere(func(c *Client) bool { return c.userID == userID })
}

func (h *Hub) closeWhere(match func(*Client) bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for id, c := range h.clients {
		if match(c) {
			h.removeLocked(id)
		}
	}
}

// CloseAll disconnects every desktop, for shutdown.
func (h *Hub) CloseAll() {
	h.closeWhere(func(*Client) bool { return true })
}

// IsDesktopConnected reports whether the desktop has a live connection.
func (h *Hub) IsDesktopConnected(desktopID string) bool {
	h.mu.RLock()
	defer h.mu.RUnlock()
	for _, c := range h.clients {
		if c.desktopID == desktopID {
			return true
		}
	}
	return false
}

// SendToDesktop delivers a message to one desktop's connections.
func (h *Hub) SendToDesktop(desktopID string, msg WSMessage) {
	h.sendWhere(msg, func(c *Client) bool { return c.desktopID == desktopID })
}

// SendToUser delivers a message to all of a user's desktops.
func (h *Hub) SendToUser(userID string, msg WSMessage) {
	h.sendWhere(msg, func(c *Client) bool { return c.userID == userID })
}

// Send delivers a message to a single connection.
func (h *Hub) Send(clientID string, msg WSMessage) {
	h.sendWhere(msg, func(c *Client) bool { return c.id == clientID })
}

// sendWhere queues msg for matching clients. A client whose buffer is full is
// disconnected: it reconnects and asks for everything pending, so nothing is lost.
func (h *Hub) sendWhere(msg WSMessage, match func(*Client) bool) {
	var stuck []string
	h.mu.RLock()
	for id, c := range h.clients {
		if !match(c) {
			continue
		}
		select {
		case c.send <- msg:
		default:
			stuck = append(stuck, id)
		}
	}
	h.mu.RUnlock()

	if len(stuck) == 0 {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, id := range stuck {
		h.log.Warn("send buffer full, desktop disconnected to resync", "client_id", id)
		h.removeLocked(id)
	}
}

func (c *Client) writePump() {
	defer c.conn.Close()
	ticker := time.NewTicker(pingInterval)
	defer ticker.Stop()
	for {
		select {
		case msg, ok := <-c.send:
			if !ok {
				c.conn.WriteControl(websocket.CloseMessage, []byte{}, time.Now().Add(writeTimeout))
				return
			}
			c.conn.SetWriteDeadline(time.Now().Add(writeTimeout))
			if err := c.conn.WriteJSON(msg); err != nil {
				c.log.Info("desktop write failed", "client_id", c.id, "err", err)
				return
			}
		case <-ticker.C:
			if err := c.conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(writeTimeout)); err != nil {
				return
			}
		}
	}
}

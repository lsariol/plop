package sse

import "sync"

// maxPerUser caps one user's open streams (one per open tab or device).
const maxPerUser = 10

// Hub routes server-sent events to subscribed browser sessions by user ID.
type Hub struct {
	mu      sync.RWMutex
	clients map[string][]chan string // userID → open subscriber channels
}

func NewHub() *Hub {
	return &Hub{clients: make(map[string][]chan string)}
}

// Subscribe registers a listener for the given user. The returned channel
// receives JSON event data strings and is closed when the hub ends the stream.
// Call unsubscribe when the client disconnects. ok is false when the user
// already has maxPerUser streams.
func (h *Hub) Subscribe(userID string) (events <-chan string, unsubscribe func(), ok bool) {
	ch := make(chan string, 8)
	h.mu.Lock()
	if len(h.clients[userID]) >= maxPerUser {
		h.mu.Unlock()
		return nil, func() {}, false
	}
	h.clients[userID] = append(h.clients[userID], ch)
	h.mu.Unlock()

	return ch, func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		list := h.clients[userID]
		for i, c := range list {
			if c == ch {
				h.clients[userID] = append(list[:i], list[i+1:]...)
				close(ch)
				break
			}
		}
		if len(h.clients[userID]) == 0 {
			delete(h.clients, userID)
		}
	}, true
}

// Publish sends a JSON data string to all active subscribers for userID.
func (h *Hub) Publish(userID, data string) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	for _, ch := range h.clients[userID] {
		select {
		case ch <- data:
		default:
			// Client too slow — drop the event rather than blocking.
		}
	}
}

// CloseUser ends every stream of a user, for example when the account is deleted.
func (h *Hub) CloseUser(userID string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, ch := range h.clients[userID] {
		close(ch)
	}
	delete(h.clients, userID)
}

// CloseAll ends every stream, so shutdown doesn't wait for browsers to leave.
func (h *Hub) CloseAll() {
	h.mu.Lock()
	defer h.mu.Unlock()
	for userID, list := range h.clients {
		for _, ch := range list {
			close(ch)
		}
		delete(h.clients, userID)
	}
}

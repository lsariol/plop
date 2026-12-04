package client

import (
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"github.com/lsariol/plop/desktop/config"
	"github.com/lsariol/plop/internal/notify"
	"github.com/lsariol/plop/internal/store"
)

// readTimeout drops a connection that's gone silent (the server pings every 30s), so it's re-established.
const readTimeout = 90 * time.Second

// resyncInterval is how often a connected client asks for everything pending.
const resyncInterval = 5 * time.Minute

// payloadReceiver downloads and saves one payload.
type payloadReceiver interface {
	Receive(store.PayloadReadyMsg) error
}

// Run reconnects to the server forever, sending tray status strings to statusCh, which may be nil.
func Run(cfg config.Config, desktopToken string, recv payloadReceiver, statusCh chan<- string) {
	d := newDispatcher(cfg, desktopToken, recv)

	backoff := 2 * time.Second
	for {
		connected, err := connect(cfg, desktopToken, d, statusCh)
		if connected {
			backoff = 2 * time.Second
		}
		sendStatus(statusCh, "Disconnected — reconnecting…")
		log.Printf("ws: %v — reconnecting in %s", err, backoff)
		time.Sleep(backoff)
		if backoff < 60*time.Second {
			backoff *= 2
		}
	}
}

func connect(cfg config.Config, desktopToken string, d *dispatcher, statusCh chan<- string) (connected bool, err error) {
	wsURL, err := toWSURL(cfg.ServerURL)
	if err != nil {
		return false, err
	}
	wsURL += "/ws/client"

	header := http.Header{}
	header.Set("Authorization", "Bearer "+desktopToken)

	conn, _, err := websocket.DefaultDialer.Dial(wsURL, header)
	if err != nil {
		return false, fmt.Errorf("dial %s: %w", wsURL, err)
	}
	defer conn.Close()
	connected = true

	// Any traffic, pings included, proves the connection alive; the ping handler only extends the deadline.
	conn.SetReadDeadline(time.Now().Add(d.readTimeout))
	conn.SetPingHandler(func(appData string) error {
		conn.SetReadDeadline(time.Now().Add(d.readTimeout))
		return conn.WriteControl(websocket.PongMessage, []byte(appData), time.Now().Add(5*time.Second))
	})

	w := &wsConn{c: conn}
	if err := w.writeJSON(notify.WSMessage{Type: "hello"}); err != nil {
		return connected, fmt.Errorf("send hello: %w", err)
	}
	d.setConn(w)
	defer d.clearConn(w)
	sendStatus(statusCh, "Connected")
	log.Printf("connected to %s", cfg.ServerURL)

	// Notifications can be missed, so ask for everything pending now and then.
	done := make(chan struct{})
	defer close(done)
	go func() {
		t := time.NewTicker(d.resyncInterval)
		defer t.Stop()
		for {
			select {
			case <-done:
				return
			case <-t.C:
				if err := w.writeJSON(notify.WSMessage{Type: "hello"}); err != nil {
					return
				}
			}
		}
	}()

	// Never block here on a download, or pings go unanswered and the connection drops.
	for {
		var msg notify.WSMessage
		if err := conn.ReadJSON(&msg); err != nil {
			return connected, err
		}
		conn.SetReadDeadline(time.Now().Add(d.readTimeout))

		switch msg.Type {
		case "pending":
			var pm store.PendingMsg
			if err := json.Unmarshal(msg.Payload, &pm); err != nil {
				log.Printf("bad pending message: %v", err)
				continue
			}
			for _, p := range pm.Payloads {
				d.enqueue(p)
			}

		case "payload_ready":
			var p store.PayloadReadyMsg
			if err := json.Unmarshal(msg.Payload, &p); err != nil {
				log.Printf("bad payload_ready message: %v", err)
				continue
			}
			d.enqueue(p)
		}
	}
}

// wsConn serialises writes: gorilla/websocket allows one writer, and the read loop and the worker both write.
type wsConn struct {
	mu sync.Mutex
	c  *websocket.Conn
}

func (w *wsConn) writeJSON(v any) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.c.WriteJSON(v)
}

func sendStatus(ch chan<- string, status string) {
	if ch == nil {
		return
	}
	select {
	case ch <- status:
	default:
	}
}

func toWSURL(serverURL string) (string, error) {
	u, err := url.Parse(serverURL)
	if err != nil {
		return "", fmt.Errorf("parse server_url %q: %w", serverURL, err)
	}
	switch u.Scheme {
	case "https":
		u.Scheme = "wss"
	case "http":
		u.Scheme = "ws"
	default:
		return "", fmt.Errorf("unsupported scheme %q in server_url (use http or https)", u.Scheme)
	}
	return u.String(), nil
}

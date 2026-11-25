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

// readTimeout is how long the connection may go without hearing from the server
// (the server pings every 30s). A connection that has gone silent, for example
// after the laptop slept or the network changed, is dropped and re-established.
const readTimeout = 90 * time.Second

// resyncInterval is how often a connected client asks for everything pending.
const resyncInterval = 5 * time.Minute

// payloadReceiver downloads and saves one payload.
type payloadReceiver interface {
	Receive(store.PayloadReadyMsg) error
}

// Run blocks forever, reconnecting to the server whenever the connection drops.
// statusCh receives human-readable status strings ("Connected", "Disconnected")
// for display in the system tray; pass nil if not needed.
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

	// Any traffic from the server, including its pings, proves the connection is
	// alive. The default ping handler is replaced only to extend the deadline.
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

	// Notifications can be missed, so ask for everything pending now and then;
	// the dispatcher ignores what it already has.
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

	// This loop must never block on a download: while it isn't reading, the
	// client can't answer the server's pings and the connection gets dropped.
	// Payloads are handed to the dispatcher's worker instead.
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

// wsConn serialises writes: gorilla/websocket allows only one writer at a time,
// and both the read loop (hello) and the download worker (acks) write.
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

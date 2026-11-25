package notify

import (
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/gorilla/websocket"
)

// serverConns returns a function that opens a WebSocket and hands back the server side.
func serverConns(t *testing.T) func() *websocket.Conn {
	t.Helper()
	conns := make(chan *websocket.Conn)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
		if err != nil {
			return
		}
		conns <- c
	}))
	t.Cleanup(srv.Close)
	url := "ws" + strings.TrimPrefix(srv.URL, "http")
	return func() *websocket.Conn {
		client, _, err := websocket.DefaultDialer.Dial(url, nil)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { client.Close() })
		return <-conns
	}
}

// Sends racing closes used to be able to send on a closed channel and panic.
func TestSendRacesClose(t *testing.T) {
	open := serverConns(t)
	hub := NewHub(slog.New(slog.NewTextHandler(io.Discard, nil)))

	for round := 0; round < 20; round++ {
		for i := 0; i < 5; i++ {
			hub.Register(fmt.Sprintf("c%d-%d", round, i), "alice", fmt.Sprintf("d%d", i), open())
		}
		var wg sync.WaitGroup
		for g := 0; g < 4; g++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for n := 0; n < 50; n++ {
					hub.SendToUser("alice", WSMessage{Type: "payload_ready"})
					hub.SendToDesktop("d1", WSMessage{Type: "payload_ready"})
				}
			}()
		}
		hub.CloseDesktop("d1")
		hub.Unregister(fmt.Sprintf("c%d-2", round))
		hub.CloseUser("alice")
		wg.Wait()
	}
}

// A client that can't keep up is disconnected rather than silently losing messages.
func TestFullBufferDisconnects(t *testing.T) {
	hub := NewHub(slog.New(slog.NewTextHandler(io.Discard, nil)))
	// No writer runs, so nothing drains the buffer.
	hub.clients["c1"] = &Client{id: "c1", userID: "alice", desktopID: "d1", send: make(chan WSMessage, sendBuffer), log: hub.log}

	for i := 0; i <= sendBuffer; i++ {
		hub.SendToDesktop("d1", WSMessage{Type: "payload_ready"})
	}
	if hub.IsDesktopConnected("d1") {
		t.Error("client with a full buffer is still registered")
	}
}

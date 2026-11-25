package client

import (
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"sync"
	"time"

	"github.com/lsariol/plop/desktop/config"
	"github.com/lsariol/plop/internal/notify"
	"github.com/lsariol/plop/internal/store"
)

// restAckDelays are the waits between attempts to acknowledge over REST.
var restAckDelays = []time.Duration{time.Second, 3 * time.Second}

// dispatcher downloads payloads one at a time on a worker goroutine, so the
// WebSocket read loop stays free to answer pings during long downloads. It
// outlives individual connections: a download that is still running when the
// connection drops finishes normally and acknowledges over REST, and the same
// payload re-announced by the next connection is recognised as already in hand.
type dispatcher struct {
	recv  payloadReceiver
	cfg   config.Config
	token string
	http  *http.Client
	queue chan store.PayloadReadyMsg

	readTimeout    time.Duration // see readTimeout; shortened by tests
	resyncInterval time.Duration // see resyncInterval; shortened by tests

	mu       sync.Mutex
	inflight map[string]struct{} // payload ids queued or being downloaded
	conn     *wsConn             // current connection; nil while disconnected
}

func newDispatcher(cfg config.Config, token string, recv payloadReceiver) *dispatcher {
	d := &dispatcher{
		recv:           recv,
		cfg:            cfg,
		token:          token,
		http:           &http.Client{Timeout: 30 * time.Second},
		queue:          make(chan store.PayloadReadyMsg, 256),
		inflight:       make(map[string]struct{}),
		readTimeout:    readTimeout,
		resyncInterval: resyncInterval,
	}
	go d.work()
	return d
}

func (d *dispatcher) setConn(w *wsConn) {
	d.mu.Lock()
	d.conn = w
	d.mu.Unlock()
}

// clearConn forgets w if it is still the current connection.
func (d *dispatcher) clearConn(w *wsConn) {
	d.mu.Lock()
	if d.conn == w {
		d.conn = nil
	}
	d.mu.Unlock()
}

func (d *dispatcher) currentConn() *wsConn {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.conn
}

// enqueue schedules a payload for download unless it is already queued or in
// progress. It never blocks.
func (d *dispatcher) enqueue(p store.PayloadReadyMsg) {
	d.mu.Lock()
	if _, busy := d.inflight[p.ID]; busy {
		d.mu.Unlock()
		log.Printf("payload %s already queued, ignoring duplicate", shortID(p.ID))
		return
	}
	d.inflight[p.ID] = struct{}{}
	d.mu.Unlock()

	select {
	case d.queue <- p:
	default:
		// Queue full. The server keeps the payload and announces it again on the
		// next connection, so dropping it here loses nothing.
		d.finish(p.ID)
		log.Printf("payload %s dropped: download queue full", shortID(p.ID))
	}
}

func (d *dispatcher) finish(id string) {
	d.mu.Lock()
	delete(d.inflight, id)
	d.mu.Unlock()
}

func (d *dispatcher) work() {
	for p := range d.queue {
		err := d.recv.Receive(p)
		d.ack(p.ID, err)
		d.finish(p.ID)
	}
}

// ack reports the outcome of a delivery. A success is sent over the WebSocket;
// if that connection is gone or the write fails, it falls back to REST so a
// finished download is never left unacknowledged (which would download it
// again on the next connection). A failure is only reported over the
// WebSocket: the server keeps the payload and retries it later.
func (d *dispatcher) ack(id string, recvErr error) {
	ack := store.AckMsg{ID: id, Success: recvErr == nil}
	if recvErr != nil {
		ack.Error = recvErr.Error()
		log.Printf("payload %s failed: %v", shortID(id), recvErr)
	}

	if w := d.currentConn(); w != nil {
		payload, _ := json.Marshal(ack)
		err := w.writeJSON(notify.WSMessage{Type: "ack", Payload: payload})
		if err == nil {
			return
		}
		log.Printf("send ack for %s: %v", shortID(id), err)
	}
	if recvErr != nil {
		return
	}
	if err := d.restAck(id); err != nil {
		log.Printf("ack payload %s over REST: %v", shortID(id), err)
	}
}

// restAck acknowledges a delivery with POST /payload/{id}/ack, retrying a couple
// of times. A 404 counts as success: the server no longer has the payload, so
// it was already acknowledged.
func (d *dispatcher) restAck(id string) error {
	var lastErr error
	for attempt := 0; ; attempt++ {
		lastErr = d.restAckOnce(id)
		if lastErr == nil {
			return nil
		}
		if attempt >= len(restAckDelays) {
			return lastErr
		}
		time.Sleep(restAckDelays[attempt])
	}
}

func (d *dispatcher) restAckOnce(id string) error {
	req, err := http.NewRequest("POST", d.cfg.ServerURL+"/payload/"+id+"/ack", nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+d.token)
	resp, err := d.http.Do(req)
	if err != nil {
		return err
	}
	resp.Body.Close()
	if resp.StatusCode == http.StatusOK || resp.StatusCode == http.StatusNotFound {
		return nil
	}
	return fmt.Errorf("server returned %d", resp.StatusCode)
}

func shortID(id string) string {
	if len(id) > 8 {
		return id[:8]
	}
	return id
}

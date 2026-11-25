package client

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/lsariol/plop/desktop/config"
	"github.com/lsariol/plop/internal/notify"
	"github.com/lsariol/plop/internal/store"
)

// fakeServer stands in for the Plop server: a WebSocket endpoint the test can
// drive, plus the REST ack endpoint.
type fakeServer struct {
	srv   *httptest.Server
	msgs  chan notify.WSMessage // messages received from the client
	pongs chan struct{}         // pongs received from the client
	rest  chan string           // payload ids acked over REST
	auth  chan string           // Authorization header of each REST ack

	mu         sync.Mutex
	conn       *websocket.Conn
	wmu        sync.Mutex // serialises writes to conn
	restStatus func() int
}

func newFakeServer(t *testing.T) *fakeServer {
	t.Helper()
	f := &fakeServer{
		msgs:       make(chan notify.WSMessage, 32),
		pongs:      make(chan struct{}, 32),
		rest:       make(chan string, 32),
		auth:       make(chan string, 32),
		restStatus: func() int { return http.StatusOK },
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/ws/client", func(w http.ResponseWriter, r *http.Request) {
		conn, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
		if err != nil {
			return
		}
		f.mu.Lock()
		f.conn = conn
		f.mu.Unlock()
		conn.SetPongHandler(func(string) error {
			f.pongs <- struct{}{}
			return nil
		})
		for {
			var msg notify.WSMessage
			if err := conn.ReadJSON(&msg); err != nil {
				return
			}
			f.msgs <- msg
		}
	})
	mux.HandleFunc("POST /payload/{id}/ack", func(w http.ResponseWriter, r *http.Request) {
		f.rest <- r.PathValue("id")
		f.auth <- r.Header.Get("Authorization")
		w.WriteHeader(f.restStatus())
	})
	f.srv = httptest.NewServer(mux)
	t.Cleanup(f.srv.Close)
	return f
}

func (f *fakeServer) cfg() config.Config { return config.Config{ServerURL: f.srv.URL} }

func (f *fakeServer) send(t *testing.T, msgType string, payload any) {
	t.Helper()
	raw, _ := json.Marshal(payload)
	f.mu.Lock()
	conn := f.conn
	f.mu.Unlock()
	f.wmu.Lock()
	defer f.wmu.Unlock()
	if err := conn.WriteJSON(notify.WSMessage{Type: msgType, Payload: raw}); err != nil {
		t.Fatalf("server send %s: %v", msgType, err)
	}
}

func (f *fakeServer) ping(t *testing.T) {
	t.Helper()
	f.mu.Lock()
	conn := f.conn
	f.mu.Unlock()
	f.wmu.Lock()
	defer f.wmu.Unlock()
	if err := conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(time.Second)); err != nil {
		t.Fatalf("server ping: %v", err)
	}
}

func (f *fakeServer) dropConnection() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.conn.Close()
}

func expectMsg(t *testing.T, f *fakeServer, wantType string) notify.WSMessage {
	t.Helper()
	select {
	case msg := <-f.msgs:
		if msg.Type != wantType {
			t.Fatalf("client sent %q, want %q", msg.Type, wantType)
		}
		return msg
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for a %q message from the client", wantType)
	}
	return notify.WSMessage{}
}

func expectAck(t *testing.T, f *fakeServer) store.AckMsg {
	t.Helper()
	var ack store.AckMsg
	if err := json.Unmarshal(expectMsg(t, f, "ack").Payload, &ack); err != nil {
		t.Fatalf("decode ack: %v", err)
	}
	return ack
}

// fakeReceiver records Receive calls and can block them until released.
type fakeReceiver struct {
	mu      sync.Mutex
	calls   []string
	started chan string
	release chan struct{} // if non-nil, Receive waits for it to be closed
	delay   time.Duration
	err     error
}

func newFakeReceiver() *fakeReceiver { return &fakeReceiver{started: make(chan string, 32)} }

func (r *fakeReceiver) Receive(p store.PayloadReadyMsg) error {
	r.mu.Lock()
	r.calls = append(r.calls, p.ID)
	r.mu.Unlock()
	r.started <- p.ID
	if r.release != nil {
		<-r.release
	}
	time.Sleep(r.delay)
	return r.err
}

func (r *fakeReceiver) callCount() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.calls)
}

// startConnection runs connect in the background and waits for the client's hello.
func startConnection(t *testing.T, f *fakeServer, d *dispatcher) <-chan error {
	t.Helper()
	done := make(chan error, 1)
	go func() {
		_, err := connect(f.cfg(), "tok", d, nil)
		done <- err
	}()
	expectMsg(t, f, "hello")
	return done
}

func readyMsg(id string) store.PayloadReadyMsg { return store.PayloadReadyMsg{ID: id, FileCount: 1} }

// Regression test: a download used to run inline in the WebSocket read loop, so
// the client couldn't answer the server's pings for as long as it took. The
// server then dropped the connection and the payload was delivered again.
func TestPingsAnsweredDuringSlowDownload(t *testing.T) {
	f := newFakeServer(t)
	recv := newFakeReceiver()
	recv.release = make(chan struct{})
	d := newDispatcher(f.cfg(), "tok", recv)
	startConnection(t, f, d)

	f.send(t, "payload_ready", readyMsg("payload-A"))
	select {
	case <-recv.started:
	case <-time.After(3 * time.Second):
		t.Fatal("download never started")
	}

	f.ping(t) // the download is still blocked
	select {
	case <-f.pongs:
	case <-time.After(time.Second):
		t.Fatal("no pong while a download was in progress: the read loop is blocked")
	}

	close(recv.release)
	if ack := expectAck(t, f); !ack.Success || ack.ID != "payload-A" {
		t.Errorf("ack = %+v, want success for payload-A", ack)
	}
}

func TestDuplicateAnnouncementsDownloadedOnce(t *testing.T) {
	f := newFakeServer(t)
	recv := newFakeReceiver()
	recv.delay = 300 * time.Millisecond // long enough for the duplicates to arrive mid-download
	d := newDispatcher(f.cfg(), "tok", recv)
	startConnection(t, f, d)

	// The same payload announced as pending (twice) and as live.
	f.send(t, "pending", store.PendingMsg{Payloads: []store.PayloadReadyMsg{readyMsg("dup"), readyMsg("dup")}})
	f.send(t, "payload_ready", readyMsg("dup"))

	if ack := expectAck(t, f); !ack.Success || ack.ID != "dup" {
		t.Errorf("ack = %+v", ack)
	}
	time.Sleep(500 * time.Millisecond)
	if n := recv.callCount(); n != 1 {
		t.Errorf("Receive called %d times for one payload, want 1", n)
	}
	select {
	case msg := <-f.msgs:
		t.Errorf("unexpected extra message from client: %+v", msg)
	default:
	}
}

func TestPendingPayloadsAreProcessedInOrder(t *testing.T) {
	f := newFakeServer(t)
	recv := newFakeReceiver()
	d := newDispatcher(f.cfg(), "tok", recv)
	startConnection(t, f, d)

	f.send(t, "pending", store.PendingMsg{Payloads: []store.PayloadReadyMsg{readyMsg("one"), readyMsg("two"), readyMsg("three")}})
	var got []string
	for i := 0; i < 3; i++ {
		got = append(got, expectAck(t, f).ID)
	}
	if strings.Join(got, ",") != "one,two,three" {
		t.Errorf("ack order = %v, want one,two,three", got)
	}
}

func TestFailedDeliverySendsNack(t *testing.T) {
	f := newFakeServer(t)
	recv := newFakeReceiver()
	recv.err = errString("disk full")
	d := newDispatcher(f.cfg(), "tok", recv)
	startConnection(t, f, d)

	f.send(t, "payload_ready", readyMsg("bad"))
	ack := expectAck(t, f)
	if ack.Success || ack.ID != "bad" || !strings.Contains(ack.Error, "disk full") {
		t.Errorf("ack = %+v, want a failure carrying the error", ack)
	}
	select {
	case id := <-f.rest:
		t.Errorf("a failed delivery was acknowledged over REST (%s)", id)
	case <-time.After(200 * time.Millisecond):
	}
}

type errString string

func (e errString) Error() string { return string(e) }

// If the connection dies while a download is running, the finished download
// must still be acknowledged, over REST, or it would be fetched again.
func TestDownloadFinishedAfterDisconnectAcksOverREST(t *testing.T) {
	f := newFakeServer(t)
	recv := newFakeReceiver()
	recv.release = make(chan struct{})
	d := newDispatcher(f.cfg(), "tok", recv)
	done := startConnection(t, f, d)

	f.send(t, "payload_ready", readyMsg("payload-A"))
	<-recv.started
	f.dropConnection()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("connect did not return after the connection dropped")
	}

	close(recv.release)
	select {
	case id := <-f.rest:
		if id != "payload-A" {
			t.Errorf("REST ack for %q, want payload-A", id)
		}
		if got := <-f.auth; got != "Bearer tok" {
			t.Errorf("REST ack Authorization = %q", got)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("no REST ack after the connection dropped")
	}
}

// A reconnect re-announces payloads the server still holds. One that is still
// downloading from the previous connection must not be started a second time.
func TestPayloadStillDownloadingIsNotRestartedByReconnect(t *testing.T) {
	f := newFakeServer(t)
	recv := newFakeReceiver()
	recv.release = make(chan struct{})
	d := newDispatcher(f.cfg(), "tok", recv)
	done := startConnection(t, f, d)

	f.send(t, "payload_ready", readyMsg("payload-A"))
	<-recv.started
	f.dropConnection()
	<-done

	startConnection(t, f, d) // reconnect
	f.send(t, "pending", store.PendingMsg{Payloads: []store.PayloadReadyMsg{readyMsg("payload-A")}})
	time.Sleep(300 * time.Millisecond)

	if n := recv.callCount(); n != 1 {
		t.Errorf("Receive called %d times, want 1 (still downloading from the first connection)", n)
	}
	close(recv.release)
	if ack := expectAck(t, f); !ack.Success || ack.ID != "payload-A" {
		t.Errorf("ack after reconnect = %+v, want success for payload-A over the new connection", ack)
	}
}

func TestRESTAckRetriesThenSucceeds(t *testing.T) {
	restAckDelays = []time.Duration{10 * time.Millisecond, 10 * time.Millisecond}
	t.Cleanup(func() { restAckDelays = []time.Duration{time.Second, 3 * time.Second} })

	f := newFakeServer(t)
	var mu sync.Mutex
	calls := 0
	f.restStatus = func() int {
		mu.Lock()
		defer mu.Unlock()
		calls++
		if calls < 3 {
			return http.StatusInternalServerError
		}
		return http.StatusOK
	}
	d := newDispatcher(f.cfg(), "tok", newFakeReceiver())

	// No connection is set, so the ack goes straight to REST.
	d.enqueue(readyMsg("retry-me"))
	for i := 0; i < 3; i++ {
		select {
		case <-f.rest:
		case <-time.After(3 * time.Second):
			t.Fatalf("only %d REST ack attempts, want 3", i)
		}
	}
}

func TestRESTAckTreatsNotFoundAsDelivered(t *testing.T) {
	restAckDelays = []time.Duration{10 * time.Millisecond, 10 * time.Millisecond}
	t.Cleanup(func() { restAckDelays = []time.Duration{time.Second, 3 * time.Second} })

	f := newFakeServer(t)
	f.restStatus = func() int { return http.StatusNotFound } // already acknowledged elsewhere
	d := newDispatcher(f.cfg(), "tok", newFakeReceiver())

	d.enqueue(readyMsg("gone"))
	<-f.rest
	select {
	case <-f.rest:
		t.Error("retried after a 404; the server no longer has the payload")
	case <-time.After(200 * time.Millisecond):
	}
}

// A connection that goes silent (laptop slept, network changed) is noticed and
// dropped so the client can reconnect, instead of waiting forever.
func TestSilentConnectionIsDropped(t *testing.T) {
	f := newFakeServer(t) // never pings
	d := newDispatcher(f.cfg(), "tok", newFakeReceiver())
	d.readTimeout = 300 * time.Millisecond

	start := time.Now()
	done := startConnection(t, f, d)
	select {
	case err := <-done:
		if err == nil {
			t.Error("connect returned nil for a silent connection")
		}
		if time.Since(start) > 2*time.Second {
			t.Errorf("took %v to notice the silent connection", time.Since(start))
		}
	case <-time.After(3 * time.Second):
		t.Fatal("silent connection was never dropped")
	}
}

func TestServerPingsKeepConnectionAlive(t *testing.T) {
	f := newFakeServer(t)
	d := newDispatcher(f.cfg(), "tok", newFakeReceiver())
	d.readTimeout = 400 * time.Millisecond
	done := startConnection(t, f, d)

	for i := 0; i < 5; i++ { // 5 x 200ms = 1s, well past the 400ms timeout
		time.Sleep(200 * time.Millisecond)
		f.ping(t)
	}
	select {
	case err := <-done:
		t.Fatalf("connection dropped despite regular pings: %v", err)
	default:
	}
}

// A connected client asks for pending payloads again now and then, so a missed
// notification is picked up without waiting for a reconnect.
func TestClientResyncsPeriodically(t *testing.T) {
	f := newFakeServer(t)
	d := newDispatcher(f.cfg(), "tok", newFakeReceiver())
	d.resyncInterval = 100 * time.Millisecond
	startConnection(t, f, d)
	expectMsg(t, f, "hello")
}

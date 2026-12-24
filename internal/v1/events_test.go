package v1_test

import (
	"context"
	"io"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/lsariol/plop/internal/protocol"
	v1 "github.com/lsariol/plop/internal/v1"
)

func TestOneConnectionPerDevice(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	onB := b.connect()
	first := a.connect()
	onB.wait("presence", object{"device_id": a.id, "online": true})
	second := a.connect()
	first.closesWith(4004)
	second.ws.Close()
	// Replacing the connection wasn't going offline, so this is the next thing b hears.
	if m := onB.next(); m["type"] != "presence" || m["online"] != false {
		t.Errorf("b heard %v, want a going offline", m)
	}
	if a.find(a.id).Online || !a.find(b.id).Online {
		t.Error("the device list has the wrong ones online")
	}
}

func TestEventSignIn(t *testing.T) {
	s := newServer(t)
	a := s.firstDevice(s.user())
	withToken := func(token, client string) *events {
		return a.dial(nil, "?client="+client, "plop.v1", "bearer."+token)
	}
	e := withToken(a.token, "web/0.5.0")
	e.wait("hello", nil)
	if got := e.ws.Subprotocol(); got != "plop.v1" {
		t.Errorf("the server picked %q", got)
	}
	withToken("nonsense", "web/0.5.0").closesWith(4002)
	withToken(a.token, "web/0.0.1").closesWith(4003)
	signIn := s.newDevice()
	signIn.login(a.username)
	withToken(signIn.token, "web/0.5.0").closesWith(4002)
	a.do("GET", "/events", nil).refused(400, "invalid_request") // not a WebSocket
	s.client().do("GET", "/events", nil).refused(401, "signed_out")

	a.do("POST", "/auth/logout", nil).ok(204, nil)
	e.closesWith(4002)
}

// A refused connection is open to anyone for a moment, so it must not take in what they send.
func TestRefusedConnectionsReadLittle(t *testing.T) {
	s := newServer(t)
	ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(s.URL, "http")+"/api/v1/events?client=web/0.5.0", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer ws.Close()
	raw, start := ws.NetConn(), time.Now()
	// The start of one binary message of 1 GiB, with an empty mask.
	if _, err := raw.Write([]byte{0x82, 0xff, 0, 0, 0, 0, 0x40, 0, 0, 0, 0, 0, 0, 0}); err != nil {
		t.Fatal(err)
	}
	raw.SetReadDeadline(start.Add(patience))
	io.Copy(io.Discard, raw)
	if waited := time.Since(start); waited > 1500*time.Millisecond { // it would wait 2 seconds for more
		t.Errorf("the server took in a huge message for %v", waited)
	}
}

func TestWaitingDevicesHearOnlyTheirPairing(t *testing.T) {
	s := newServer(t)
	a, c := s.pair()
	b, other := s.waitingDevice(a.username), s.waitingDevice(a.username)
	onB := b.connect()
	c.connect()
	a.seal(c, content{text: "x"}).send()
	a.do("PATCH", "/devices/"+c.id.String(), object{"name": "New"}).ok(200, nil)
	commit := object{"step": "commit", "from": a.id, "commit": protocol.Bytes(random(32))}
	a.do("POST", messages(other.id), commit).ok(204, nil)
	a.do("POST", messages(b.id), commit).ok(204, nil)
	if m := onB.next(); m["type"] != "pairing" || m["device_id"] != b.id.String() {
		t.Errorf("a waiting device heard %v", m)
	}
}

func TestSignals(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	c := s.addByQR(a)
	onA, onB, onC := a.connect(), b.connect(), c.connect()
	o := a.seal(b, content{text: "x"})
	o.create["direct"] = true
	o.open()
	session := protocol.Bytes(random(16))
	signal := func(to protocol.ID, change object) object {
		m := object{"type": "signal", "to": to, "from": a.id, "transfer_id": o.id(), "session": session, "kind": "offer", "data": "v=0 …", "sig": protocol.Bytes(random(64))}
		for k, v := range change {
			m[k] = v
		}
		return m
	}
	// None of these may arrive: b hears the good one next.
	for _, bad := range []object{
		signal(c.id, nil), signal(b.id, object{"from": c.id}), signal(b.id, object{"kind": "gossip"}),
		signal(b.id, object{"transfer_id": protocol.NewID()}), signal(b.id, object{"session": "AA"}),
		{"type": "unknown"}, {"type": "signal"},
	} {
		onA.ws.WriteJSON(bad)
	}
	onA.ws.WriteMessage(1, []byte("not JSON"))
	onC.ws.WriteJSON(signal(b.id, object{"from": c.id}))
	good := signal(b.id, nil)
	onA.ws.WriteJSON(good)
	got := onB.wait("signal", nil)
	if got["from"] != a.id.String() || got["to"] != b.id.String() || got["kind"] != "offer" || got["data"] != good["data"] || got["session"] == nil || got["sig"] == nil {
		t.Errorf("b got %v", got)
	}
	onB.ws.WriteJSON(object{"type": "signal", "to": a.id, "transfer_id": o.id(), "session": session, "kind": "candidate", "data": object{"candidate": "x"}})
	if got := onA.wait("signal", nil); got["from"] != b.id.String() || got["kind"] != "candidate" {
		t.Errorf("a got %v", got)
	}

	// Over the limit, signals are dropped until the minute is over.
	for range 600 {
		onA.ws.WriteJSON(object{"type": "signal"})
	}
	onA.ws.WriteJSON(signal(b.id, object{"kind": "end"}))
	a.do("POST", o.path("cancel"), nil).ok(200, nil)
	onA.wait("transfer", object{"state": "canceled"})
	for {
		m := onB.next()
		if m["type"] == "signal" {
			t.Errorf("over the limit, b still got %v", m)
		}
		if m["type"] == "transfer" && m["state"] == "canceled" {
			break
		}
	}

	// A minute later they pass again, but not for a transfer that's over.
	s.advance(time.Minute)
	next := a.seal(b, content{text: "y"}).open()
	onA.ws.WriteJSON(signal(b.id, nil))
	onA.ws.WriteJSON(signal(b.id, object{"transfer_id": next.id(), "kind": "end"}))
	if got := onB.wait("signal", nil); got["transfer_id"] != next.id().String() {
		t.Errorf("b got a signal about a transfer that was canceled: %v", got)
	}
	select {
	case m := <-onC.messages:
		if m["type"] == "signal" {
			t.Errorf("a third device heard %v", m)
		}
	default:
	}
}

// A transfer whose time ran out is over, though the cleanup hasn't been there yet.
func TestNoSignalsForAnOverdueTransfer(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	onA, onB := a.connect(), b.connect()
	signal := func(o *outgoing) object {
		return object{"type": "signal", "to": b.id, "transfer_id": o.id(), "session": protocol.Bytes(random(16)), "kind": "end"}
	}
	old := a.seal(b, content{text: "x"}).open()
	s.advance(time.Hour)
	fresh := a.seal(b, content{text: "y"}).open()
	onA.ws.WriteJSON(signal(old))
	onA.ws.WriteJSON(signal(fresh))
	if got := onB.wait("signal", nil); got["transfer_id"] != fresh.id().String() {
		t.Errorf("b got %v", got)
	}
}

func TestStunServers(t *testing.T) {
	s := newServer(t)
	var server struct{ Stun, Features []string }
	s.client().do("GET", "/server", nil).ok(200, &server)
	if len(server.Stun) == 0 || !slices.Contains(server.Features, "direct") {
		t.Errorf("GET /server = %+v", server)
	}
	for _, address := range server.Stun {
		if !strings.HasPrefix(address, "stun:") {
			t.Errorf("%q isn't a STUN address", address)
		}
	}
}

func TestShutdown(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	onA, onB := a.connect(), b.connect()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	start := time.Now()
	s.v1.CloseEvents(ctx)
	if took := time.Since(start); took > 3*time.Second {
		t.Errorf("closing took %v", took)
	}
	for _, e := range []*events{onA, onB} {
		e.wait("closing", nil)
		e.closesWith(1001)
	}
}

// Another process can end a session, such as the operator's reset: the next heartbeat notices.
func TestHeartbeat(t *testing.T) {
	s := newServer(t, func(c *v1.Config) { c.Heartbeat = 50 * time.Millisecond })
	a := s.firstDevice(s.user())
	onA := a.connect()
	for range 5 { // well past the silence that would end it, if it didn't answer pings
		onA.wait("ping", nil)
	}
	if _, _, err := s.storage.ResetAccount(context.Background(), a.username); err != nil {
		t.Fatal(err)
	}
	onA.closesWith(4002)
}

func TestSilentConnectionsAreDropped(t *testing.T) {
	s := newServer(t, func(c *v1.Config) { c.Heartbeat = 50 * time.Millisecond })
	a, b := s.pair()
	onB := b.connect()
	// Pings are answered while reading, and this one never reads.
	silent, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(s.URL, "http")+"/api/v1/events",
		http.Header{"Authorization": {"Bearer " + a.token}, "Plop-Client": {"desktop/0.1.0"}})
	if err != nil {
		t.Fatal(err)
	}
	defer silent.Close()
	onB.wait("presence", object{"device_id": a.id, "online": false})
}

func TestLogsHoldNoSecrets(t *testing.T) {
	var logged strings.Builder
	log, mu := newTextLog(&logged)
	s := newServer(t, func(c *v1.Config) { c.Log = log })
	a := s.firstDevice(s.user())
	q := a.showQR()
	b := s.newDevice()
	b.scan(a, q)
	a.approve(b.id, b.id).ok(204, nil)
	o := a.seal(b, someFiles()).send()
	b.receiveAll(o.id())
	a.newTag("Oncology")
	a.changeTags(object{"op": "create", "id": protocol.NewID(), "name": "Oncology\x00"})
	s.client().do("POST", "/auth/login", object{"username": a.username, "password": "hunter2hunter2", "transport": "bearer"}).refused(403, "forbidden")

	mu.Lock()
	defer mu.Unlock()
	text := logged.String()
	if !strings.Contains(text, "device registered") {
		t.Fatalf("nothing was logged: %q", text)
	}
	joinToken, _ := q.secret.JoinToken(q.pairing).MarshalText()
	for name, secret := range map[string]string{
		"token": a.token, "password": password, "refused password": "hunter2hunter2", "code": q.code, "join token": string(joinToken),
		"tag's name": "Oncology",
	} {
		if strings.Contains(text, secret) {
			t.Errorf("the %s is in the log", name)
		}
	}
}

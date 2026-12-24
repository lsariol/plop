package v1_test

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lsariol/plop/internal/protocol"
	v1 "github.com/lsariol/plop/internal/v1"
	"github.com/lsariol/plop/internal/webpush"
	"github.com/lsariol/plop/internal/webpush/webpushtest"
)

const (
	pushSecret   = "a secret used only in this test, 1"
	pushEndpoint = "https://web.push.apple.com/secret-part-"
)

// pushServer is a server that wakes devices through a push service in this process.
type pushServer struct {
	*server
	service *webpushtest.Service
	cfg     v1.Config
}

func newPushServer(t *testing.T, change ...func(*v1.Config)) *pushServer {
	t.Helper()
	s := &pushServer{}
	s.server = newServer(t, append(change, func(c *v1.Config) {
		sender, err := webpush.New(pushSecret, origin, c.Now)
		if err != nil {
			t.Fatal(err)
		}
		s.service = webpushtest.NewService(t)
		s.service.Catch(sender)
		c.Push = sender
		s.cfg = *c
	})...)
	s.advance(15 * time.Second) // the devices' time to connect after a start
	return s
}

// pushed runs one look at what's waiting and returns what the push service got.
func (s *pushServer) pushed() []webpushtest.Push {
	s.t.Helper()
	s.v1.Push(context.Background())
	return s.service.Pushes()
}

func (s *pushServer) wantPushes(n int, when string) []webpushtest.Push {
	s.t.Helper()
	pushes := s.pushed()
	if len(pushes) != n {
		s.t.Fatalf("%s: %d pushes, want %d", when, len(pushes), n)
	}
	return pushes
}

func subscriptionOf(b *webpushtest.Browser, endpoint string) object {
	sub := b.Subscription(endpoint)
	return object{"endpoint": sub.Endpoint, "p256dh": protocol.Bytes(sub.P256DH), "auth": protocol.Bytes(sub.Auth)}
}

// subscribe lets the server wake the device, at an address of its own.
func (d *device) subscribe() *webpushtest.Browser {
	d.t.Helper()
	b := webpushtest.NewBrowser(d.t)
	var changed object
	d.do("PUT", "/devices/self/push", subscriptionOf(b, pushEndpoint+d.id.String())).ok(200, &changed)
	if changed["id"] != d.id.String() || changed["push"] != true {
		d.t.Fatalf("subscribing answers %v", changed)
	}
	return b
}

func (s *pushServer) subscriptions() (n int) {
	s.t.Helper()
	if err := s.pool.QueryRow(context.Background(), `SELECT count(*) FROM push_subscriptions`).Scan(&n); err != nil {
		s.t.Fatal(err)
	}
	return n
}

func TestPushWakesAnOfflineDevice(t *testing.T) {
	s := newPushServer(t)
	a, b := s.pair()
	onA := a.connect()
	var server struct {
		Features []string
		PushKey  protocol.Bytes `json:"push_key"`
	}
	s.client().do("GET", "/server", nil).ok(200, &server)
	if fmt.Sprint(server.Features) != "[direct keep_received tags push]" || len(server.PushKey) != 65 || server.PushKey[0] != 4 {
		t.Errorf("GET /server = %+v", server)
	}
	if a.find(b.id).Push {
		t.Error("before subscribing, b can be woken")
	}
	browser := b.subscribe()
	onA.wait("devices", nil)
	if !a.find(b.id).Push || a.find(a.id).Push {
		t.Error("the list has the wrong ones that can be woken")
	}

	o := a.seal(b, someFiles()).open()
	for n := range o.chunks {
		o.put(n).ok(204, nil)
	}
	s.wantPushes(0, "while it's open")
	s.advance(time.Second)
	o.complete().ok(200, nil)
	p := s.wantPushes(1, "once it's ready")[0]
	if p.Host != "web.push.apple.com" || p.Path != "/secret-part-"+b.id.String() || p.Header.Get("Urgency") != "high" {
		t.Errorf("pushed to %s%s, urgency %q", p.Host, p.Path, p.Header.Get("Urgency"))
	}
	if ttl, err := strconv.Atoi(p.Header.Get("TTL")); err != nil || ttl < 86400-60 || ttl > 86400 {
		t.Errorf("TTL = %q, want what's left of the holding time", p.Header.Get("TTL"))
	}
	claims, key, err := webpushtest.CheckAuthorization(p.Header.Get("Authorization"))
	if err != nil || !bytes.Equal(key, server.PushKey) || claims.Audience != "https://web.push.apple.com" || claims.Subject != origin {
		t.Errorf("signed as %+v (%v)", claims, err)
	}
	message, err := browser.Open(p.Body)
	if want := `{"v":1,"type":"transfer","transfer_id":"` + o.id().String() + `"}`; err != nil || string(message) != want {
		t.Errorf("the push says %s (%v), want %s", message, err, want)
	}

	s.wantPushes(0, "the second time")
	s.advance(time.Hour)
	o.complete().ok(200, nil)
	s.wantPushes(0, "after completing again")
	b.receiveAll(o.id())

	// Only the destination is woken, and only one with a subscription.
	b.seal(a, content{text: "x"}).send()
	s.wantPushes(0, "for a device without a subscription")
	a.seal(b, content{text: "x"}).send()
	a.seal(b, content{text: "y"}).send()
	s.wantPushes(2, "for two transfers")

	a.seal(b, content{text: "x"}).send()
	s.advance(24 * time.Hour)
	s.wantPushes(0, "for one that ran out")

	s.policy(a, `policy = 'vault', hold_seconds = NULL`)
	a.seal(b, content{text: "x"}).send()
	if got := s.wantPushes(1, "from a vault")[0].Header.Get("TTL"); got != "2419200" {
		t.Errorf("TTL = %s, want 4 weeks", got)
	}
}

func TestOnlyTheDestinationIsWoken(t *testing.T) {
	s := newPushServer(t)
	a, b := s.pair()
	b.subscribe()
	c := s.addByQR(a)
	c.subscribe()
	b.seal(a, content{text: "x"}).send()
	s.wantPushes(0, "for an offline device without a subscription, beside two with one")
	b.seal(c, content{text: "x"}).send()
	if p := s.wantPushes(1, "for one of them")[0]; p.Path != "/secret-part-"+c.id.String() {
		t.Errorf("pushed to %s", p.Path)
	}
}

// A phone's connection can look alive while the phone sleeps.
func TestPushWhileConnected(t *testing.T) {
	s := newPushServer(t)
	a, b := s.pair()
	b.subscribe()
	onB := b.connect()
	send := func() *outgoing {
		t.Helper()
		return a.seal(b, someFiles()).send()
	}

	send()
	s.advance(14 * time.Second)
	s.wantPushes(0, "after 14 seconds")
	s.advance(time.Second)
	s.wantPushes(1, "after 15 seconds")

	// Whatever it does about the transfer shows it's awake, until it stops.
	o := send()
	s.advance(10 * time.Second)
	in := b.receive(o.id())
	s.advance(10 * time.Second)
	in.fetch(0)
	s.advance(10 * time.Second)
	in.report([2]int{0, 0}).ok(200, nil)
	s.advance(14 * time.Second)
	s.wantPushes(0, "while it's receiving")
	s.advance(time.Second)
	s.wantPushes(1, "15 seconds after its last report")

	// Being busy with one transfer says nothing about another, nor does the sender's doing.
	busy, quiet := send(), send()
	s.advance(10 * time.Second)
	b.receive(busy.id())
	a.transfer(quiet.id())
	s.advance(5 * time.Second)
	s.wantPushes(1, "for the one it said nothing about")
	b.receiveAll(busy.id())
	s.advance(time.Minute)
	s.wantPushes(0, "after it was delivered")

	// Going offline is enough.
	send()
	s.wantPushes(0, "right away")
	onB.ws.Close()
	for a.find(b.id).Online {
		time.Sleep(10 * time.Millisecond)
	}
	s.wantPushes(1, "once it's offline")

	// Coming back gives it the same 15 seconds.
	s.service.Answer(webpushtest.Status(503, ""))
	send()
	s.wantPushes(1, "that fails")
	s.service.Answer(nil)
	s.advance(time.Minute)
	b.connect()
	s.advance(14 * time.Second)
	s.wantPushes(0, "just after it connected")
	s.advance(time.Second)
	s.wantPushes(1, "after 15 seconds on the new connection")
}

// A chunk may take a slow phone longer than 15 seconds.
func TestLongDownloadsAreASignOfLife(t *testing.T) {
	s := newPushServer(t)
	a, b := s.pair()
	b.subscribe()
	b.connect()
	o := a.seal(b, content{files: []file{{"a", random(10)}}})
	big := random(16 << 20)
	o.create["bytes"] = len(big)
	o.open()
	o.putBytes(0, big, digest(big)).ok(204, nil)
	o.complete().ok(200, nil)
	resp, err := s.Client().Do(b.request("GET", o.path("chunks", "0"), nil))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	for range 4 {
		s.advance(14 * time.Second)
		if _, err := io.CopyN(io.Discard, resp.Body, 2<<20); err != nil {
			t.Fatal(err)
		}
		time.Sleep(200 * time.Millisecond) // for the server to go on writing
		s.wantPushes(0, "during a download")
	}
	s.advance(15 * time.Second)
	s.wantPushes(1, "after it stopped reading")
}

func TestPushAfterARestart(t *testing.T) {
	s := newPushServer(t)
	a, b := s.pair()
	b.subscribe()
	restart := func() { s.v1 = v1.New(s.cfg) }

	a.seal(b, content{text: "x"}).send()
	s.wantPushes(1, "before the restart")
	b.connect()
	a.seal(b, content{text: "y"}).send()
	s.advance(10 * time.Second)
	s.wantPushes(0, "after 10 seconds")
	restart() // b seems offline now, like every device
	s.advance(5 * time.Second)
	s.wantPushes(0, "before the devices had time to connect")
	s.advance(10 * time.Second)
	s.wantPushes(1, "for the one that was still waiting")
	restart()
	s.advance(time.Minute)
	s.wantPushes(0, "after another restart")

	// So does the pause before a new try.
	s.service.Answer(webpushtest.Status(503, "300"))
	a.seal(b, content{text: "z"}).send()
	s.wantPushes(1, "that fails")
	s.service.Answer(nil)
	restart()
	s.advance(4 * time.Minute)
	s.wantPushes(0, "within the push service's pause")
	s.advance(time.Minute)
	s.wantPushes(1, "after the pause")
}

func TestPushRetries(t *testing.T) {
	s := newPushServer(t)
	a, b := s.pair()
	b.subscribe()
	send := func() *outgoing { return a.seal(b, content{text: "x"}).send() }

	s.service.Answer(webpushtest.Status(500, ""))
	send()
	s.wantPushes(1, "at first")
	var last, tries time.Duration
	for waited := time.Duration(0); waited < 3*time.Hour; waited += 10 * time.Second {
		if len(s.pushed()) > 0 {
			if waited < last {
				t.Errorf("pause %d is %v, shorter than the %v before it", tries+1, waited, last)
			}
			last, waited, tries = waited, 0, tries+1
		}
		s.advance(10 * time.Second)
		if tries > 10 { // it would never stop
			break
		}
	}
	if tries < 2 || tries > 6 {
		t.Errorf("tried %d more times, want a few", tries)
	}

	// Retry-After is a floor.
	s.service.Answer(webpushtest.Status(429, "120"))
	send()
	s.wantPushes(1, "told to wait")
	s.advance(119 * time.Second)
	s.wantPushes(0, "before Retry-After")
	s.advance(time.Second)
	s.service.Answer(nil)
	s.wantPushes(1, "at Retry-After")
	s.advance(time.Hour)
	s.wantPushes(0, "after it worked")

	// Only while the transfer waits.
	s.service.Answer(webpushtest.Status(503, ""))
	canceled, delivered := send(), send()
	s.wantPushes(2, "that fail")
	a.do("POST", canceled.path("cancel"), nil).ok(200, nil)
	b.receiveAll(delivered.id())
	s.service.Answer(nil)
	s.advance(2 * time.Hour)
	s.wantPushes(0, "for transfers that are over")

	// A refusal, or no answer to a push that may have been accepted, isn't tried again.
	for _, answer := range []http.HandlerFunc{
		webpushtest.Status(400, ""), webpushtest.Status(403, ""), webpushtest.Status(302, ""),
		func(http.ResponseWriter, *http.Request) { panic(http.ErrAbortHandler) },
	} {
		s.service.Answer(answer)
		send()
		s.wantPushes(1, "that's refused")
		s.advance(time.Hour)
		s.wantPushes(0, "after a refusal")
	}
	if s.subscriptions() != 1 {
		t.Error("a failure other than 404 and 410 removed the subscription")
	}
}

func TestForgottenSubscriptions(t *testing.T) {
	s := newPushServer(t)
	a, b := s.pair()
	for _, status := range []int{404, 410} {
		b.subscribe()
		o := a.seal(b, content{text: "x"}).send()
		onA := a.connect()
		s.service.Answer(webpushtest.Status(status, ""))
		s.wantPushes(1, "to a forgotten subscription")
		onA.wait("devices", nil)
		if a.find(b.id).Push || s.subscriptions() != 0 {
			t.Errorf("after %d the subscription is still there", status)
		}
		s.service.Answer(nil)
		s.advance(time.Hour)
		s.wantPushes(0, "without a subscription")

		// It subscribes again and leaves before it received the transfer.
		browser := b.subscribe()
		p := s.wantPushes(1, "to the new subscription")[0]
		if message, err := browser.Open(p.Body); err != nil || !bytes.Contains(message, []byte(o.id().String())) {
			t.Errorf("the push says %s (%v)", message, err)
		}
		b.receiveAll(o.id())
		onA.ws.Close()
	}

	// The device replaced it while the push service was answering.
	b.subscribe()
	a.seal(b, content{text: "x"}).send()
	next := webpushtest.NewBrowser(t)
	s.service.Answer(func(w http.ResponseWriter, _ *http.Request) {
		s.service.Answer(nil)
		if r := b.do("PUT", "/devices/self/push", subscriptionOf(next, pushEndpoint+"new")); r.status != 200 {
			t.Errorf("replacing it: %d", r.status)
		}
		w.WriteHeader(410)
	})
	s.wantPushes(1, "to the old one")
	if s.subscriptions() != 1 {
		t.Fatal("the new subscription was removed with the old one")
	}
	if p := s.wantPushes(1, "to the new one")[0]; p.Path != "/secret-part-new" {
		t.Errorf("pushed to %s", p.Path)
	}
}

// Calling out holds no lock: the account goes on working, and what changed meanwhile counts.
func TestRevokingWhilePushing(t *testing.T) {
	s := newPushServer(t)
	a, b := s.pair()
	b.subscribe()
	o := a.seal(b, content{text: "x"}).send()
	s.service.Answer(func(w http.ResponseWriter, _ *http.Request) {
		start := time.Now()
		a.do("PATCH", "/devices/"+a.id.String(), object{"name": "Busy"}).ok(200, nil)
		a.revoke(b.id)
		if took := time.Since(start); took > 3*time.Second {
			t.Errorf("the account was held up for %v", took)
		}
		w.WriteHeader(503)
	})
	s.wantPushes(1, "while it's being revoked")
	if got := a.transfer(o.id()); got.State != "failed" {
		t.Errorf("the transfer is %s", got.State)
	}
	s.service.Answer(nil)
	s.advance(time.Hour)
	s.wantPushes(0, "to a revoked device")
}

func TestPushedOnceUnderConcurrency(t *testing.T) {
	s := newPushServer(t)
	a, b := s.pair()
	b.subscribe()
	s.service.Answer(func(w http.ResponseWriter, _ *http.Request) {
		time.Sleep(20 * time.Millisecond)
		w.WriteHeader(201)
	})
	for range 12 {
		a.seal(b, content{text: "x"}).send()
	}
	var wg sync.WaitGroup
	for range 6 {
		wg.Go(func() { s.v1.Push(context.Background()) })
	}
	wg.Wait()
	if n := len(s.service.Pushes()); n != 12 {
		t.Errorf("%d pushes for 12 transfers", n)
	}
}

// A push service that doesn't answer holds up its own devices only.
func TestSilentPushService(t *testing.T) {
	s := newPushServer(t)
	a, b := s.pair()
	c := s.addByQR(a)
	s.policy(a, `pending_transfers = 1000`)
	const silent = "fcm.googleapis.com"
	b.do("PUT", "/devices/self/push", subscriptionOf(webpushtest.NewBrowser(t), "https://"+silent+"/x")).ok(200, nil)
	c.subscribe()
	var hanging, started atomic.Int64
	answers, answered := make(chan struct{}), make(chan struct{}, 10)
	s.service.Answer(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != silent {
			answered <- struct{}{}
			w.WriteHeader(201)
			return
		}
		started.Add(1)
		if n := hanging.Add(1); n > 4 {
			t.Errorf("%d pushes at once to one push service", n)
		}
		defer hanging.Add(-1)
		select {
		case <-answers:
			w.WriteHeader(201)
		case <-r.Context().Done():
		}
	})
	for range 40 {
		a.seal(b, content{text: "x"}).send()
	}
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	done := make(chan struct{})
	go func() {
		defer close(done)
		s.v1.Run(ctx)
	}()
	for start := time.Now(); hanging.Load() < 4; time.Sleep(5 * time.Millisecond) {
		if time.Since(start) > patience {
			t.Fatal("the silent push service isn't called")
		}
	}
	for range 3 {
		b.seal(c, content{text: "x"}).send()
		select {
		case <-answered:
		case <-time.After(2 * time.Second):
			t.Fatal("the push to the other push service is held up")
		}
	}

	// Stopping waits for what's under way and starts nothing of what's left.
	stop()
	before := started.Load()
	time.Sleep(100 * time.Millisecond)
	select {
	case <-done:
		t.Error("it stopped with pushes under way")
	default:
	}
	close(answers)
	select {
	case <-done:
	case <-time.After(patience):
		t.Fatal("it doesn't stop")
	}
	if n := started.Load(); n != before || n >= 40 {
		t.Errorf("%d pushes were started before stopping and %d in all", before, n)
	}
}

func TestStoppingBeforeTheFirstPush(t *testing.T) {
	var onNow atomic.Pointer[context.CancelFunc]
	s := newPushServer(t, func(c *v1.Config) {
		now := c.Now
		c.Now = func() time.Time {
			if stop := onNow.Load(); stop != nil {
				(*stop)()
			}
			return now()
		}
	})
	a, b := s.pair()
	b.subscribe()
	for range 20 {
		a.seal(b, content{text: "x"}).send()
	}
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	onNow.Store(&stop) // so it stops with the list read and every slot free
	s.v1.Push(ctx)
	onNow.Store(nil)
	if n := len(s.service.Pushes()); n != 0 {
		t.Errorf("%d pushes were started after stopping", n)
	}
	s.wantPushes(20, "the next time")
}

// A database that doesn't answer stops neither the other pushes nor the shutdown.
func TestStuckDatabase(t *testing.T) {
	var logged strings.Builder
	log, mu := newTextLog(&logged)
	s := newPushServer(t, func(c *v1.Config) { c.Log = log })
	wantLogged := func(what string) {
		t.Helper()
		mu.Lock()
		defer mu.Unlock()
		if !strings.Contains(logged.String(), what) {
			t.Errorf("%q isn't logged", what)
		}
	}
	lock := func(sql string, args ...any) (release func()) {
		tx, err := s.pool.Begin(context.Background())
		if err == nil {
			_, err = tx.Exec(context.Background(), sql, args...)
		}
		if err != nil {
			t.Error(err)
		}
		return func() { tx.Rollback(context.Background()) }
	}
	const lockTransfer = `SELECT FROM transfers WHERE id = $1 FOR UPDATE`
	a, b := s.pair()
	b.subscribe()
	id := a.seal(b, content{text: "x"}).send().id()
	a.seal(b, content{text: "x"}).send()

	release := lock(lockTransfer, id[:])
	start := time.Now()
	s.wantPushes(1, "with the other transfer stuck")
	if took := time.Since(start); took > 4*time.Second {
		t.Errorf("a stuck claim held it for %v", took)
	}
	wantLogged("push not claimed, will retry")
	release()
	s.wantPushes(1, "once it isn't stuck")

	release = lock(`LOCK TABLE push_subscriptions`)
	start = time.Now()
	s.wantPushes(0, "with the list stuck")
	if took := time.Since(start); took > 7*time.Second {
		t.Errorf("a stuck list held it for %v", took)
	}
	wantLogged("waiting pushes not read, will retry")
	release()

	// The slowest shutdown: a late answer, and then a database that's stuck.
	id = a.seal(b, content{text: "x"}).send().id()
	started := make(chan struct{})
	s.service.Answer(func(w http.ResponseWriter, _ *http.Request) {
		close(started)
		time.Sleep(4 * time.Second)
		release = lock(lockTransfer, id[:])
		w.WriteHeader(503)
	})
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	done := make(chan struct{})
	go func() {
		defer close(done)
		s.v1.Run(ctx)
	}()
	<-started
	stop()
	select {
	case <-done:
	case <-time.After(8 * time.Second):
		t.Error("it takes longer to stop than a stopping server has")
	}
	release()
	<-done
	wantLogged("push not put off")
}

func TestRefusedSubscriptions(t *testing.T) {
	s := newPushServer(t)
	a, b := s.pair()
	browser := webpushtest.NewBrowser(t)
	try := func(change object) *reply {
		t.Helper()
		body := subscriptionOf(browser, pushEndpoint)
		for k, v := range change {
			body[k] = v
		}
		return b.do("PUT", "/devices/self/push", body)
	}
	for _, endpoint := range []any{
		nil, "", 5, "http://web.push.apple.com/x", "https://user@web.push.apple.com/x", "https://web.push.apple.com:8443/x", "https://web.push.apple.com./x",
		"https://WEB.push.apple.com/x", "https://evilpush.apple.com/x", "https://web.push.apple.com.evil.test/x", "https://127.0.0.1/x", "https://[::1]/x", "https://database/x",
		"https://web.push.apple.com/" + strings.Repeat("x", 3000), "https://web.push.apple.com/\x00",
	} {
		try(object{"endpoint": endpoint}).refused(400, "invalid_request")
	}
	padded := protocol.Bytes(browser.Auth)
	text, _ := padded.MarshalText()
	for field, bad := range map[string][]any{
		"p256dh": {nil, "", protocol.Bytes(random(65)), protocol.Bytes(browser.Key.PublicKey().Bytes()[1:]), 1},
		"auth":   {nil, "", protocol.Bytes(random(15)), protocol.Bytes(random(17)), string(text) + "=="},
	} {
		for _, v := range bad {
			try(object{field: v}).refused(400, "invalid_request")
		}
	}
	b.do("PUT", "/devices/self/push", object{}).refused(400, "invalid_request")
	if s.subscriptions() != 0 {
		t.Error("a refused subscription was saved")
	}

	try(nil).ok(200, nil)
	try(nil).ok(200, nil)
	if s.subscriptions() != 1 {
		t.Error("subscribing twice made two")
	}
	// It's nobody else's business, and nobody else is shown the address.
	if r := a.do("GET", "/devices", nil); bytes.Contains(r.body, []byte("secret-part")) || bytes.Contains(r.body, []byte("p256dh")) {
		t.Errorf("another device sees %s", r.body)
	}
	a.do("DELETE", "/devices/self/push", nil).ok(204, nil)
	if !a.find(b.id).Push {
		t.Error("a's request removed b's subscription")
	}
	b.do("DELETE", "/devices/self/push", nil).ok(204, nil)
	b.do("DELETE", "/devices/self/push", nil).ok(204, nil)
	if a.find(b.id).Push || s.subscriptions() != 0 {
		t.Error("the subscription is still there")
	}
	a.seal(b, content{text: "x"}).send()
	s.wantPushes(0, "after unsubscribing")
}

func TestSubscriptionsGoWithTheirSession(t *testing.T) {
	s := newPushServer(t)
	a, b := s.pair()
	gone := func(what string) {
		t.Helper()
		if n := s.subscriptions(); n != 0 {
			t.Errorf("%d subscriptions left after %s", n, what)
		}
	}
	b.subscribe()
	onA := a.connect()
	b.do("POST", "/auth/logout", nil).ok(204, nil)
	onA.wait("devices", nil)
	gone("signing out")
	if a.find(b.id).Push {
		t.Error("a signed-out device can be woken")
	}

	b.login(a.username)
	b.register(nil)
	b.subscribe()
	b.do("DELETE", "/devices/self", nil).ok(204, nil)
	gone("leaving")

	c := s.addByQR(a)
	c.subscribe()
	a.revoke(c.id)
	gone("a revocation")
	c.do("PUT", "/devices/self/push", object{}).refused(403, "device_revoked")

	// Registering again, as after a lost answer, isn't signing out.
	d := s.addByQR(a)
	d.subscribe()
	d.login(a.username)
	d.register(nil)
	d.list()
	s.v1.Cleanup(context.Background())
	if s.subscriptions() != 1 {
		t.Error("signing in again removed the subscription")
	}

	s.advance(80 * 24 * time.Hour)
	a.do("GET", "/devices", nil).ok(200, nil)
	s.advance(11 * 24 * time.Hour)
	s.v1.Cleanup(context.Background())
	gone("its session ran out")

	a.subscribe()
	s.reset(a.username)
	gone("a reset")
}

// However the requests fall, a device that was removed or signed out isn't left with a subscription.
func TestSubscribingWhileSigningOut(t *testing.T) {
	s := newPushServer(t)
	a := s.firstDevice(s.user())
	browser := webpushtest.NewBrowser(t)
	for i := range 10 {
		d := s.addByQR(a)
		var wg sync.WaitGroup
		wg.Go(func() { d.do("PUT", "/devices/self/push", subscriptionOf(browser, pushEndpoint)) })
		wg.Go(func() {
			if i%2 == 0 {
				d.do("POST", "/auth/logout", nil)
			} else {
				a.revoke(d.id)
			}
		})
		wg.Wait()
		if s.subscriptions() != 0 {
			t.Fatalf("round %d left a subscription", i)
		}
	}
}

// With another secret, browsers have to subscribe again, and the old subscriptions can't be used.
func TestAnotherPushKey(t *testing.T) {
	s := newPushServer(t)
	a, b := s.pair()
	b.subscribe()
	sender, err := webpush.New("a secret used only in this test, 2", origin, s.now)
	if err != nil {
		t.Fatal(err)
	}
	s.service.Catch(sender)
	cfg := s.cfg
	cfg.Push = sender
	s.v1 = v1.New(cfg)
	s.advance(time.Minute)
	a.seal(b, content{text: "x"}).send()
	s.wantPushes(0, "with another key")

	rec := httptest.NewRecorder()
	s.v1.ServeHTTP(rec, b.request("GET", "/devices", nil))
	if rec.Code != 200 || strings.Contains(rec.Body.String(), `"push":true`) {
		t.Errorf("a device that can't be woken says it can: %d %s", rec.Code, rec.Body)
	}
	s.v1 = v1.New(s.cfg)
	s.advance(time.Minute)
	s.wantPushes(1, "with the first key again")
}

func TestPushLoop(t *testing.T) {
	var logged strings.Builder
	log, mu := newTextLog(&logged)
	s := newPushServer(t, func(c *v1.Config) { c.Log = log })
	a, b := s.pair()
	b.subscribe()
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	done := make(chan struct{})
	go func() {
		defer close(done)
		s.v1.Run(ctx)
	}()
	arrives := func(within time.Duration, what string) {
		t.Helper()
		for start := time.Now(); len(s.service.Pushes()) == 0; time.Sleep(10 * time.Millisecond) {
			if time.Since(start) > within {
				t.Fatalf("%s: no push within %v", what, within)
			}
		}
	}
	time.Sleep(300 * time.Millisecond) // past its first look
	a.seal(b, content{text: "x"}).send()
	arrives(3*time.Second, "a transfer became ready")

	onB := b.connect()
	a.seal(b, content{text: "x"}).send()
	time.Sleep(300 * time.Millisecond)
	onB.ws.Close()
	arrives(3*time.Second, "the device went offline")

	b.connect()
	a.seal(b, content{text: "x"}).send()
	s.advance(15 * time.Second)
	arrives(patience, "the device said nothing")

	// Stopping lets a push under way finish, and starts no other.
	started, finish := make(chan struct{}), make(chan struct{})
	s.service.Answer(func(w http.ResponseWriter, _ *http.Request) {
		close(started)
		<-finish
		w.WriteHeader(201)
	})
	c := s.addByQR(a)
	c.subscribe()
	a.seal(c, content{text: "x"}).send()
	<-started
	stop()
	time.Sleep(100 * time.Millisecond)
	select {
	case <-done:
		t.Error("it stopped with a push under way")
	default:
	}
	close(finish)
	select {
	case <-done:
	case <-time.After(patience):
		t.Fatal("it doesn't stop")
	}

	mu.Lock()
	defer mu.Unlock()
	text := logged.String()
	if strings.Count(text, "push sent") != 4 {
		t.Errorf("the log doesn't have 4 pushes: %s", text)
	}
	for _, secret := range []string{"secret-part", pushSecret, "p256dh"} {
		if strings.Contains(text, secret) {
			t.Errorf("%q is in the log", secret)
		}
	}
}

func TestPushFailuresAreLoggedWithoutTheAddress(t *testing.T) {
	var logged strings.Builder
	log, mu := newTextLog(&logged)
	s := newPushServer(t, func(c *v1.Config) { c.Log = log })
	a, b := s.pair()
	for _, answer := range []http.HandlerFunc{
		webpushtest.Status(503, ""), webpushtest.Status(403, ""),
		func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, r.URL.String(), 307) },
		func(http.ResponseWriter, *http.Request) { panic(http.ErrAbortHandler) },
		webpushtest.Status(410, ""),
	} {
		b.subscribe()
		s.service.Answer(answer)
		a.seal(b, content{text: "x"}).send()
		s.wantPushes(1, "that fails")
	}
	mu.Lock()
	defer mu.Unlock()
	text := logged.String()
	for _, want := range []string{"push failed, will retry", "push failed\"", "push subscription gone", "push not answered", "web.push.apple.com"} {
		if !strings.Contains(text, want) {
			t.Errorf("%q isn't in the log", want)
		}
	}
	if strings.Contains(text, "secret-part") {
		t.Error("an endpoint's path is in the log")
	}
}

func TestServerWithoutPush(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	var server object
	a.do("GET", "/server", nil).ok(200, &server)
	if _, ok := server["push_key"]; ok || strings.Contains(strings.Join(texts(server["features"]), " "), "push") {
		t.Errorf("GET /server = %v", server)
	}
	b.do("PUT", "/devices/self/push", object{}).refused(404, "not_found")
	b.do("DELETE", "/devices/self/push", nil).ok(204, nil)
	a.seal(b, content{text: "x"}).send()
	s.v1.Push(t.Context()) // nothing to do, and nothing to do it with
	if b.find(b.id).Push {
		t.Error("the device claims it can be woken")
	}
}

func texts(list any) (out []string) {
	for _, v := range list.([]any) {
		out = append(out, v.(string))
	}
	return out
}

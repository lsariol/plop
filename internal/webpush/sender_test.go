package webpush_test

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lsariol/plop/internal/webpush"
	"github.com/lsariol/plop/internal/webpush/webpushtest"
)

const endpoint = "https://fcm.googleapis.com/fcm/send/secret-part?x=1"

var clock = time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)

func newSender(t *testing.T) (*webpush.Sender, *webpushtest.Service) {
	t.Helper()
	sender, err := webpush.New("a secret used only in this test, 1", "https://plop.test", func() time.Time { return clock })
	if err != nil {
		t.Fatal(err)
	}
	service := webpushtest.NewService(t)
	service.Catch(sender)
	return sender, service
}

func TestVapidExample(t *testing.T) { // RFC 8292, section 2.4
	c, _, err := webpushtest.CheckAuthorization("vapid t=eyJ0eXAiOiJKV1QiLCJhbGciOiJFUzI1NiJ9.eyJhdWQiOiJodHRwczovL3" +
		"B1c2guZXhhbXBsZS5uZXQiLCJleHAiOjE0NTM1MjM3NjgsInN1YiI6Im1haWx0bzpwdXNoQGV4YW1wbGUuY29tIn0.i3CYb7t4xfxCDquptFOepC9GAu_H" +
		"LGkMlMuCGSK2rpiUfnK9ojFwDXb1JrErtmysazNjjvW2L9OkSSHzvoD1oA, " +
		"k=BA1Hxzyi1RUM1b5wjxsn7nGxAszw2u61m164i3MrAIxHF6YK5h4SDYic-dRuU_RCPCfA5aq9ojSwk5Y2EmClBPs")
	if err != nil || c.Audience != "https://push.example.net" || c.Expires != 1453523768 || c.Subject != "mailto:push@example.com" {
		t.Errorf("the example reads as %+v (%v), so the other tests check nothing", c, err)
	}
}

func TestSend(t *testing.T) {
	sender, service := newSender(t)
	browser := webpushtest.NewBrowser(t)
	message := []byte(`{"v":1}`)
	for range 2 {
		if err := sender.Send(context.Background(), browser.Subscription(endpoint), message, time.Hour+500*time.Millisecond); err != nil {
			t.Fatal(err)
		}
	}
	pushes := service.Pushes()
	if len(pushes) != 2 {
		t.Fatalf("%d pushes arrived, want 2", len(pushes))
	}
	if bytes.Equal(pushes[0].Body[:86], pushes[1].Body[:86]) {
		t.Error("two messages have the same salt and key")
	}
	p := pushes[0]
	if p.Host != "fcm.googleapis.com" || p.Path != "/fcm/send/secret-part?x=1" {
		t.Errorf("sent to %s %s", p.Host, p.Path)
	}
	for header, want := range map[string]string{"TTL": "3600", "Urgency": "high", "Content-Encoding": "aes128gcm"} {
		if got := p.Header.Get(header); got != want {
			t.Errorf("%s = %q, want %q", header, got, want)
		}
	}
	claims, key, err := webpushtest.CheckAuthorization(p.Header.Get("Authorization"))
	if err != nil || !bytes.Equal(key, sender.PublicKey()) || claims.Audience != "https://fcm.googleapis.com" || claims.Subject != "https://plop.test" {
		t.Errorf("signed as %+v (%v)", claims, err)
	}
	if left := time.Unix(claims.Expires, 0).Sub(clock); left <= 0 || left > 24*time.Hour {
		t.Errorf("the token is good for %v, push services allow a day", left)
	}
	if got, err := browser.Open(p.Body); err != nil || !bytes.Equal(got, message) {
		t.Errorf("the browser reads %q (%v)", got, err)
	}
	if _, err := webpushtest.NewBrowser(t).Open(p.Body); err == nil {
		t.Error("another browser can read it")
	}
}

func TestTTLBounds(t *testing.T) {
	sender, service := newSender(t)
	sub := webpushtest.NewBrowser(t).Subscription(endpoint)
	for ttl, want := range map[time.Duration]string{-time.Second: "0", 365 * 24 * time.Hour: "2419200"} {
		if err := sender.Send(context.Background(), sub, nil, ttl); err != nil {
			t.Fatal(err)
		}
		if got := service.Pushes()[0].Header.Get("TTL"); got != want {
			t.Errorf("for %v TTL is %s, want %s", ttl, got, want)
		}
	}
}

func failure(t *testing.T, err error) *webpush.Failure {
	t.Helper()
	var f *webpush.Failure
	if !errors.As(err, &f) {
		t.Fatalf("got %v, want a failure", err)
	}
	if strings.Contains(err.Error(), "secret-part") {
		t.Errorf("the error holds the endpoint: %v", err)
	}
	return f
}

func TestAnswers(t *testing.T) {
	sender, service := newSender(t)
	sub := webpushtest.NewBrowser(t).Subscription(endpoint)
	date := clock.Add(90 * time.Second).Format(http.TimeFormat)
	for _, c := range []struct {
		status      int
		retryAfter  string
		gone, retry bool
		after       time.Duration
	}{
		{404, "", true, false, 0}, {410, "", true, false, 0},
		{429, "120", false, true, 2 * time.Minute}, {503, date, false, true, 90 * time.Second},
		{500, "", false, true, 0}, {502, "soon", false, true, 0}, {503, "-5", false, true, 0},
		{503, clock.Add(-time.Hour).Format(http.TimeFormat), false, true, 0}, {503, "2147483647", false, true, 28 * 24 * time.Hour},
		{400, "", false, false, 0}, {401, "", false, false, 0}, {403, "", false, false, 0}, {413, "", false, false, 0},
	} {
		service.Answer(webpushtest.Status(c.status, c.retryAfter))
		f := failure(t, sender.Send(context.Background(), sub, nil, time.Hour))
		if f.Gone != c.gone || f.Retry != c.retry || f.RetryAfter != c.after {
			t.Errorf("%d %q: %+v", c.status, c.retryAfter, f)
		}
	}
	for _, status := range []int{200, 201, 202, 204} {
		service.Answer(webpushtest.Status(status, ""))
		if err := sender.Send(context.Background(), sub, nil, time.Hour); err != nil {
			t.Errorf("%d: %v", status, err)
		}
	}
}

func TestRedirectsAreNotFollowed(t *testing.T) {
	sender, service := newSender(t)
	for _, status := range []int{301, 302, 303, 307, 308} {
		service.Answer(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, "https://fcm.googleapis.com/elsewhere", status)
		})
		f := failure(t, sender.Send(context.Background(), webpushtest.NewBrowser(t).Subscription(endpoint), nil, time.Hour))
		if n := len(service.Pushes()); n != 1 || f.Gone || f.Retry {
			t.Errorf("%d: %d requests, %+v", status, n, f)
		}
	}
}

func TestLongAnswersAreCutOff(t *testing.T) {
	sender, service := newSender(t)
	service.Answer(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusCreated)
		for {
			if _, err := w.Write(make([]byte, 32<<10)); err != nil {
				return
			}
		}
	})
	start := time.Now()
	if err := sender.Send(context.Background(), webpushtest.NewBrowser(t).Subscription(endpoint), nil, time.Hour); err != nil {
		t.Error(err)
	}
	if took := time.Since(start); took > 2*time.Second {
		t.Errorf("an endless answer held it for %v", took)
	}
}

// Only what surely wasn't accepted is tried again: a second push would wake the device twice.
func TestUnclearOutcomes(t *testing.T) {
	sender, service := newSender(t)
	sub := webpushtest.NewBrowser(t).Subscription(endpoint)
	service.Answer(func(http.ResponseWriter, *http.Request) { panic(http.ErrAbortHandler) })
	if f := failure(t, sender.Send(context.Background(), sub, nil, time.Hour)); f.Retry || !f.Unclear {
		t.Error("a push that may have been accepted would be sent again")
	}

	refusing, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	refusing.Close()
	sender.Client.Transport = &http.Transport{DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
		return new(net.Dialer).DialContext(ctx, network, refusing.Addr().String())
	}}
	if f := failure(t, sender.Send(context.Background(), sub, nil, time.Hour)); !f.Retry {
		t.Error("a push that never left won't be tried again")
	}
}

// mortalConn swallows everything once it's dead, like a connection whose other end is gone without a word.
type mortalConn struct {
	net.Conn
	dead atomic.Bool
}

func (c *mortalConn) Write(p []byte) (int, error) {
	if c.dead.Load() {
		return len(p), nil
	}
	return c.Conn.Write(p)
}

func TestDeadConnectionsAreNotUsedAgain(t *testing.T) {
	sender, service := newSender(t)
	var mu sync.Mutex
	var conns []*mortalConn
	transport := sender.Client.Transport.(*http.Transport)
	dial := transport.DialContext
	transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		conn, err := dial(ctx, network, address)
		if err != nil {
			return nil, err
		}
		c := &mortalConn{Conn: conn}
		mu.Lock()
		defer mu.Unlock()
		conns = append(conns, c)
		return c, nil
	}
	die := func() {
		mu.Lock()
		defer mu.Unlock()
		for _, c := range conns {
			c.dead.Store(true)
		}
	}
	sub := webpushtest.NewBrowser(t).Subscription(endpoint)
	send := func(when string) {
		t.Helper()
		if err := sender.Send(context.Background(), sub, nil, time.Hour); err != nil {
			t.Fatalf("%s: %v", when, err)
		}
	}
	send("at first")
	die()
	send("after the connection died")

	// It may also die with a push under way, which the next one mustn't join.
	started, finish := make(chan struct{}), make(chan struct{})
	service.Answer(func(http.ResponseWriter, *http.Request) {
		close(started)
		<-finish
	})
	ctx, cancel := context.WithCancel(context.Background())
	var first sync.WaitGroup
	first.Go(func() { sender.Send(ctx, sub, nil, time.Hour) })
	<-started
	service.Answer(nil)
	die()
	send("beside one that hangs")
	cancel()
	close(finish)
	first.Wait()
}

// The real client checks the push service's certificate, and gives up on one that doesn't answer.
func TestRealClient(t *testing.T) {
	sender, err := webpush.New("any", "https://plop.test", time.Now)
	if err != nil {
		t.Fatal(err)
	}
	if limit := sender.Client.Timeout; limit <= 0 || limit > 8*time.Second {
		t.Errorf("a push may take %v", limit)
	}
	impostor := httptest.NewUnstartedServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("an impostor got a push") }))
	impostor.Config.ErrorLog = log.New(io.Discard, "", 0)
	impostor.StartTLS()
	defer impostor.Close()
	transport := sender.Client.Transport.(*http.Transport)
	if transport.Proxy != nil {
		t.Error("a proxy could be put in between")
	}
	transport.DialContext = func(ctx context.Context, network, _ string) (net.Conn, error) {
		return new(net.Dialer).DialContext(ctx, network, impostor.Listener.Addr().String())
	}
	if f := failure(t, sender.Send(context.Background(), webpushtest.NewBrowser(t).Subscription(endpoint), nil, time.Hour)); !f.Retry {
		t.Error("nothing was sent, so it can be tried again")
	}

	silent, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer silent.Close()
	go func() {
		for {
			conn, err := silent.Accept()
			if err != nil {
				return
			}
			go io.Copy(io.Discard, conn)
		}
	}()
	transport.DialContext = func(ctx context.Context, network, _ string) (net.Conn, error) {
		return new(net.Dialer).DialContext(ctx, network, silent.Addr().String())
	}
	start := time.Now()
	failure(t, sender.Send(context.Background(), webpushtest.NewBrowser(t).Subscription(endpoint), nil, time.Hour))
	if took := time.Since(start); took > 8*time.Second {
		t.Errorf("a silent push service held it for %v", took)
	}
}

// The address was checked when it was saved, and is again before it's called.
func TestSendChecksTheAddress(t *testing.T) {
	sender, service := newSender(t)
	f := failure(t, sender.Send(context.Background(), webpushtest.NewBrowser(t).Subscription("https://evil.test/secret-part"), nil, time.Hour))
	if n := len(service.Pushes()); n != 0 || f.Retry || f.Gone {
		t.Errorf("%d requests, %+v", n, f)
	}
}

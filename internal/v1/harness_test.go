package v1_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/lsariol/plop/internal/api"
	"github.com/lsariol/plop/internal/auth"
	"github.com/lsariol/plop/internal/config"
	"github.com/lsariol/plop/internal/notify"
	"github.com/lsariol/plop/internal/protocol"
	"github.com/lsariol/plop/internal/sse"
	"github.com/lsariol/plop/internal/store"
	"github.com/lsariol/plop/internal/testutil"
	v1 "github.com/lsariol/plop/internal/v1"
	"github.com/lsariol/plop/internal/v1/storage"
)

const (
	origin   = "https://plop.test"
	password = "correct horse"
)

// server runs both versions of the API on a database, payload folder and clock of its own.
type server struct {
	*httptest.Server
	t       *testing.T
	pool    *pgxpool.Pool
	users   *store.Store
	storage *storage.Store
	v1      *v1.Server
	dir     string
	ahead   atomic.Int64 // how far the test moved the clock
	people  atomic.Int64
}

func (s *server) now() time.Time          { return time.Now().Add(time.Duration(s.ahead.Load())) }
func (s *server) advance(d time.Duration) { s.ahead.Add(int64(d)) }

func newServer(t *testing.T, change ...func(*v1.Config)) *server {
	t.Helper()
	t.Parallel()
	s := &server{t: t, pool: testutil.NewDatabase(t), dir: t.TempDir()}
	log := slog.New(slog.DiscardHandler)
	s.users = store.New(s.pool, s.dir, log)
	s.storage = storage.New(s.pool, s.dir, s.now, log)
	hub, sseHub := notify.NewHub(log), sse.NewHub()
	cfg := v1.Config{
		Users: s.users, Storage: s.storage, Version: "test", PublicOrigin: origin, TrustedProxy: true,
		Now: s.now, Heartbeat: 30 * time.Second, Oldest: v1.OldestClients, Log: log,
		UserSignedOut: sseHub.CloseUser,
		UserRemoved:   func(u string) { hub.CloseUser(u); sseHub.CloseUser(u) },
	}
	for _, f := range change {
		f(&cfg)
	}
	s.v1 = v1.New(cfg)

	oldCfg := config.Config{PayloadDir: s.dir, MaxUploadBytes: 5 << 20, PayloadTTL: time.Hour, PublicOrigin: origin, TrustedProxy: true}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	mux := http.NewServeMux()
	api.RegisterRoutes(mux, api.New(s.pool, hub, sseHub, s.users, s.storage.SignOutEverywhere, oldCfg, log), ctx,
		func(next http.Handler) http.Handler { return auth.RequireSession(s.users, log, next) },
		func(next http.Handler) http.Handler { return auth.RequireDesktopToken(s.users, log, next) },
	)
	mux.Handle("/api/v1/", s.v1)
	s.Server = httptest.NewServer(api.Middleware(origin, log, mux))
	t.Cleanup(func() {
		closing, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		s.v1.CloseEvents(closing)
		s.Close()
	})
	return s
}

func (s *server) exec(sql string, args ...any) {
	s.t.Helper()
	if _, err := s.pool.Exec(context.Background(), sql, args...); err != nil {
		s.t.Fatalf("%s: %v", sql, err)
	}
}

// chunkFiles lists the files on disk below v1's folder.
func (s *server) chunkFiles() []string {
	var files []string
	filepath.WalkDir(filepath.Join(s.dir, "v1"), func(path string, d os.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			files = append(files, filepath.Base(path))
		}
		return nil
	})
	slices.Sort(files)
	return files
}

// client makes requests as one installation: with a token, a cookie, or nothing yet.
type client struct {
	s      *server
	t      *testing.T
	ip     string
	token  string
	cookie *http.Cookie
	header http.Header
}

func (s *server) client() *client {
	n := s.people.Add(1)
	return &client{s: s, t: s.t, ip: fmt.Sprintf("192.0.2.%d", n), header: http.Header{"Plop-Client": {"desktop/0.1.0"}}}
}

// reply is an answer, read to its end.
type reply struct {
	t      *testing.T
	what   string
	status int
	header http.Header
	body   []byte
}

func (c *client) request(method, path string, body io.Reader) *http.Request {
	c.t.Helper()
	req, err := http.NewRequest(method, c.s.URL+"/api/v1"+path, body)
	if err != nil {
		c.t.Fatal(err)
	}
	for k, v := range c.header {
		req.Header[k] = v
	}
	req.Header.Set("CF-Connecting-IP", c.ip)
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}
	if c.cookie != nil {
		req.AddCookie(c.cookie)
	}
	return req
}

func (c *client) send(req *http.Request) *reply {
	c.t.Helper()
	resp, err := c.s.Client().Do(req)
	if err != nil {
		c.t.Fatalf("%s %s: %v", req.Method, req.URL.Path, err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		c.t.Fatalf("%s %s: read the answer: %v", req.Method, req.URL.Path, err)
	}
	for _, cookie := range resp.Cookies() {
		if cookie.Name == "plop_session" {
			c.cookie = cookie
		}
	}
	return &reply{t: c.t, what: req.Method + " " + req.URL.Path, status: resp.StatusCode, header: resp.Header, body: body}
}

// do sends a JSON request; body may be nil.
func (c *client) do(method, path string, body any) *reply {
	c.t.Helper()
	var r io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			c.t.Fatal(err)
		}
		r = bytes.NewReader(raw)
	}
	return c.send(c.request(method, path, r))
}

// ok checks the status and reads the answer into out, unless that's nil.
func (r *reply) ok(status int, out any) *reply {
	r.t.Helper()
	if r.status != status {
		r.t.Fatalf("%s = %d %s, want %d", r.what, r.status, r.body, status)
	}
	if out != nil {
		if err := json.Unmarshal(r.body, out); err != nil {
			r.t.Fatalf("%s: %v in %s", r.what, err, r.body)
		}
	}
	return r
}

// refused checks the status and error code.
func (r *reply) refused(status int, code string) *reply {
	r.t.Helper()
	var body struct {
		Error struct{ Code, Message string }
	}
	if err := json.Unmarshal(r.body, &body); err != nil || r.status != status || body.Error.Code != code || body.Error.Message == "" {
		r.t.Fatalf("%s = %d %s, want %d %s", r.what, r.status, r.body, status, code)
	}
	return r
}

type object = map[string]any

// device is a test client's device: its keys, and its session once it has registered.
type device struct {
	*client
	*protocol.Identity
	id         protocol.ID
	username   string
	account    protocol.ID
	statements map[string]protocol.Statement // every one it has seen, so none can be hidden later
}

func (s *server) newDevice() *device {
	s.t.Helper()
	keys, err := protocol.NewIdentity()
	if err != nil {
		s.t.Fatal(err)
	}
	return &device{client: s.client(), Identity: keys, id: keys.DeviceID(), statements: map[string]protocol.Statement{}}
}

// user makes an account name with the usual password.
func (s *server) user() string {
	s.t.Helper()
	name := fmt.Sprintf("user%d", s.people.Add(1))
	if err := s.users.CreateUser(context.Background(), name, password); err != nil {
		s.t.Fatal(err)
	}
	return name
}

// signedIn takes the session from a sign-in's answer.
func (d *device) signedIn(r *reply) {
	d.t.Helper()
	var answer struct{ Username, Token string }
	r.ok(r.status, &answer)
	if r.status >= 300 {
		d.t.Fatalf("%s = %d %s", r.what, r.status, r.body)
	}
	d.username, d.token = answer.Username, answer.Token
}

func (d *device) login(username string) {
	d.t.Helper()
	d.signedIn(d.do("POST", "/auth/login", object{"username": username, "password": password, "transport": "bearer"}))
}

// registration answers a fresh challenge with the device's keys.
func (d *device) registration() object {
	d.t.Helper()
	var c struct {
		Challenge protocol.Bytes
		AccountID protocol.ID `json:"account_id"`
	}
	d.do("POST", "/auth/challenge", nil).ok(200, &c)
	d.account = c.AccountID
	k := d.Statement(d.account)
	return object{
		"kind": "desktop", "platform": "windows", "name": "Desk", "capabilities": object{"protocol": 1, "codecs": []string{"stored", "gzip"}},
		"sign_pub": k.SignPub, "enc_pub": k.EncPub, "key_no": k.KeyNo, "key_sig": k.Sig,
		"challenge": c.Challenge, "proof": d.ProveRegistration(d.account, c.Challenge),
	}
}

type registered struct {
	Device storage.Device
	Token  string
}

// register adds or returns the device and returns its state.
func (d *device) register(extra object) string {
	d.t.Helper()
	body := d.registration()
	for k, v := range extra {
		body[k] = v
	}
	var done registered
	d.do("POST", "/devices", body).ok(200, &done)
	if done.Token != "" {
		d.token = done.Token
	}
	if done.Device.ID != d.id {
		d.t.Fatalf("registered as %s, want %s", done.Device.ID, d.id)
	}
	return done.Device.State
}

func (s *server) firstDevice(username string) *device {
	s.t.Helper()
	d := s.newDevice()
	d.login(username)
	if state := d.register(nil); state != "trusted" {
		s.t.Fatalf("the first device is %s, want trusted", state)
	}
	return d
}

// waitingDevice signs in with the password only.
func (s *server) waitingDevice(username string) *device {
	s.t.Helper()
	d := s.newDevice()
	d.login(username)
	if state := d.register(nil); state != "pending" {
		s.t.Fatalf("a device with only the password is %s, want pending", state)
	}
	return d
}

type deviceList struct {
	Devices    []storage.Device
	Statements []protocol.Statement
}

func (d *device) list() deviceList {
	d.t.Helper()
	var list deviceList
	d.do("GET", "/devices", nil).ok(200, &list)
	for _, st := range list.Statements {
		d.statements[string(st.Kind)+st.By.String()+st.Subject.String()] = st
	}
	return list
}

// find returns another device as the server describes it, after checking its keys.
func (d *device) find(id protocol.ID) storage.Device {
	d.t.Helper()
	for _, other := range d.list().Devices {
		if other.ID == id {
			if err := other.Verify(d.account, id); err != nil {
				d.t.Fatalf("keys of %s: %v", id, err)
			}
			return other
		}
	}
	d.t.Fatalf("device %s isn't listed", id)
	return storage.Device{}
}

// trusts works out for itself whether it trusts another device.
func (d *device) trusts(id protocol.ID) bool {
	d.t.Helper()
	d.list()
	var all []protocol.Statement
	for _, st := range d.statements {
		all = append(all, st)
	}
	return protocol.Trusted(d.account, d.id, all)[id]
}

func (d *device) state(kind protocol.StatementKind, subject protocol.ID) protocol.Statement {
	return d.State(kind, d.account, subject, uint64(d.s.now().Unix()))
}

func (d *device) revoke(subject protocol.ID) {
	d.t.Helper()
	d.do("POST", "/devices/statements", object{"statements": []protocol.Statement{d.state(protocol.Revocation, subject)}}).ok(204, nil)
}

func messages(id protocol.ID) string { return "/pairings/requests/" + id.String() + "/messages" }

// qr is a pairing's code as the showing device knows it.
type qr struct {
	pairing protocol.ID
	secret  protocol.PairingSecret
	code    string
}

func (d *device) showQR() qr {
	d.t.Helper()
	q := qr{pairing: protocol.NewID(), secret: protocol.NewPairingSecret()}
	var answer struct{ Code string }
	d.do("POST", "/pairings", object{"pairing_id": q.pairing, "join_token_hash": sha(q.secret.JoinToken(q.pairing))}).ok(201, &answer)
	q.code = answer.Code
	return q
}

func (d *device) join(q qr) *reply {
	d.t.Helper()
	return d.do("POST", "/auth/join", object{"pairing_id": q.pairing, "join_token": q.secret.JoinToken(q.pairing), "transport": "bearer"})
}

// scan is the new device's side of the QR code, up to its message to a.
func (d *device) scan(a *device, q qr) {
	d.t.Helper()
	d.signedIn(d.join(q))
	if state := d.register(nil); state != "pending" {
		d.t.Fatalf("after scanning, the device is %s, want pending", state)
	}
	d.find(a.id) // checks a's keys belong to the ID in the QR code
	mac := q.secret.MAC(d.account, q.pairing, a.id, d.id)
	d.do("POST", messages(d.id), object{"step": "qr", "pairing_id": q.pairing, "mac": mac, "approval": d.state(protocol.Approval, a.id)}).ok(204, nil)
}

type step struct {
	Step      string
	From      protocol.ID
	PairingID protocol.ID `json:"pairing_id"`
	MAC       protocol.Bytes
	Commit    protocol.Bytes
	Nonce     protocol.Bytes
	Approval  *protocol.Statement
}

func (d *device) steps(id protocol.ID) []step {
	d.t.Helper()
	var list struct{ Messages []step }
	d.do("GET", messages(id), nil).ok(200, &list)
	return list.Messages
}

// addByQR adds a second device to a's account with a QR code.
func (s *server) addByQR(a *device) *device {
	s.t.Helper()
	b := s.newDevice()
	q := a.showQR()
	b.scan(a, q)
	got := a.steps(b.id)
	if len(got) != 1 || !q.secret.VerifyMAC(a.account, q.pairing, a.id, b.id, got[0].MAC) {
		s.t.Fatalf("the scan's proof doesn't fit: %+v", got)
	}
	a.do("POST", messages(b.id), object{"step": "approve", "approval": a.state(protocol.Approval, b.id)}).ok(204, nil)
	if state := b.find(b.id).State; state != "trusted" {
		s.t.Fatalf("after both approvals the device is %s, want trusted", state)
	}
	return b
}

// pair returns two trusted devices of one new account.
func (s *server) pair() (a, b *device) {
	s.t.Helper()
	a = s.firstDevice(s.user())
	return a, s.addByQR(a)
}

// events is a device's event connection.
type events struct {
	t        *testing.T
	ws       *websocket.Conn
	messages chan object
	closed   chan int // the close code
}

func (d *device) connect() *events {
	d.t.Helper()
	e := d.dial(http.Header{"Authorization": {"Bearer " + d.token}, "Plop-Client": {"desktop/0.1.0"}}, "")
	if hello := e.next(); hello["type"] != "hello" || hello["server_version"] != "test" || hello["heartbeat_seconds"] == nil {
		d.t.Fatalf("the first event is %v, want hello", hello)
	}
	return e
}

func (c *client) dial(header http.Header, query string, protocols ...string) *events {
	c.t.Helper()
	u, _ := url.Parse(c.s.URL)
	dialer := websocket.Dialer{Subprotocols: protocols}
	ws, resp, err := dialer.Dial("ws://"+u.Host+"/api/v1/events"+query, header)
	if err != nil {
		status := 0
		if resp != nil {
			status = resp.StatusCode
		}
		c.t.Fatalf("connect events: %v (%d)", err, status)
	}
	e := &events{t: c.t, ws: ws, messages: make(chan object, 1000), closed: make(chan int, 1)}
	c.t.Cleanup(func() { ws.Close() })
	go func() {
		defer close(e.messages)
		for {
			var m object
			if err := ws.ReadJSON(&m); err != nil {
				code := 0
				if closed, ok := err.(*websocket.CloseError); ok {
					code = closed.Code
				}
				e.closed <- code
				return
			}
			e.messages <- m
		}
	}()
	return e
}

const patience = 10 * time.Second

// next returns the next event, whatever it is.
func (e *events) next() object {
	e.t.Helper()
	select {
	case m, ok := <-e.messages:
		if !ok {
			e.t.Fatal("the event connection closed")
		}
		return m
	case <-time.After(patience):
		e.t.Fatal("no event came")
	}
	return nil
}

// wait skips to the next event of a type whose fields match.
func (e *events) wait(kind string, fields object) object {
	e.t.Helper()
	for {
		m := e.next()
		matches := m["type"] == kind
		for k, v := range fields {
			matches = matches && fmt.Sprint(m[k]) == fmt.Sprint(v)
		}
		if matches {
			return m
		}
	}
}

func (e *events) closesWith(code int) {
	e.t.Helper()
	select {
	case got := <-e.closed:
		if got != code {
			e.t.Fatalf("closed with %d, want %d", got, code)
		}
	case <-time.After(patience):
		e.t.Fatalf("the connection stayed open, want close code %d", code)
	}
}

// newTextLog returns a logger writing everything to b, and the lock to read it under.
func newTextLog(b *strings.Builder) (*slog.Logger, *sync.Mutex) {
	mu := &sync.Mutex{}
	return slog.New(slog.NewTextHandler(lockedWriter{mu, b}, &slog.HandlerOptions{Level: slog.LevelDebug})), mu
}

type lockedWriter struct {
	mu *sync.Mutex
	b  *strings.Builder
}

func (w lockedWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.b.Write(p)
}

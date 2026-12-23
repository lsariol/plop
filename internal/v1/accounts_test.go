package v1_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/lsariol/plop/internal/protocol"
	"github.com/lsariol/plop/internal/v1/storage"
)

func (s *server) invite() string {
	s.t.Helper()
	code, expires, err := s.storage.CreateInvite(context.Background())
	if err != nil || !expires.After(s.now()) {
		s.t.Fatalf("invite until %v: %v", expires, err)
	}
	return code
}

func TestInvites(t *testing.T) {
	s := newServer(t)
	taken := s.user()
	code := s.invite()
	body := object{"invite": code, "username": taken, "password": password, "transport": "bearer"}
	register := func(change object) *reply {
		t.Helper()
		for k, v := range change {
			body[k] = v
		}
		return s.client().do("POST", "/auth/register", body)
	}
	register(object{"password": "short"}).refused(400, "invalid_request")
	register(object{"password": password, "username": "Not A Name"}).refused(400, "invalid_request")
	register(object{"username": taken}).refused(409, "conflict")
	register(object{"username": "newcomer", "invite": "2222-2222-2222-2222"}).refused(400, "invalid_code")

	d := s.newDevice()
	d.signedIn(register(object{"invite": strings.ToLower(code)}).ok(201, nil))
	if state := d.register(nil); state != "trusted" {
		t.Errorf("a new account's device is %s, want trusted", state)
	}
	register(object{"username": "second"}).refused(400, "invalid_code")
	late := s.invite()
	s.advance(8 * 24 * time.Hour)
	register(object{"username": "second", "invite": late}).refused(400, "invalid_code")

	var kept int
	if err := s.pool.QueryRow(context.Background(), `SELECT count(*) FROM invites WHERE position($1 IN encode(code_hash, 'escape')) > 0`, late).Scan(&kept); err != nil || kept != 0 {
		t.Errorf("the invite itself is in the database (%v)", err)
	}
}

func (s *server) reset(username string) (code string) {
	s.t.Helper()
	code, expires, err := s.storage.ResetAccount(context.Background(), username)
	if err != nil || !expires.After(s.now()) {
		s.t.Fatalf("reset with a code until %v: %v", expires, err)
	}
	return code
}

func (c *client) logIn(username, password string) *reply {
	c.t.Helper()
	return c.do("POST", "/auth/login", object{"username": username, "password": password, "transport": "bearer"})
}

func (c *client) useCode(username, code, password string) *reply {
	c.t.Helper()
	return c.do("POST", "/auth/reset", object{"username": username, "code": code, "password": password, "transport": "bearer"})
}

const newPassword = "another password"

func TestResettingAnAccount(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	o := a.seal(b, someFiles()).open()
	o.put(0).ok(204, nil)
	pairing := a.showQR()
	name := a.username
	code := s.reset(name)
	for _, d := range []*device{a, b} {
		d.do("GET", "/devices", nil).refused(401, "signed_out")
	}
	s.v1.Cleanup(context.Background())
	if files := s.chunkFiles(); len(files) != 0 {
		t.Errorf("content left after a reset: %v", files)
	}
	s.newDevice().join(pairing).refused(400, "invalid_code")

	// No password works now, the empty one included.
	for _, p := range []string{password, "", newPassword} {
		s.client().logIn(name, p).refused(403, "forbidden")
	}

	// Everything wrong with a code looks the same.
	wrong := s.client().useCode(name, "2222-2222-2222-2222", newPassword).refused(400, "invalid_code")
	for _, r := range []*reply{
		s.client().useCode("nobody", code, newPassword), s.client().useCode(name, "", newPassword),
		s.client().useCode(name+"\x00", code, newPassword), s.client().useCode(s.user(), code, newPassword),
	} {
		if r.refused(400, "invalid_code"); !bytes.Equal(r.body, wrong.body) {
			t.Errorf("one refusal says %s, another %s", r.body, wrong.body)
		}
	}
	s.client().useCode(name, code, "short").refused(400, "invalid_request")

	d := s.newDevice()
	d.signedIn(d.useCode(name, strings.ToLower(code), newPassword).ok(200, nil))
	s.client().useCode(name, code, "a third password").refused(400, "invalid_code")
	s.client().logIn(name, password).refused(403, "forbidden")

	// Its answer lost, the next sign-in is an ordinary one, and the device it registers is the first.
	d.signedIn(d.logIn(name, newPassword).ok(200, nil))
	if state := d.register(nil); state != "trusted" {
		t.Fatalf("the first device after a reset is %s, want trusted", state)
	}
	if l := d.list(); len(l.Devices) != 1 || len(l.Statements) != 0 {
		t.Errorf("after a reset there are %d devices and %d statements", len(l.Devices), len(l.Statements))
	}
	account := d.accountInfo()
	if account.PasswordChangedAt == nil || account.PasswordChangedBy != nil || account.ID != a.account {
		t.Errorf("after a reset, GET /account = %+v", account)
	}
	e := s.newDevice()
	e.signedIn(e.logIn(name, newPassword).ok(200, nil))
	if state := e.register(nil); state != "pending" {
		t.Errorf("the second device after a reset is %s, want pending", state)
	}

	late := s.reset(name)
	s.advance(24 * time.Hour)
	s.client().useCode(name, late, newPassword).refused(400, "invalid_code")
	replaced := s.reset(name)
	latest := s.reset(name)
	s.client().useCode(name, replaced, newPassword).refused(400, "invalid_code")
	s.client().useCode(name, latest, newPassword).ok(200, nil)

	var refused *storage.Refusal
	if _, _, err := s.storage.ResetAccount(context.Background(), "nobody"); !errors.As(err, &refused) || refused.Code != storage.NotFound {
		t.Errorf("resetting nobody: %v", err)
	}
}

// Checking a password takes a while; what it allowed ends if the account is reset meanwhile.
func TestResetWhileAPasswordIsChecked(t *testing.T) {
	s := newServer(t)
	ctx := context.Background()
	name := s.user()
	hash, err := s.users.CheckPassword(ctx, name, password)
	if err != nil || hash == "" {
		t.Fatalf("the password wasn't accepted: %v", err)
	}
	s.reset(name)
	if _, err := s.storage.SignIn(ctx, name, hash, false); err == nil {
		t.Error("the sign-in went through")
	}
	if hash, err := s.users.CheckPassword(ctx, name, ""); err != nil || hash != "" {
		t.Errorf("an empty password was accepted (%v)", err)
	}
}

// browser makes a client that keeps its session in a cookie, as the web app does.
func (s *server) browser(username string) *device {
	s.t.Helper()
	d := s.newDevice()
	d.header = http.Header{"Plop-Client": {"web/0.5.0"}, "Origin": {origin}, "Sec-Fetch-Site": {"same-origin"}}
	r := d.do("POST", "/auth/login", object{"username": username, "password": password, "transport": "cookie"}).ok(200, nil)
	if bytes.Contains(r.body, []byte("token")) {
		s.t.Errorf("a cookie sign-in shows its token: %s", r.body)
	}
	if d.cookie == nil || !d.cookie.HttpOnly || d.cookie.SameSite != http.SameSiteLaxMode || d.cookie.Path != "/api/v1" {
		s.t.Fatalf("the session cookie is %+v", d.cookie)
	}
	return d
}

func TestBrowsersMustBeOnTheSameSite(t *testing.T) {
	s := newServer(t)
	name := s.user()
	d := s.browser(name)
	if state := d.register(nil); state != "trusted" {
		t.Fatalf("the browser is %s", state)
	}
	d.do("GET", "/devices", nil).ok(200, nil)

	evil := *d.client
	evil.header = http.Header{"Plop-Client": {"web/0.5.0"}, "Origin": {"https://evil.test"}, "Sec-Fetch-Site": {"cross-site"}}
	evil.do("POST", "/pairings", object{"pairing_id": protocol.NewID(), "join_token_hash": sha(nil)}).refused(403, "cross_origin")
	evil.do("POST", "/auth/login", object{"username": name, "password": password, "transport": "cookie"}).refused(403, "cross_origin")
	u := "ws" + strings.TrimPrefix(s.URL, "http") + "/api/v1/events?client=web/0.5.0"
	_, resp, err := websocket.DefaultDialer.Dial(u, http.Header{"Origin": {"https://evil.test"}, "Cookie": {d.cookie.Name + "=" + d.cookie.Value}})
	if err == nil || resp.StatusCode != 403 {
		t.Errorf("another site opened the event connection: %v", err)
	}
	d.dial(http.Header{"Origin": {origin}, "Cookie": {d.cookie.Name + "=" + d.cookie.Value}}, "?client=web/0.5.0").wait("hello", nil)

	// A token isn't sent by itself, so an extension may use it from its own origin.
	extension := s.newDevice()
	extension.header = http.Header{"Plop-Client": {"extension/0.1.0"}, "Origin": {"chrome-extension://abc"}, "Sec-Fetch-Site": {"cross-site"}}
	extension.login(name)
	extension.register(object{"kind": "extension"})
	extension.do("GET", "/devices", nil).ok(200, nil)

	// The cookie's token isn't a bearer token.
	bearer := s.newDevice()
	bearer.token = d.cookie.Value
	bearer.do("GET", "/devices", nil).refused(401, "signed_out")

	d.do("POST", "/auth/logout", nil).ok(204, nil)
	if d.cookie.MaxAge >= 0 {
		t.Error("signing out left the cookie")
	}
}

func (d *device) accountInfo() (a storage.Account) {
	d.t.Helper()
	d.do("GET", "/account", nil).ok(200, &a)
	return a
}

func TestChangingThePassword(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	name := a.username
	if account := a.accountInfo(); account.PasswordChangedAt != nil || account.PasswordChangedBy != nil {
		t.Errorf("before any change, GET /account = %+v", account)
	}
	web := s.browser(name)
	web.register(nil)
	compare(t, a, web)
	a.approve(web.id, web.id).ok(204, nil)
	web.approve(web.id, a.id).ok(204, nil)
	waiting := s.waitingDevice(name)
	signIn := s.newDevice()
	signIn.login(name)
	onA, onB, onWaiting := a.connect(), b.connect(), waiting.connect()

	waiting.do("PUT", "/auth/password", object{"new": newPassword}).refused(403, "not_trusted")
	signIn.do("PUT", "/auth/password", object{"new": newPassword}).refused(403, "not_trusted")
	s.client().do("PUT", "/auth/password", object{"new": newPassword}).refused(401, "signed_out")
	a.do("PUT", "/auth/password", object{"new": "short"}).refused(400, "invalid_request")
	a.do("PUT", "/auth/password", object{"new": newPassword}).ok(204, nil)

	onA.wait("account", nil)
	onB.wait("account", nil)
	onWaiting.closesWith(4002)
	for _, d := range []*device{a, b, web} {
		account := d.accountInfo()
		if account.PasswordChangedBy == nil || *account.PasswordChangedBy != a.id || account.PasswordChangedAt == nil {
			t.Errorf("GET /account = %+v, want the change by %s", account, a.id)
		}
	}
	waiting.do("GET", "/devices", nil).refused(401, "signed_out")
	signIn.do("POST", "/auth/challenge", nil).refused(401, "signed_out")
	s.client().logIn(name, password).refused(403, "forbidden")
	s.client().logIn(name, newPassword).ok(200, nil)
}

func TestDeletingAnAccount(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	o := a.seal(b, someFiles()).open()
	o.put(0).ok(204, nil)
	bystander, friend := s.pair()
	kept := bystander.seal(friend, someFiles()).open()
	kept.put(0).ok(204, nil)
	onB := b.connect()

	a.do("DELETE", "/account", object{"password": "wrong one"}).refused(403, "forbidden")
	a.do("DELETE", "/account", object{"password": password}).ok(204, nil)
	onB.closesWith(4002)
	b.do("GET", "/devices", nil).refused(401, "signed_out")
	if files := s.chunkFiles(); len(files) != 1 {
		t.Errorf("files left: %v, want only the other account's", files)
	}
	kept.put(1).ok(204, nil)
}

func TestSignInLimits(t *testing.T) {
	s := newServer(t)
	name := s.user()
	c := s.client()
	try := func(path string, body object, allowed int) {
		t.Helper()
		for range allowed {
			if r := c.do("POST", path, body); r.status == 429 {
				t.Fatalf("%s was limited too early", path)
			}
		}
		if r := c.do("POST", path, body).refused(429, "rate_limited"); r.header.Get("Retry-After") == "" {
			t.Errorf("%s: no Retry-After", path)
		}
	}
	login := object{"username": name, "password": "wrong one", "transport": "bearer"}
	try("/auth/login", login, 5)
	c.useCode(name, "2222-2222-2222-2222", newPassword).refused(429, "rate_limited") // the same allowance
	try("/auth/register", object{"transport": "bearer"}, 3)
	try("/auth/join", object{"transport": "bearer"}, 10)
	s.client().do("POST", "/auth/login", login).refused(403, "forbidden") // another address
	s.advance(time.Minute)
	c.do("POST", "/auth/login", login).refused(403, "forbidden")
}

// One customer has a whole /64 of IPv6 addresses.
func TestSignInLimitOverIPv6(t *testing.T) {
	s := newServer(t)
	login := object{"username": s.user(), "password": "wrong one", "transport": "bearer"}
	from := func(ip string) *reply {
		c := s.client()
		c.ip = ip
		return c.do("POST", "/auth/login", login)
	}
	for i := range 5 {
		from(fmt.Sprintf("2001:db8:1:2::%x", i+1)).refused(403, "forbidden")
	}
	from("2001:db8:1:2:ffff::1").refused(429, "rate_limited")
	from("2001:db8:1:3::1").refused(403, "forbidden")
}

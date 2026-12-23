package v1_test

import (
	"bytes"
	"context"
	"sync"
	"testing"

	"github.com/lsariol/plop/internal/protocol"
)

func (d *device) setDefault(of, to any) *reply {
	d.t.Helper()
	if of == nil {
		return d.do("PATCH", "/account", object{"default_destination": to})
	}
	return d.do("PATCH", "/devices/"+of.(protocol.ID).String(), object{"default_destination": to})
}

// defaults reads both answers that hold a default, as text: an ID, "null", or "missing".
func (d *device) defaults() (own, account string) {
	d.t.Helper()
	text := func(o object) string {
		switch v, ok := o["default_destination"]; {
		case !ok:
			return "missing"
		case v == nil:
			return "null"
		default:
			return v.(string)
		}
	}
	var list struct{ Devices []object }
	d.do("GET", "/devices", nil).ok(200, &list)
	for _, o := range list.Devices {
		if o["id"] == d.id.String() {
			own = text(o)
		}
	}
	var info object
	d.do("GET", "/account", nil).ok(200, &info)
	return own, text(info)
}

func (d *device) wantDefaults(own, account string) {
	d.t.Helper()
	if gotOwn, gotAccount := d.defaults(); gotOwn != own || gotAccount != account {
		d.t.Errorf("the defaults are %s and %s, want %s and %s", gotOwn, gotAccount, own, account)
	}
}

func TestDefaultDestinations(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	c := s.addByQR(a)
	onB := b.connect()
	a.wantDefaults("null", "null")

	var changed object
	a.setDefault(a.id, b.id).ok(200, &changed)
	if changed["id"] != a.id.String() || changed["default_destination"] != b.id.String() || changed["name"] != "Desk" {
		t.Errorf("PATCH /devices answers %v", changed)
	}
	if m := onB.next(); m["type"] != "devices" {
		t.Errorf("b heard %v, want devices", m)
	}
	a.setDefault(nil, c.id).ok(200, &changed)
	if changed["id"] != a.account.String() || changed["default_destination"] != c.id.String() || changed["policy"] == nil {
		t.Errorf("PATCH /account answers %v", changed)
	}
	if m := onB.next(); m["type"] != "account" {
		t.Errorf("b heard %v, want account", m)
	}
	a.wantDefaults(b.id.String(), c.id.String())

	// A field left out stays; any device can set another's; the account's may be the caller itself.
	path := "/devices/" + a.id.String()
	b.do("PATCH", path, object{"name": "Phone"}).ok(200, nil)
	b.do("PATCH", path, object{}).ok(200, nil)
	b.do("PATCH", path, object{"color": "blue"}).ok(200, nil)
	a.wantDefaults(b.id.String(), c.id.String())
	b.do("PATCH", path, object{"name": "Laptop", "default_destination": c.id}).ok(200, nil)
	if d := a.find(a.id); d.Name != "Laptop" || d.DefaultDestination == nil || *d.DefaultDestination != c.id {
		t.Errorf("after changing both: %q to %v", d.Name, d.DefaultDestination)
	}
	b.setDefault(a.id, nil).ok(200, nil)
	if d := a.find(a.id); d.Name != "Laptop" || d.DefaultDestination != nil {
		t.Errorf("after clearing: %q to %v", d.Name, d.DefaultDestination)
	}
	a.setDefault(nil, a.id).ok(200, nil)
	a.setDefault(nil, nil).ok(200, nil)
	a.wantDefaults("null", "null")
}

func TestRefusedDefaultDestinations(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	gone := s.addByQR(a)
	a.revoke(gone.id)
	left := s.addByQR(a)
	left.revoke(left.id)
	left.do("DELETE", "/devices/self", nil).ok(204, nil)
	waiting := s.waitingDevice(a.username)
	stranger := s.firstDevice(s.user())
	a.setDefault(a.id, b.id).ok(200, nil)
	a.setDefault(nil, b.id).ok(200, nil)

	for _, of := range []any{a.id, nil} {
		a.setDefault(of, stranger.id).refused(404, "not_found")
		a.setDefault(of, protocol.NewID()).refused(404, "not_found")
		a.setDefault(of, waiting.id).refused(409, "wrong_state")
		a.setDefault(of, gone.id).refused(409, "destination_revoked")
		a.setDefault(of, left.id).refused(409, "destination_revoked")
		for _, bad := range []any{"", "x", a.id.String() + "=", 7, []any{b.id}} {
			a.setDefault(of, bad).refused(400, "invalid_request")
		}
	}
	path := "/devices/" + a.id.String()
	a.setDefault(a.id, a.id).refused(400, "invalid_request")
	a.do("PATCH", "/account", object{}).refused(400, "invalid_request")
	a.do("PATCH", path, object{"name": nil}).refused(400, "invalid_request")
	// Nothing changes unless everything does.
	a.do("PATCH", path, object{"name": "New", "default_destination": stranger.id}).refused(404, "not_found")
	a.do("PATCH", path, object{"name": "", "default_destination": nil}).refused(400, "invalid_request")
	if name := a.find(a.id).Name; name != "Desk" {
		t.Errorf("a refused change renamed the device to %q", name)
	}
	a.wantDefaults(b.id.String(), b.id.String())

	// Another account's devices don't exist.
	stranger.setDefault(a.id, nil).refused(404, "not_found")
	stranger.setDefault(a.id, stranger.id).refused(404, "not_found")
	a.wantDefaults(b.id.String(), b.id.String())
}

func TestRemovedDevicesAreNobodysDefault(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	c := s.addByQR(a)
	onA := a.connect()
	set := func(to *device) {
		t.Helper()
		a.setDefault(a.id, to.id).ok(200, nil)
		c.setDefault(c.id, a.id).ok(200, nil)
		a.setDefault(nil, to.id).ok(200, nil)
		onA.wait("account", nil)
	}

	set(b)
	a.revoke(b.id)
	onA.wait("devices", nil)
	onA.wait("account", nil)
	a.wantDefaults("null", "null")
	c.wantDefaults(a.id.String(), "null") // the others keep theirs

	// Leaving without a revocation, as a client that can't sign any more would.
	d := s.addByQR(a)
	set(d)
	d.do("DELETE", "/devices/self", nil).ok(204, nil)
	onA.wait("account", nil)
	a.wantDefaults("null", "null")

	// One that isn't the account's default goes without an account event.
	e := s.addByQR(a)
	a.setDefault(a.id, e.id).ok(200, nil)
	a.revoke(e.id)
	a.do("PATCH", "/account", object{"default_destination": c.id}).ok(200, nil)
	for m := onA.next(); m["type"] != "account"; m = onA.next() {
	}
	a.wantDefaults("null", c.id.String())
	select {
	case m := <-onA.messages:
		t.Errorf("a second event came: %v", m)
	default:
	}

	s.reset(a.username)
	again := s.newDevice()
	s.exec(`UPDATE users SET password_hash = (SELECT password_hash FROM users WHERE username = $2) WHERE username = $1`, a.username, s.user())
	again.login(a.username)
	again.register(nil)
	again.wantDefaults("null", "null")
}

// v0.5.0 revokes a device without looking at the defaults, so a rollback can leave some that name it.
func TestDefaultsLeftByARollback(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	c := s.addByQR(a)
	a.setDefault(a.id, b.id).ok(200, nil)
	a.setDefault(c.id, a.id).ok(200, nil)
	a.setDefault(nil, b.id).ok(200, nil)
	other, own := s.pair()
	other.setDefault(other.id, own.id).ok(200, nil)
	other.setDefault(nil, own.id).ok(200, nil)

	s.exec(`UPDATE devices SET state = 'revoked' WHERE id = $1`, b.id[:])
	a.wantDefaults(b.id.String(), b.id.String())
	s.v1.Cleanup(context.Background())
	a.wantDefaults("null", "null")
	c.wantDefaults(a.id.String(), "null")
	other.wantDefaults(own.id.String(), own.id.String())
}

// A waiting device sees the one it's pairing with, but not where that one sends.
func TestWaitingDevicesDontSeeDefaults(t *testing.T) {
	s := newServer(t)
	a, c := s.pair()
	a.setDefault(a.id, c.id).ok(200, nil)
	b := s.newDevice()
	b.scan(a, a.showQR())
	if to := b.find(a.id).DefaultDestination; to != nil {
		t.Errorf("a waiting device sees that its peer sends to %s", to)
	}
	if r := b.do("GET", "/devices", nil); bytes.Contains(r.body, []byte(c.id.String())) {
		t.Errorf("a waiting device sees a third one: %s", r.body)
	}
	a.wantDefaults(c.id.String(), "null")
}

// However the two requests fall, a removed device is never left as a default.
func TestDefaultWhileItsDeviceIsRevoked(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	for range 8 {
		c := s.addByQR(a)
		var wg sync.WaitGroup
		wg.Go(func() { a.setDefault(a.id, c.id) })
		wg.Go(func() { b.setDefault(nil, c.id) })
		wg.Go(func() { a.revoke(c.id) })
		wg.Wait()
		a.wantDefaults("null", "null")
	}
}

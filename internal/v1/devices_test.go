package v1_test

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lsariol/plop/internal/protocol"
	v1 "github.com/lsariol/plop/internal/v1"
	"github.com/lsariol/plop/internal/v1/storage"
)

// Two devices that register at the same moment can't both be the first.
func TestOnlyOneFirstDevice(t *testing.T) {
	s := newServer(t)
	name := s.user()
	devices := make([]*device, 5)
	bodies := make([]object, len(devices))
	for i := range devices {
		devices[i] = s.newDevice()
		devices[i].login(name)
		bodies[i] = devices[i].registration()
	}
	states := make([]string, len(devices))
	var wg sync.WaitGroup
	for i, d := range devices {
		wg.Go(func() {
			var done registered
			d.do("POST", "/devices", bodies[i]).ok(200, &done)
			states[i] = done.Device.State
		})
	}
	wg.Wait()
	if got := strings.Count(strings.Join(states, " "), "trusted"); got != 1 {
		t.Errorf("%d devices became the first: %v", got, states)
	}
}

func TestRegisteringAgainAfterALostAnswer(t *testing.T) {
	s := newServer(t)
	d := s.newDevice()
	d.login(s.user())
	signIn := d.token

	d.register(nil)
	lost := d.token
	d.token = signIn // the answer never arrived
	if state := d.register(nil); state != "trusted" {
		t.Fatalf("registering again made the device %s", state)
	}
	kept := d.token

	d.token = lost
	d.do("GET", "/devices", nil).refused(401, "signed_out")
	d.token = signIn
	d.do("POST", "/auth/challenge", nil).ok(200, nil)
	other := s.newDevice()
	other.token = signIn
	other.do("POST", "/devices", other.registration()).refused(409, "conflict")

	d.token = kept
	d.do("GET", "/devices", nil).ok(200, nil)
	d.token = signIn
	d.do("POST", "/auth/challenge", nil).refused(401, "signed_out")
}

func TestReturningWithThePasswordKeepsTrust(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	old := b.token
	b.do("POST", "/auth/logout", nil).ok(204, nil)
	b.do("GET", "/devices", nil).refused(401, "signed_out")
	b.login(a.username)
	if state := b.register(object{"name": "Renamed by itself"}); state != "trusted" {
		t.Errorf("a returning device is %s, want trusted", state)
	}
	if name := a.find(b.id).Name; name != "Desk" {
		t.Errorf("returning changed the device's name to %q", name)
	}
	b.token = old
	b.do("GET", "/devices", nil).refused(401, "signed_out")
}

func TestPairingWithAQRCode(t *testing.T) {
	s := newServer(t)
	a := s.firstDevice(s.user())
	onA := a.connect()
	q := a.showQR()
	b := s.newDevice()

	// The answer to a join may be lost, so it can be repeated until a device has registered.
	b.join(q).ok(200, nil)
	b.scan(a, q)
	onB := b.connect()
	got := onA.wait("pairing", object{"step": "qr"})
	if got["device_id"] != b.id.String() || got["from"] != b.id.String() || got["pairing_id"] != q.pairing.String() || got["mac"] == nil {
		t.Errorf("the scan's event is %v", got)
	}
	s.newDevice().join(q).refused(409, "conflict")

	if l := b.list(); len(l.Devices) != 2 || len(l.Statements) != 0 {
		t.Errorf("a waiting device sees %d devices and %d statements, want itself and a", len(l.Devices), len(l.Statements))
	}
	approval := object{"step": "approve", "approval": a.state(protocol.Approval, b.id)}
	a.do("POST", messages(b.id), approval).ok(204, nil)
	a.do("POST", messages(b.id), approval).ok(204, nil)
	onB.wait("pairing", object{"step": "approve", "from": a.id})
	onB.wait("devices", nil)
	if b.find(b.id).State != "trusted" || !a.trusts(b.id) || !b.trusts(a.id) {
		t.Error("the two devices don't trust each other")
	}
	select {
	case m := <-onA.messages:
		if m["type"] == "pairing_request" {
			t.Error("a device that scanned a QR code asked for approval too")
		}
	default:
	}
}

func TestPairingCodesRunOut(t *testing.T) {
	s := newServer(t)
	a := s.firstDevice(s.user())
	q := a.showQR()
	d := s.newDevice()

	wrong := qr{pairing: q.pairing, secret: protocol.NewPairingSecret()}
	d.join(wrong).refused(400, "invalid_code")
	d.do("POST", "/auth/join", object{"code": "2222-2222", "transport": "bearer"}).refused(400, "invalid_code")

	// Two devices join before either registers: only one gets in.
	first, second := s.newDevice(), s.newDevice()
	first.signedIn(first.join(q))
	second.signedIn(second.join(q))
	first.register(nil)
	second.do("POST", "/devices", second.registration()).refused(409, "conflict")

	late := a.showQR()
	d.signedIn(d.join(late))
	s.advance(10*time.Minute + time.Second)
	d.do("POST", "/devices", d.registration()).refused(409, "conflict")
	s.newDevice().join(late).refused(400, "invalid_code")

	// Canceling signs out who joined and hasn't registered.
	q = a.showQR()
	d = s.newDevice()
	d.signedIn(d.join(q))
	first.do("DELETE", "/pairings/"+q.pairing.String(), nil).refused(403, "not_trusted")
	a.do("DELETE", "/pairings/"+q.pairing.String(), nil).ok(204, nil)
	d.do("POST", "/auth/challenge", nil).refused(401, "signed_out")
	a.do("DELETE", "/pairings/"+q.pairing.String(), nil).refused(404, "not_found")
}

func TestRepeatingAPairingGivesAnotherCode(t *testing.T) {
	s := newServer(t)
	a := s.firstDevice(s.user())
	body := object{"pairing_id": protocol.NewID(), "join_token_hash": sha([]byte("x"))}
	var first, second struct {
		Code      string
		ExpiresAt string `json:"expires_at"`
	}
	a.do("POST", "/pairings", body).ok(201, &first)
	a.do("POST", "/pairings", body).ok(201, &second)
	if len(second.Code) != 9 || second.Code[4] != '-' || first.ExpiresAt != second.ExpiresAt {
		t.Errorf("got %+v then %+v", first, second)
	}
	d := s.newDevice()
	d.do("POST", "/auth/join", object{"code": first.Code, "transport": "bearer"}).refused(400, "invalid_code")
	d.do("POST", "/auth/join", object{"code": strings.ToLower(strings.ReplaceAll(second.Code, "-", " ")), "transport": "bearer"}).ok(200, nil)
	body["join_token_hash"] = sha([]byte("y"))
	a.do("POST", "/pairings", body).refused(409, "conflict")
}

// compare runs the comparison up to both people seeing the digits.
func compare(t *testing.T, a, b *device) (digitsA, digitsB string) {
	t.Helper()
	nonceA, nonceB := random(32), random(32)
	commit := protocol.SASCommitment(a.account, a.id, b.id, nonceA)
	a.do("POST", messages(b.id), object{"step": "commit", "from": a.id, "commit": commit}).ok(204, nil)

	b.find(a.id)
	b.do("POST", messages(b.id), object{"step": "nonce_b", "nonce": protocol.Bytes(nonceB)}).ok(204, nil)
	steps := a.steps(b.id)
	if len(steps) != 2 || steps[1].Step != "nonce_b" {
		t.Fatalf("a sees %+v, want the commitment and nonce_b", steps)
	}
	gotB := steps[1].Nonce
	a.do("POST", messages(b.id), object{"step": "nonce_a", "nonce": protocol.Bytes(nonceA)}).ok(204, nil)
	steps = b.steps(b.id)
	if len(steps) != 3 || string(protocol.SASCommitment(b.account, a.id, b.id, steps[2].Nonce)) != string(steps[0].Commit) {
		t.Fatalf("b can't check the commitment: %+v", steps)
	}
	return protocol.SASCode(a.account, a.id, b.id, nonceA, gotB), protocol.SASCode(b.account, a.id, b.id, steps[2].Nonce, nonceB)
}

func (d *device) approve(request, subject protocol.ID) *reply {
	d.t.Helper()
	return d.do("POST", messages(request), object{"step": "approve", "approval": d.state(protocol.Approval, subject)})
}

func TestPairingByComparingANumber(t *testing.T) {
	s := newServer(t)
	a := s.firstDevice(s.user())
	onA := a.connect()
	b := s.waitingDevice(a.username)
	if got := onA.wait("pairing_request", nil); got["device_id"] != b.id.String() || got["name"] != "Desk" || got["kind"] != "desktop" || got["platform"] != "windows" {
		t.Errorf("the request is %v", got)
	}
	if l := b.list(); len(l.Devices) != 1 {
		t.Errorf("before anyone answers, a waiting device sees %d devices, want itself", len(l.Devices))
	}
	onB := b.connect()
	digitsA, digitsB := compare(t, a, b)
	if digitsA != digitsB || len(digitsA) != 6 {
		t.Fatalf("the digits differ: %s and %s", digitsA, digitsB)
	}
	onB.wait("pairing", object{"step": "commit", "from": a.id, "device_id": b.id})
	onA.wait("pairing", object{"step": "nonce_b", "from": b.id})
	onB.wait("pairing", object{"step": "nonce_a"})

	b.approve(b.id, a.id).ok(204, nil)
	if state := b.find(b.id).State; state != "pending" {
		t.Errorf("with only its own approval the device is %s, want pending", state)
	}
	a.approve(b.id, b.id).ok(204, nil)
	if state := b.find(b.id).State; state != "trusted" || !a.trusts(b.id) || !b.trusts(a.id) {
		t.Errorf("after both approvals the device is %s", state)
	}
}

func TestShortCodeOnlyGetsADeviceInTheDoor(t *testing.T) {
	s := newServer(t)
	a := s.firstDevice(s.user())
	onA := a.connect()
	q := a.showQR()
	b := s.newDevice()
	b.signedIn(b.do("POST", "/auth/join", object{"code": q.code, "transport": "bearer"}))
	if b.username != a.username {
		t.Errorf("joined %q, want %q", b.username, a.username)
	}
	if state := b.register(nil); state != "pending" {
		t.Fatalf("a typed code made the device %s", state)
	}
	onA.wait("pairing_request", object{"device_id": b.id})
	s.newDevice().do("POST", "/auth/join", object{"code": q.code, "transport": "bearer"}).refused(409, "conflict")
	compare(t, a, b)
	a.approve(b.id, b.id).ok(204, nil)
	b.approve(b.id, a.id).ok(204, nil)
	if !b.trusts(a.id) || b.find(b.id).State != "trusted" {
		t.Error("the comparison didn't make the device trusted")
	}
}

func TestPairingStepsOutOfOrder(t *testing.T) {
	s := newServer(t)
	a, c := s.pair()
	b := s.waitingDevice(a.username)
	nonce := object{"step": "nonce_b", "nonce": protocol.Bytes(random(32))}
	nonceA := object{"step": "nonce_a", "nonce": protocol.Bytes(random(32))}
	commit := func(d *device) object {
		return object{"step": "commit", "from": d.id, "commit": protocol.Bytes(random(32))}
	}

	b.do("POST", messages(b.id), nonce).refused(409, "wrong_state")
	b.approve(b.id, a.id).refused(409, "wrong_state")
	b.do("POST", messages(b.id), commit(b)).refused(403, "forbidden")
	b.do("POST", messages(a.id), commit(b)).refused(403, "not_trusted")
	b.do("GET", messages(a.id), nil).refused(403, "not_trusted")
	b.do("POST", messages(b.id), object{"step": "dance"}).refused(400, "invalid_request")
	a.do("POST", messages(b.id), object{"step": "commit", "from": a.id, "commit": protocol.Bytes(random(31))}).refused(400, "invalid_request")
	a.do("POST", messages(b.id), object{"step": "commit", "from": c.id, "commit": protocol.Bytes(random(32))}).refused(403, "forbidden")
	a.do("POST", messages(protocol.NewID()), commit(a)).refused(404, "not_found")

	a.do("POST", messages(b.id), commit(a)).ok(204, nil)
	a.do("POST", messages(b.id), nonceA).refused(409, "wrong_state")
	a.do("POST", messages(b.id), nonce).refused(403, "forbidden")
	b.do("POST", messages(b.id), nonceA).refused(403, "forbidden")
	b.do("POST", messages(b.id), nonce).ok(204, nil)
	b.do("POST", messages(b.id), nonce).ok(204, nil) // the same again, after a lost answer
	b.do("POST", messages(b.id), object{"step": "nonce_b", "nonce": protocol.Bytes(random(32))}).refused(409, "wrong_state")
	a.approve(b.id, b.id).refused(409, "wrong_state")
	c.do("POST", messages(b.id), nonceA).refused(403, "forbidden")
	c.do("GET", messages(b.id), nil).refused(403, "forbidden")

	// Another device's commitment starts over, and the first one is out.
	c.do("POST", messages(b.id), commit(c)).ok(204, nil)
	if steps := b.steps(b.id); len(steps) != 1 || steps[0].From != c.id {
		t.Errorf("after a new commitment the steps are %+v", steps)
	}
	a.do("POST", messages(b.id), nonceA).refused(403, "forbidden")
	if l := b.list(); len(l.Devices) != 2 || l.Devices[1].ID != c.id {
		t.Error("the waiting device should see the device it's pairing with now")
	}

	// An attempt that takes too long is over.
	s.advance(10*time.Minute + time.Second)
	b.do("POST", messages(b.id), nonce).refused(409, "wrong_state")
	if steps := b.steps(b.id); len(steps) != 0 {
		t.Errorf("an attempt that ran out still has %d steps", len(steps))
	}
}

func TestRejectingRemovesTheWaitingDevice(t *testing.T) {
	s := newServer(t)
	a := s.firstDevice(s.user())
	b := s.waitingDevice(a.username)
	onA, onB := a.connect(), b.connect()
	compare(t, a, b)
	a.do("POST", messages(b.id), object{"step": "reject"}).ok(204, nil)
	onB.wait("pairing", object{"step": "reject"})
	onB.closesWith(4002)
	b.do("GET", "/devices", nil).refused(401, "signed_out")
	if l := a.list(); len(l.Devices) != 1 {
		t.Errorf("%d devices left, want 1", len(l.Devices))
	}

	// Without an attempt, a person can turn a stranger away, or the device give up.
	c := s.waitingDevice(a.username)
	a.do("POST", messages(c.id), object{"step": "reject"}).ok(204, nil)
	d := s.waitingDevice(a.username)
	a.do("POST", messages(d.id), object{"step": "commit", "from": a.id, "commit": protocol.Bytes(random(32))}).ok(204, nil)
	d.do("POST", messages(d.id), object{"step": "reject"}).ok(204, nil)
	onA.wait("pairing", object{"step": "reject", "device_id": d.id})
	d.do("GET", "/devices", nil).refused(401, "signed_out")
}

func TestAnyTrustedDeviceCanTurnAStrangerAway(t *testing.T) {
	s := newServer(t)
	a, other := s.pair()
	stranger := s.waitingDevice(a.username)
	onA, onStranger := a.connect(), stranger.connect()
	compare(t, a, stranger)
	other.do("POST", messages(stranger.id), object{"step": "reject"}).ok(204, nil)
	onA.wait("pairing", object{"step": "reject", "device_id": stranger.id})
	onStranger.closesWith(4002)

	// Two devices already in the account settle it between themselves.
	third := s.addByQR(a)
	compare(t, a, third)
	other.do("POST", messages(third.id), object{"step": "reject"}).refused(403, "forbidden")
}

func TestWaitingDeviceLeftAloneBecomesTheFirst(t *testing.T) {
	s := newServer(t)
	a := s.firstDevice(s.user())
	b := s.waitingDevice(a.username)
	b.login(a.username)
	if state := b.register(nil); state != "pending" {
		t.Fatalf("signing in again made the waiting device %s", state)
	}
	a.do("DELETE", "/devices/self", nil).ok(204, nil)
	b.login(a.username)
	if state := b.register(nil); state != "trusted" {
		t.Errorf("with nobody left to approve it, it's %s", state)
	}
}

// Someone else's revocation can cut a device off that stays in the account; a comparison mends that.
func TestComparingWithATrustedDevice(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	digitsA, digitsB := compare(t, a, b)
	if digitsA != digitsB {
		t.Fatal("the digits differ")
	}
	a.approve(b.id, b.id).ok(204, nil)
	b.do("POST", messages(b.id), object{"step": "reject"}).ok(204, nil)
	if state := b.find(b.id).State; state != "trusted" {
		t.Errorf("rejecting left the trusted device %s", state)
	}
}

// Everything the protocol keeps from a waiting device, and from a session without one.
func TestWhatWaitingDevicesMayNotDo(t *testing.T) {
	s := newServer(t)
	a, c := s.pair()
	o := a.seal(c, content{text: "x"}).open()
	b := s.waitingDevice(a.username)
	onlySignedIn := s.newDevice()
	onlySignedIn.login(a.username)

	id := o.id().String()
	for _, r := range [][2]string{
		{"PUT", "/auth/password"},
		{"PATCH", "/devices/" + b.id.String()}, {"PATCH", "/devices/" + a.id.String()},
		{"PUT", "/devices/self/capabilities"}, {"PUT", "/devices/self/keys"},
		{"POST", "/pairings"}, {"DELETE", "/pairings/" + protocol.NewID().String()},
		{"POST", "/transfers"}, {"GET", "/transfers"}, {"GET", "/transfers/" + id}, {"PATCH", "/transfers/" + id},
		{"GET", "/transfers/" + id + "/chunks"}, {"PUT", "/transfers/" + id + "/chunks/0"}, {"GET", "/transfers/" + id + "/chunks/0"},
		{"POST", "/transfers/" + id + "/received"}, {"POST", "/transfers/" + id + "/complete"},
		{"POST", "/transfers/" + id + "/cancel"}, {"POST", "/transfers/" + id + "/receipt"},
		{"GET", "/account"}, {"PATCH", "/account"}, {"DELETE", "/account"},
		{"PUT", "/devices/self/push"}, {"DELETE", "/devices/self/push"},
		{"GET", "/tags"}, {"POST", "/tags"},
	} {
		b.do(r[0], r[1], object{}).refused(403, "not_trusted")
		onlySignedIn.do(r[0], r[1], object{}).refused(403, "not_trusted")
		s.newDevice().do(r[0], r[1], object{}).refused(401, "signed_out")
	}
	for _, r := range [][2]string{{"GET", "/devices"}, {"DELETE", "/devices/self"}, {"POST", "/devices/statements"}, {"GET", messages(b.id)}} {
		onlySignedIn.do(r[0], r[1], object{}).refused(403, "not_trusted")
	}

	// Statements outside a pairing, and anything but approving its peer inside one.
	b.do("POST", "/devices/statements", object{"statements": []protocol.Statement{b.state(protocol.Approval, a.id)}}).refused(403, "not_trusted")
	a.do("POST", messages(b.id), object{"step": "commit", "from": a.id, "commit": protocol.Bytes(random(32))}).ok(204, nil)
	b.do("POST", "/devices/statements", object{"statements": []protocol.Statement{b.state(protocol.Revocation, a.id)}}).refused(403, "not_trusted")
	b.do("POST", "/devices/statements", object{"statements": []protocol.Statement{b.state(protocol.Approval, c.id)}}).refused(403, "not_trusted")
	b.do("POST", "/devices/statements", object{"statements": []protocol.Statement{b.state(protocol.Approval, a.id)}}).ok(204, nil)
	if state := b.find(b.id).State; state != "pending" {
		t.Errorf("approving others made the device %s", state)
	}
	b.do("DELETE", "/devices/self", nil).ok(204, nil)
	b.do("GET", "/devices", nil).refused(401, "signed_out")

	// Nothing can be sent to it either.
	w := s.waitingDevice(a.username)
	a.do("POST", "/transfers", a.seal(w, content{text: "x"}).create).refused(409, "wrong_state")
}

func TestChallenges(t *testing.T) {
	s := newServer(t)
	name := s.user()
	d := s.newDevice()
	d.login(name)

	late := d.registration()
	s.advance(5*time.Minute + time.Second)
	d.do("POST", "/devices", late).refused(400, "invalid_signature")

	replaced := d.registration()
	forged := d.registration()
	d.do("POST", "/devices", replaced).refused(400, "invalid_signature")
	good := forged["proof"]
	forged["proof"] = protocol.Bytes(random(64))
	d.do("POST", "/devices", forged).refused(400, "invalid_signature")
	forged["proof"] = good
	d.do("POST", "/devices", forged).refused(400, "invalid_signature") // it was spent

	// Another session's challenge.
	e := s.newDevice()
	e.login(name)
	theirs := e.registration()
	d.do("POST", "/devices", theirs).refused(400, "invalid_signature")

	// Keys that don't belong together.
	body := d.registration()
	body["enc_pub"] = protocol.Bytes(random(32))
	d.do("POST", "/devices", body).refused(400, "invalid_signature")

	for field, bad := range map[string]any{"kind": "toaster", "name": "", "platform": "a\x00b", "capabilities": []int{}, "key_no": 0, "sign_pub": protocol.Bytes(random(31))} {
		body := d.registration()
		body[field] = bad
		d.do("POST", "/devices", body).refused(400, "invalid_request")
	}
	if state := d.register(nil); state != "trusted" {
		t.Errorf("the device is %s", state)
	}
}

func TestForgedStatements(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	stranger := s.firstDevice(s.user())
	send := func(d *device, st protocol.Statement) *reply {
		t.Helper()
		return d.do("POST", "/devices/statements", object{"statements": []protocol.Statement{st}})
	}

	bad := a.state(protocol.Revocation, b.id)
	bad.Sig[0] ^= 1
	send(a, bad).refused(400, "invalid_signature")
	moved := a.state(protocol.Approval, b.id)
	moved.Kind = protocol.Revocation // an approval passed off as a revocation
	send(a, moved).refused(400, "invalid_signature")
	impostor := stranger.State(protocol.Revocation, a.account, b.id, 1)
	impostor.By = a.id // signed with another key
	send(a, impostor).refused(400, "invalid_signature")
	send(a, b.state(protocol.Revocation, a.id)).refused(403, "forbidden")
	send(a, a.State(protocol.Revocation, stranger.account, b.id, 1)).refused(400, "invalid_signature")
	send(a, a.state(protocol.Approval, stranger.id)).refused(404, "not_found")
	send(a, a.state(protocol.Approval, a.id)).refused(400, "invalid_request")
	a.do("POST", "/devices/statements", object{"statements": []int{}}).refused(400, "invalid_request")
	if b.find(b.id).State != "trusted" {
		t.Error("a forged statement was acted on")
	}

	// One bad statement refuses them all.
	a.do("POST", "/devices/statements", object{"statements": []protocol.Statement{a.state(protocol.Revocation, b.id), bad}}).refused(400, "invalid_signature")
	b.do("GET", "/devices", nil).ok(200, nil)
}

func TestRevokingADevice(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	c := s.addByQR(b)
	onA, onB := a.connect(), b.connect()
	toB, fromB := a.seal(b, someFiles()).open(), b.seal(a, someFiles()).open()
	toB.put(0).ok(204, nil)
	fromB.put(0).ok(204, nil)
	q := b.showQR()

	a.revoke(b.id)
	onB.closesWith(4001)
	b.do("GET", "/devices", nil).refused(403, "device_revoked")
	b.do("PUT", fromB.path("chunks", "1"), nil).refused(403, "device_revoked")
	onA.wait("transfer", object{"id": toB.id(), "state": "failed", "reason": "destination_revoked"})
	if got := a.transfer(fromB.id()); got.State != "failed" || got.Reason == nil || *got.Reason != "sender_revoked" {
		t.Errorf("the revoked device's own transfer is %+v", got)
	}
	toB.put(1).refused(409, "wrong_state")
	if files := s.chunkFiles(); len(files) != 0 {
		t.Errorf("content left after a revocation: %v", files)
	}
	a.do("POST", "/transfers", a.sealFor(b.id, b.Statement(b.account), content{text: "x"}).create).refused(409, "destination_revoked")
	s.newDevice().join(q).refused(400, "invalid_code")

	// c was added by b, and only its person can decide to keep it; the server still knows both statements.
	if a.trusts(b.id) || a.trusts(c.id) {
		t.Error("a still trusts what it reached through the revoked device")
	}
	a.do("POST", "/devices/statements", object{"statements": []protocol.Statement{a.state(protocol.Approval, c.id)}}).ok(204, nil)
	if !a.trusts(c.id) {
		t.Error("a kept c but doesn't trust it")
	}

	// Permanent for that ID, but not for the PC: it can come back with new keys.
	a.do("POST", "/devices/statements", object{"statements": []protocol.Statement{a.state(protocol.Approval, b.id)}}).refused(409, "conflict")
	again := &device{client: s.client(), Identity: b.Identity, id: b.id, statements: b.statements}
	again.login(a.username)
	again.do("POST", "/devices", again.registration()).refused(403, "device_revoked")
	s.waitingDevice(a.username)
}

func TestLeaving(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	o := a.seal(b, content{text: "x"}).open()
	b.revoke(b.id)
	b.do("GET", "/devices", nil).refused(403, "device_revoked")
	b.do("DELETE", "/devices/self", nil).ok(204, nil)
	b.do("DELETE", "/devices/self", nil).refused(401, "signed_out")
	if got := a.transfer(o.id()); got.State != "failed" || *got.Reason != "destination_revoked" {
		t.Errorf("a transfer to a device that left is %+v", got)
	}
	l := a.list()
	if len(l.Devices) != 1 || len(l.Statements) != 3 {
		t.Errorf("%d devices and %d statements left, want 1 and all 3", len(l.Devices), len(l.Statements))
	}

	// The last one leaves: the account starts over with the next device.
	a.do("DELETE", "/devices/self", nil).ok(204, nil)
	s.firstDevice(a.username)
}

// A thief who revokes every other device and leaves mustn't open the account to the next sign-in.
func TestRevokingEveryDeviceTakesAReset(t *testing.T) {
	s := newServer(t)
	a, thief := s.pair()
	thief.revoke(a.id)
	a.do("DELETE", "/devices/self", nil).ok(204, nil)
	thief.revoke(thief.id)
	thief.do("DELETE", "/devices/self", nil).ok(204, nil)
	s.waitingDevice(a.username)
}

func TestReplacingTheEncryptionKey(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	old := b.find(b.id).KeyStatement
	next, err := protocol.NewIdentity()
	if err != nil {
		t.Fatal(err)
	}
	before := a.seal(b, content{text: "sealed to the old key"}).send()
	b.Enc, b.KeyNo = next.Enc, 2
	k := b.Statement(b.account)
	put := func(k protocol.KeyStatement) *reply {
		t.Helper()
		return b.do("PUT", "/devices/self/keys", object{"enc_pub": k.EncPub, "key_no": k.KeyNo, "key_sig": k.Sig})
	}
	put(k).ok(200, nil)
	put(k).ok(200, nil)
	put(old).refused(409, "conflict")
	other, _ := protocol.NewIdentity()
	b.Enc = other.Enc
	put(b.Statement(b.account)).refused(409, "conflict") // number 2 again, for another key
	forged := k
	forged.KeyNo = 3
	put(forged).refused(400, "invalid_signature")
	b.Enc = next.Enc

	stale := a.sealFor(b.id, old, content{text: "x"})
	a.do("POST", "/transfers", stale.create).refused(409, "stale_key")
	after := a.seal(b, content{text: "new"}).send()
	if got := b.transfer(before.id()); got.KeyNo != 1 {
		t.Errorf("the earlier transfer names key %d, want 1", got.KeyNo)
	}
	same(t, b.receiveAll(after.id()), content{text: "new"})
}

func TestRenamingAndCapabilities(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	onB := b.connect()
	a.do("PATCH", "/devices/"+b.id.String(), object{"name": "Küche 🍳"}).ok(200, nil)
	onB.wait("devices", nil)
	a.do("PUT", "/devices/self/capabilities", object{"protocol": 1, "note": "a\u0000b"}).ok(200, nil)
	if d := b.find(b.id); d.Name != "Küche 🍳" || !d.Online {
		t.Errorf("got %q, online %v", d.Name, d.Online)
	}
	if d := b.find(a.id); !strings.Contains(string(d.Capabilities), "note") || d.Online {
		t.Errorf("got %s, online %v", d.Capabilities, d.Online)
	}
	a.do("PATCH", "/devices/"+b.id.String(), object{"name": "a\nb"}).refused(400, "invalid_request")
	a.do("PATCH", "/devices/"+protocol.NewID().String(), object{"name": "x"}).refused(404, "not_found")
	a.do("PUT", "/devices/self/capabilities", []int{1}).refused(400, "invalid_request")
	a.send(a.request("PUT", "/devices/self/capabilities", strings.NewReader("{\"note\":\"\xff\"}"))).refused(400, "invalid_request")
}

func TestWaitingDevicesRunOut(t *testing.T) {
	s := newServer(t)
	a := s.firstDevice(s.user())
	b := s.waitingDevice(a.username)
	onA, onB := a.connect(), b.connect()
	s.advance(23 * time.Hour)
	s.v1.Cleanup(context.Background())
	b.do("GET", "/devices", nil).ok(200, nil)
	s.advance(time.Hour)
	s.v1.Cleanup(context.Background())
	onB.closesWith(4002)
	onA.wait("devices", nil)
	b.do("GET", "/devices", nil).refused(401, "signed_out")
}

func TestSessionsEndWhenUnused(t *testing.T) {
	s := newServer(t)
	a := s.firstDevice(s.user())
	signIn := s.newDevice()
	signIn.login(a.username)
	s.advance(61 * time.Minute)
	signIn.do("POST", "/auth/challenge", nil).refused(401, "signed_out")
	for range 3 {
		s.advance(80 * 24 * time.Hour)
		a.do("GET", "/devices", nil).ok(200, nil)
	}
	s.advance(91 * 24 * time.Hour)
	a.do("GET", "/devices", nil).refused(401, "signed_out")
	a.login(a.username)
	if state := a.register(nil); state != "trusted" {
		t.Errorf("a browser whose session expired came back as %s", state)
	}
}

func TestClientVersions(t *testing.T) {
	s := newServer(t, func(c *v1.Config) {
		c.Oldest = map[string]v1.Version{"desktop": {0, 2, 0}, "web": {0, 5, 0}, "extension": {1, 0, 0}}
	})
	c := s.client()
	login := object{"username": "x", "password": "y", "transport": "bearer"}
	for header, want := range map[string]int{
		"desktop/0.1.9": 426, "desktop/0.2.0": 403, "web/0.10.0": 403, "extension/1.0.0-dev": 403, "extension/0.9.9+x": 426,
		"": 400, "toaster/1.0.0": 400, "desktop": 400, "desktop/1.0": 400, "desktop/1.x.0": 400,
	} {
		c := s.client()
		c.header = http.Header{"Plop-Client": {header}}
		if got := c.do("POST", "/auth/login", login); got.status != want {
			t.Errorf("Plop-Client %q: %d %s, want %d", header, got.status, got.body, want)
		}
	}
	c.header = http.Header{}
	var server struct {
		Version  string
		Protocol int
		Oldest   map[string]string `json:"oldest_clients"`
		Limits   map[string]int64
		Stun     []string
		Features []string
	}
	c.do("GET", "/server", nil).ok(200, &server)
	if server.Version != "test" || server.Protocol != 1 || server.Oldest["web"] != "0.5.0" || server.Limits["chunk_bytes"] != 16<<20+64<<10 ||
		len(server.Stun) == 0 || len(server.Features) == 0 {
		t.Errorf("GET /server = %+v", server)
	}
	c.do("GET", "/nothing", nil).refused(404, "not_found")
	c.do("DELETE", "/server", nil).refused(404, "not_found")
}

// keeps checks an answer to a removed device: whether it should keep what it received.
func (r *reply) keeps(want bool) {
	r.t.Helper()
	r.refused(403, "device_revoked")
	var body struct{ Error map[string]any }
	r.ok(403, &body)
	if got, given := body.Error["keep_received"]; given != want || (want && got != true) {
		r.t.Fatalf("%s: keep_received is %v, want it %t", r.what, got, want)
	}
}

func (d *device) remove(keep any, subjects ...protocol.ID) {
	d.t.Helper()
	body := object{}
	if keep != nil {
		body["keep_received"] = keep
	}
	var all []protocol.Statement
	for _, id := range subjects {
		all = append(all, d.state(protocol.Revocation, id))
	}
	body["statements"] = all
	d.do("POST", "/devices/statements", body).ok(204, nil)
}

func TestKeepingWhatARemovedDeviceReceived(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	c, d := s.addByQR(b), s.addByQR(a)
	erased, last := s.addByQR(a), s.addByQR(a)
	onB := b.connect()

	// For every device the request removes, in every answer.
	a.remove(true, b.id, c.id)
	onB.closesWith(4001)
	for _, removed := range []*device{b, c} {
		removed.do("GET", "/devices", nil).keeps(true)
		removed.do("GET", "/account", nil).keeps(true)
		removed.do("POST", "/auth/logout", nil).keeps(true)
		removed.do("POST", "/devices/statements", object{"statements": []protocol.Statement{removed.state(protocol.Revocation, a.id)}}).keeps(true)
		again := &device{client: s.client(), Identity: removed.Identity, id: removed.id}
		again.login(a.username)
		again.do("POST", "/devices", again.registration()).keeps(true)
	}

	// Without the field, or with false, it erases.
	a.remove(nil, erased.id)
	erased.do("GET", "/devices", nil).keeps(false)
	a.remove(false, d.id)
	d.do("GET", "/devices", nil).keeps(false)

	// The same again, as after a lost answer, or by another device, leaves both choices as they are.
	a.remove(true, b.id, c.id)
	last.remove(true, c.id, d.id, erased.id)
	for removed, want := range map[*device]bool{b: true, c: true, d: false, erased: false} {
		removed.do("GET", "/devices", nil).keeps(want)
	}

	// Neither its leaving nor the server forgetting it changes what its keys are told.
	b.do("DELETE", "/devices/self", nil).ok(204, nil)
	b.do("GET", "/devices", nil).refused(401, "signed_out")
	s.exec(`DELETE FROM plop.devices WHERE id = $1`, c.id[:])
	for _, gone := range []*device{b, c} {
		again := &device{client: s.client(), Identity: gone.Identity, id: gone.id}
		again.login(a.username)
		again.do("POST", "/devices", again.registration()).keeps(true)
	}

	// Whoever removes it again without the field, or with false, has it erase, and nothing takes that back.
	a.remove(nil, b.id)
	last.remove(false, c.id)
	for _, gone := range []*device{b, c} {
		a.remove(true, gone.id)
		last.remove(true, gone.id)
		again := &device{client: s.client(), Identity: gone.Identity, id: gone.id}
		again.login(a.username)
		again.do("POST", "/devices", again.registration()).keeps(false)
	}

	// The choice of somebody else isn't for a device that removes itself.
	last.remove(true, last.id)
	last.do("GET", "/devices", nil).keeps(false)
	a.remove(true, last.id)
	last.do("GET", "/devices", nil).keeps(false)

	a.do("POST", "/devices/statements", object{"statements": []protocol.Statement{a.state(protocol.Revocation, b.id)}, "keep_received": "yes"}).
		refused(400, "invalid_request")
}

// A request that was let in before its device was removed is told the same as later ones.
func TestRemovedDuringARequest(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	caller, err := s.storage.Authenticate(t.Context(), storage.HashToken(b.token))
	if err != nil {
		t.Fatal(err)
	}
	a.remove(true, b.id)
	_, statements := s.storage.AddStatements(t.Context(), caller, []protocol.Statement{b.state(protocol.Revocation, a.id)}, false)
	_, change := s.storage.ChangeDevice(t.Context(), caller, a.id, storage.DeviceChange{})
	_, step := s.storage.AddPairingStep(t.Context(), caller, a.id, storage.PairingStep{Step: storage.StepReject})
	for what, err := range map[string]error{"statements": statements, "change": change, "pairing": step} {
		var refused *storage.Refusal
		if !errors.As(err, &refused) || refused.Code != storage.DeviceRevoked || !refused.KeepReceived {
			t.Errorf("%s: %v, want device_revoked with keep_received", what, err)
		}
	}
}

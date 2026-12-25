package v1_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lsariol/plop/internal/protocol"
	v1 "github.com/lsariol/plop/internal/v1"
	"github.com/lsariol/plop/internal/v1/storage"
)

func TestSendAndReceive(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	onA, onB := a.connect(), b.connect()
	c := someFiles()
	o := a.seal(b, c)

	var created transfer
	a.do("POST", "/transfers", o.create).ok(201, &created)
	if created.ID != o.id() || created.SenderID != a.id || created.DestinationID != b.id || created.State != "open" ||
		created.Chunks != uint64(len(o.chunks)) || created.ExpiresAt == nil || created.SealedKey != nil {
		t.Errorf("created %+v", created)
	}
	onB.wait("transfer", object{"id": o.id(), "state": "open", "stored": 0})
	for n := range o.chunks {
		o.put(n).ok(204, nil)
	}
	onB.wait("transfer", object{"id": o.id(), "stored": len(o.chunks)})
	o.complete().ok(200, nil)
	onB.wait("transfer", object{"id": o.id(), "state": "ready"})
	same(t, b.receiveAll(o.id()), c)
	onA.wait("transfer", object{"id": o.id(), "state": "delivered"})
	o.deliveredTo(b)
	if files := s.chunkFiles(); len(files) != 0 {
		t.Errorf("content left after delivery: %v", files)
	}

	// The other way round, and a message on its own.
	reply := content{text: "Danke! 🎉"}
	back := b.seal(a, reply).send()
	same(t, a.receiveAll(back.id()), reply)
	back.deliveredTo(a)
}

func TestUploadResumes(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	c := someFiles() // seven chunks
	o := a.seal(b, c).open()
	for _, n := range []int{5, 0, 2} { // in any order
		o.put(n).ok(204, nil)
	}
	var refusal struct {
		Error struct{ Missing [][2]int }
	}
	r := o.complete().refused(409, "missing_chunks")
	json.Unmarshal(r.body, &refusal)
	if got := fmt.Sprint(refusal.Error.Missing); got != "[[1 1] [3 4] [6 6]]" {
		t.Errorf("missing %s", got)
	}

	// After a restart, the sender asks what's there.
	var have struct{ Stored, Received [][2]int }
	a.do("GET", o.path("chunks"), nil).ok(200, &have)
	if fmt.Sprint(have.Stored) != "[[0 0] [2 2] [5 5]]" || have.Received == nil || len(have.Received) != 0 {
		t.Errorf("GET chunks = %+v", have)
	}
	a.do("POST", "/transfers", o.create).ok(200, nil) // it doesn't know whether creating worked either
	stored := func(n int) bool {
		return slices.ContainsFunc(have.Stored, func(r [2]int) bool { return r[0] <= n && n <= r[1] })
	}
	for n := range o.chunks {
		if !stored(n) {
			o.put(n).ok(204, nil)
		}
	}
	o.complete().ok(200, nil)
	same(t, b.receiveAll(o.id()), c)
}

func TestDownloadResumes(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	c := someFiles()
	o := a.seal(b, c).send()
	first := b.receive(o.id())
	first.fetch(0)
	first.fetch(1)
	first.report([2]int{0, 1}).ok(200, nil)

	// The PC restarted: it opens the transfer again and fetches what it doesn't have.
	second := b.receive(o.id())
	second.have = first.have
	var have struct{ Received [][2]int }
	b.do("GET", o.path("chunks"), nil).ok(200, &have)
	if fmt.Sprint(have.Received) != "[[0 1]]" {
		t.Fatalf("received %v", have.Received)
	}
	for n := 2; n < len(second.pieces); n++ {
		second.fetch(n)
	}
	same(t, second.save(), c)
	// Under Queue the chunks stay until delivery, even those reported.
	second.get(0).ok(200, nil)
	second.receipt("delivered", "").ok(200, nil)
}

func TestFetchingWhileUploading(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	c := someFiles()
	o := a.seal(b, c).open()
	in := b.receive(o.id())
	if in.fetch(0) {
		t.Fatal("a chunk was there before it was sent")
	}
	in.receipt("delivered", "").refused(409, "wrong_state")

	onB := b.connect()
	var wg sync.WaitGroup
	wg.Go(func() {
		for n := range o.chunks {
			o.put(n).ok(204, nil)
		}
		o.complete().ok(200, nil)
	})
	fetched := 0
	for fetched < len(in.pieces) {
		if in.fetch(fetched) {
			fetched++
			continue
		}
		onB.wait("transfer", nil)
	}
	wg.Wait()
	same(t, in.save(), c)
	in.receipt("delivered", "").ok(200, nil)
}

func TestRepeatedRequests(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	o := a.seal(b, content{text: "x", files: []file{{"a", random(10)}}})
	o.open()
	if got := a.do("POST", "/transfers", o.create).transfer(); got.State != "open" {
		t.Errorf("creating again: %+v", got)
	}
	changed := object{}
	for k, v := range o.create {
		changed[k] = v
	}
	changed["direct"] = true
	a.do("POST", "/transfers", changed).refused(409, "conflict")
	other := a.seal(b, content{text: "y"})
	other.route.Transfer = o.id()
	other.create["id"] = o.id()
	other.create["signature"] = a.SignTransfer(other.route, other.create["sealed_key"].(protocol.Bytes), other.create["sealed_manifest"].(protocol.Bytes))
	a.do("POST", "/transfers", other.create).refused(409, "conflict")

	o.put(0).ok(204, nil)
	o.put(0).ok(204, nil)
	if got := a.transfer(o.id()); got.Stored != 1 {
		t.Errorf("%d chunks stored after sending one twice", got.Stored)
	}
	for range 2 {
		if got := o.complete().transfer(); got.State != "ready" {
			t.Errorf("completing: %s", got.State)
		}
	}
	in := b.receive(o.id())
	for range 2 {
		if got := in.receipt("delivered", "").transfer(); got.State != "delivered" {
			t.Errorf("the receipt: %s", got.State)
		}
	}
	in.report([2]int{0, 0}).ok(200, nil) // on its way when the receipt was sent
	if got := o.complete().transfer(); got.State != "delivered" {
		t.Errorf("completing after delivery: %s", got.State)
	}
	a.do("POST", "/transfers", o.create).transfer()
	a.do("POST", o.path("cancel"), nil).refused(409, "wrong_state")
	in.receipt("failed", "").refused(409, "wrong_state")

	canceled := a.seal(b, content{text: "x"}).open()
	for range 2 {
		if got := a.do("POST", canceled.path("cancel"), nil).transfer(); got.State != "canceled" || got.Result != nil {
			t.Errorf("canceling: %+v", got)
		}
	}
	canceled.complete().refused(409, "wrong_state")
}

// Several copies of a chunk, each valid but sealed anew, race: one wins, and it's whole.
func TestFirstCopyOfAChunkWins(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	data := random(200 << 10)
	o := a.seal(b, content{files: []file{{"a", data}}})
	o.create["bytes"] = len(data) + 64 // the copies aren't compressed
	o.open()
	in := b.receive(o.id())
	coded, _ := protocol.EncodePiece(protocol.Stored, data)
	var wg sync.WaitGroup
	for range 8 {
		copy := in.sealer.SealChunk(in.pieces[0].Place, coded)
		wg.Go(func() { o.putBytes(0, copy, digest(copy)).ok(204, nil) })
	}
	wg.Wait()
	if got := a.transfer(o.id()); got.Stored != 1 {
		t.Errorf("%d chunks stored", got.Stored)
	}
	if files := s.chunkFiles(); fmt.Sprint(files) != "[0]" {
		t.Errorf("files on disk: %v", files)
	}
	if !in.fetch(0) || !bytes.Equal(in.have[0], data) {
		t.Error("the stored copy doesn't open")
	}
}

func TestEndings(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	onA := a.connect()
	half := func() (*outgoing, *incoming) {
		t.Helper()
		o := a.seal(b, someFiles()).open()
		o.put(0).ok(204, nil)
		return o, b.receive(o.id())
	}
	gone := func(o *outgoing, in *incoming) {
		t.Helper()
		if files := s.chunkFiles(); len(files) != 0 {
			t.Errorf("content left: %v", files)
		}
		got := b.transfer(o.id())
		if got.SealedKey != nil || got.SealedManifest != nil || got.SealedTrailer != nil || got.Stored != 0 || got.FinishedAt == nil {
			t.Errorf("the ended transfer still has content: %+v", got)
		}
		in.get(0).refused(409, "wrong_state")
		o.put(1).refused(409, "wrong_state")
		in.report([2]int{0, 0}).refused(409, "wrong_state")
	}

	o, in := half()
	a.do("POST", o.path("cancel"), nil).ok(200, nil)
	gone(o, in)
	in.receipt("declined", "").refused(409, "wrong_state")

	o, in = half()
	in.receipt("declined", "").ok(200, nil)
	if got := in.receipt("declined", "").transfer(); got.State != "canceled" || *got.Result != "declined" {
		t.Errorf("declining: %+v", got)
	}
	gone(o, in)

	o, in = half()
	if got := in.receipt("failed", "chunks_lost").transfer(); got.State != "failed" || *got.Result != "failed" || *got.Reason != "chunks_lost" {
		t.Errorf("failing: %+v", got)
	}
	onA.wait("transfer", object{"id": o.id(), "state": "failed", "reason": "chunks_lost"})
	in.receipt("failed", "Bad Reason!").refused(400, "invalid_request")
	in.receipt("eaten", "").refused(400, "invalid_request")
	gone(o, in)
}

// The sender hears of a delivery even if the receiver's connection breaks while it's being saved.
func TestReceiverLeavesDuringTheCommit(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	o := a.seal(b, someFiles()).send()
	in := b.receive(o.id())
	onA := a.connect()

	// A commit that waits until the test lets go of a lock.
	ctx := context.Background()
	s.exec(`CREATE FUNCTION wait() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN PERFORM pg_advisory_xact_lock(7); RETURN NULL; END'`)
	s.exec(`CREATE CONSTRAINT TRIGGER slow_commit AFTER UPDATE ON plop.transfers DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION wait()`)
	holder, err := s.pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer holder.Release()
	if _, err := holder.Exec(ctx, `SELECT pg_advisory_lock(7)`); err != nil {
		t.Fatal(err)
	}

	body, err := json.Marshal(object{"result": "delivered", "receipt": b.SignReceipt(in.route, in.sealed, "delivered")})
	if err != nil {
		t.Fatal(err)
	}
	leaving, leave := context.WithCancel(ctx)
	req := b.request("POST", o.path("receipt"), bytes.NewReader(body)).WithContext(leaving)
	answered := make(chan struct{})
	go func() {
		defer close(answered)
		if resp, err := s.Client().Do(req); err == nil {
			resp.Body.Close()
		}
	}()
	for waiting := false; !waiting; time.Sleep(10 * time.Millisecond) {
		if err := holder.QueryRow(ctx,
			`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
                AND database = (SELECT oid FROM pg_database WHERE datname = current_database()))`).Scan(&waiting); err != nil {
			t.Fatal(err)
		}
	}
	leave()
	<-answered
	time.Sleep(200 * time.Millisecond) // for the server to notice
	if _, err := holder.Exec(ctx, `SELECT pg_advisory_unlock(7)`); err != nil {
		t.Fatal(err)
	}
	onA.wait("transfer", object{"id": o.id(), "state": "delivered"})
}

func TestLateReceiptStillDelivers(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	ready := func() (*outgoing, *incoming) {
		t.Helper()
		o := a.seal(b, content{text: "x"}).send()
		return o, b.receive(o.id())
	}
	canceled, inCanceled := ready()
	a.do("POST", canceled.path("cancel"), nil).ok(200, nil)
	failed, inFailed := ready()
	inFailed.receipt("failed", "digest").ok(200, nil)
	expired, inExpired := ready()
	s.advance(25 * time.Hour)
	if got := a.transfer(expired.id()); got.State != "expired" {
		t.Fatalf("after a day the transfer is %s", got.State)
	}
	for o, in := range map[*outgoing]*incoming{canceled: inCanceled, failed: inFailed, expired: inExpired} {
		forged := object{"result": "delivered", "receipt": a.SignReceipt(o.route, in.sealed, "delivered")}
		b.do("POST", o.path("receipt"), forged).refused(400, "invalid_signature")
		if got := in.receipt("delivered", "").transfer(); got.State != "delivered" || got.Reason != nil {
			t.Errorf("a late receipt left %+v", got)
		}
		o.deliveredTo(b)
	}
}

func TestExpiry(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	state := func(o *outgoing, want string) {
		t.Helper()
		if got := a.transfer(o.id()); got.State != want {
			t.Errorf("the transfer is %s, want %s", got.State, want)
		}
	}
	// An open one lasts an hour from its last chunk or report.
	o := a.seal(b, someFiles()).open()
	s.advance(59 * time.Minute)
	o.put(0).ok(204, nil)
	s.advance(59 * time.Minute)
	b.receive(o.id()).report([2]int{0, 0}).ok(200, nil)
	s.advance(59 * time.Minute)
	a.do("GET", o.path("chunks"), nil).ok(200, nil)
	state(o, "open")
	s.advance(time.Minute)
	o.put(1).refused(409, "wrong_state")
	state(o, "expired")

	// Holding time counts from ready, whatever came before.
	o = a.seal(b, content{text: "x", files: []file{{"a", random(10)}}}).open()
	s.advance(50 * time.Minute)
	o.put(0).ok(204, nil)
	o.complete().ok(200, nil)
	onB := b.connect()
	s.advance(23*time.Hour + 59*time.Minute)
	s.v1.Cleanup(context.Background())
	state(o, "ready")
	s.advance(time.Minute)
	s.v1.Cleanup(context.Background())
	onB.wait("transfer", object{"id": o.id(), "state": "expired"})
	state(o, "expired")
	if files := s.chunkFiles(); len(files) != 0 {
		t.Errorf("content left after expiry: %v", files)
	}

	// The record stays a week.
	s.advance(7*24*time.Hour - time.Minute)
	s.v1.Cleanup(context.Background())
	state(o, "expired")
	s.advance(2 * time.Minute)
	s.v1.Cleanup(context.Background())
	a.do("GET", o.path(), nil).refused(404, "not_found")
}

func (s *server) policy(d *device, set string) {
	s.t.Helper()
	s.exec(`UPDATE accounts SET `+set+` WHERE id = $1`, d.account[:])
}

func TestVaultHoldsUntilDelivered(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	s.policy(a, `policy = 'vault', hold_seconds = NULL`)
	var account struct {
		ID       protocol.ID
		Username string
		Policy   object
		Used     object
	}
	a.do("GET", "/account", nil).ok(200, &account)
	if account.ID != a.account || account.Username != a.username || account.Policy["policy"] != "vault" || account.Policy["hold_seconds"] != nil {
		t.Errorf("GET /account = %+v", account)
	}
	c := content{text: "x", files: []file{{"a", random(10)}}}
	o := a.seal(b, c).send()
	if got := a.transfer(o.id()); got.ExpiresAt != nil {
		t.Errorf("a vaulted transfer expires at %s", *got.ExpiresAt)
	}
	s.advance(80 * 24 * time.Hour)
	s.v1.Cleanup(context.Background())
	same(t, b.receiveAll(o.id()), c)
}

func TestOperatorChangesLimits(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	limits := func(change func(*storage.Policy)) (storage.Policy, storage.Usage) {
		t.Helper()
		p, used, err := s.storage.Limits(context.Background(), a.username, change)
		if err != nil {
			t.Fatal(err)
		}
		return p, used
	}
	c := content{files: []file{{"a", random(100 << 10)}}}
	limits(func(p *storage.Policy) { p.PendingTransfers = 1 })
	a.seal(b, c).send()
	next := a.seal(b, c)
	a.do("POST", "/transfers", next.create).refused(429, "quota_full")

	limits(func(p *storage.Policy) { p.PendingTransfers, p.Name, p.HoldSeconds = 2, storage.Vault, nil })
	o := next.send()
	if got := a.transfer(o.id()); got.ExpiresAt != nil {
		t.Errorf("sent after the change, it still expires at %s", *got.ExpiresAt)
	}
	p, used := limits(nil)
	if p.Name != storage.Vault || p.PendingTransfers != 2 || used.Transfers != 2 || used.Bytes < 200<<10 {
		t.Errorf("limits = %+v, used = %+v", p, used)
	}

	var refused *storage.Refusal
	if _, _, err := s.storage.Limits(context.Background(), "nobody", nil); !errors.As(err, &refused) || refused.Code != storage.NotFound {
		t.Errorf("an unknown user: %v", err)
	}
	if p, _, err := s.storage.Limits(context.Background(), s.user(), nil); err != nil || p.Name != storage.Queue {
		t.Errorf("a user without devices: %+v, %v", p, err)
	}
}

func TestQuota(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	c := content{files: []file{{"a", random(100 << 10)}}}
	size := a.seal(b, c).create["bytes"].(int)
	s.policy(a, fmt.Sprintf(`pending_bytes = %d, pending_transfers = 3, max_transfer_bytes = %d`, size*2+100, size*3))

	first, second := a.seal(b, c).open(), b.seal(a, c).open() // the quota is the account's, not a device's
	third := a.seal(b, c)
	a.do("POST", "/transfers", third.create).refused(429, "quota_full")
	var account struct {
		Policy, Used map[string]any
	}
	a.do("GET", "/account", nil).ok(200, &account)
	if account.Used["pending_bytes"] != float64(size*2) || account.Used["pending_transfers"] != float64(2) || account.Policy["pending_transfers"] != float64(3) {
		t.Errorf("GET /account = %+v", account)
	}
	a.do("POST", first.path("cancel"), nil).ok(200, nil)
	third.open()

	// Completing gives back what it announced and didn't send.
	b.do("POST", second.path("cancel"), nil).ok(200, nil)
	generous := a.seal(b, c)
	generous.create["bytes"] = size + 100
	generous.send()
	a.do("GET", "/account", nil).ok(200, &account)
	if account.Used["pending_bytes"] != float64(size*2) {
		t.Errorf("after completing, %v bytes are used, want %d", account.Used["pending_bytes"], size*2)
	}

	// Text takes no bytes, but counts as a transfer.
	a.seal(b, content{text: "x"}).open()
	a.do("POST", "/transfers", a.seal(b, content{text: "x"}).create).refused(429, "quota_full")

	// What could never fit says so at once.
	big := a.seal(b, c)
	big.create["bytes"] = size*2 + 101
	a.do("POST", "/transfers", big.create).refused(413, "too_large")
	big.create["direct"], big.create["bytes"] = true, size*3+1
	a.do("POST", "/transfers", big.create).refused(413, "too_large")
}

// Transfers created at the same moment can't share the last of the quota.
func TestQuotaUnderConcurrency(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	c := content{files: []file{{"a", random(1000)}}}
	size := a.seal(b, c).create["bytes"].(int)
	s.policy(a, fmt.Sprintf(`pending_bytes = %d`, size*3))
	var mu sync.Mutex
	statuses := map[int]int{}
	var wg sync.WaitGroup
	for range 10 {
		o := a.seal(b, c)
		wg.Go(func() {
			r := a.do("POST", "/transfers", o.create)
			mu.Lock()
			defer mu.Unlock()
			statuses[r.status]++
		})
	}
	wg.Wait()
	if statuses[201] != 3 || statuses[429] != 7 {
		t.Errorf("answers: %v, want 3 created", statuses)
	}
}

func TestDirectTransfers(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	c := someFiles()
	o := a.seal(b, c)
	o.create["direct"] = true
	size := o.create["bytes"].(int)
	s.policy(a, fmt.Sprintf(`pending_bytes = %d`, size))

	// It reserves nothing, so the quota may be full by the time a chunk needs the server.
	o.open()
	filler := a.seal(b, c).open()
	o.put(3).refused(429, "quota_full")
	a.do("POST", filler.path("cancel"), nil).ok(200, nil)
	o.put(3).ok(204, nil)
	a.do("POST", "/transfers", a.seal(b, content{files: []file{{"a", random(10)}}}).create).refused(429, "quota_full")

	// The rest arrives by the direct route: the server has the destination's word for it.
	in := b.receive(o.id())
	o.complete().refused(409, "missing_chunks")
	in.report([2]int{0, 1}, [2]int{1, 2}).ok(200, nil)
	in.report([2]int{4, len(o.chunks) - 1}).ok(200, nil)
	if got := a.transfer(o.id()); got.Received != len(o.chunks)-1 || got.Stored != 1 {
		t.Errorf("stored %d, received %d", got.Stored, got.Received)
	}
	o.put(0).ok(204, nil) // reported received, so it's dropped
	if got := a.transfer(o.id()); got.Stored != 1 {
		t.Errorf("a chunk the destination has was stored too")
	}
	if r := in.get(0).refused(404, "not_found"); r.header.Get("Retry-After") != "" {
		t.Error("a chunk that won't come has a Retry-After")
	}
	if got := o.complete().transfer(); got.State != "ready" {
		t.Errorf("completed as %s", got.State)
	}
	if got := a.do("PATCH", o.path(), object{"route": object{"direct": 6, "server": 1}}).transfer(); got.Route["direct"] != float64(6) {
		t.Errorf("route = %v", got.Route)
	}
	a.do("PATCH", o.path(), object{"route": "direct"}).refused(400, "invalid_request")
	b.do("PATCH", o.path(), object{"route": object{}}).refused(403, "forbidden")

	// One that only fits by the direct route can be created, but never falls back.
	large := a.seal(b, c)
	large.create["direct"], large.create["bytes"] = true, size+1
	large.open()
	large.put(0).refused(413, "too_large")
}

func TestRelay(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	s.policy(a, `policy = 'relay', hold_seconds = 600`)
	c := content{files: []file{{"a", random(1 << 20)}}} // four chunks
	o := a.seal(b, c)
	a.do("POST", "/transfers", o.create).refused(409, "destination_offline")
	onB := b.connect()
	s.policy(a, fmt.Sprintf(`pending_bytes = %d`, len(o.chunks[0])*2))
	o.open() // more than the buffer, which only limits what's here at one time

	o.put(0).ok(204, nil)
	o.put(1).ok(204, nil)
	if r := o.put(2).refused(429, "buffer_full"); r.header.Get("Retry-After") == "" {
		t.Error("buffer_full comes without Retry-After")
	}
	in := b.receive(o.id())
	in.fetch(0)
	in.fetch(1)
	if got := in.report([2]int{0, 0}).transfer(); got.Stored != 1 || got.Received != 1 {
		t.Errorf("after a report: stored %d, received %d", got.Stored, got.Received)
	}
	if files := s.chunkFiles(); fmt.Sprint(files) != "[1]" {
		t.Errorf("on disk: %v, want only chunk 1", files)
	}
	o.put(2).ok(204, nil)
	in.report([2]int{0, 1}).ok(200, nil)
	o.put(0).ok(204, nil) // already received
	o.put(3).ok(204, nil)
	in.fetch(2)
	in.fetch(3)
	o.complete().ok(200, nil)
	same(t, in.save(), c)
	in.receipt("delivered", "").ok(200, nil)

	// Both clocks are ten minutes.
	idle := a.seal(b, c).open()
	s.advance(10*time.Minute - time.Second)
	idle.put(0).ok(204, nil)
	s.advance(10 * time.Minute)
	if got := a.transfer(idle.id()); got.State != "expired" {
		t.Errorf("an idle relayed transfer is %s", got.State)
	}
	held := a.seal(b, content{text: "x"}).send()
	s.advance(10*time.Minute - time.Second)
	if got := a.transfer(held.id()); got.State != "ready" {
		t.Errorf("held for less than ten minutes, it's %s", got.State)
	}
	s.advance(time.Second)
	if got := a.transfer(held.id()); got.State != "expired" {
		t.Errorf("held for ten minutes, it's %s", got.State)
	}
	onB.ws.Close()
}

func TestForgedTransfers(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	c := s.addByQR(a)
	stranger := s.firstDevice(s.user())
	try := func(d *device, change object) *reply {
		t.Helper()
		o := a.seal(b, content{files: []file{{"a", random(10)}}})
		for k, v := range change {
			o.create[k] = v
		}
		return d.do("POST", "/transfers", o.create)
	}
	try(c, nil).refused(400, "invalid_signature") // signed by a, sent by c
	try(a, object{"signature": protocol.Bytes(random(64))}).refused(400, "invalid_signature")
	try(a, object{"destination_id": c.id}).refused(400, "invalid_signature")
	try(a, object{"sealed_key": protocol.Bytes(random(80))}).refused(400, "invalid_signature")
	try(a, object{"sealed_manifest": protocol.Bytes(random(100))}).refused(400, "invalid_signature")
	try(a, object{"key_no": 2}).refused(400, "invalid_signature")
	try(a, object{"sealed_key": protocol.Bytes(random(79))}).refused(400, "invalid_request")
	try(a, object{"sealed_manifest": protocol.Bytes(random(1<<20 + 1))}).refused(413, "too_large")
	try(a, object{"destination_id": a.id}).refused(400, "invalid_request")
	for _, sizes := range [][2]int{{-1, 0}, {1, 0}, {0, 100}, {1 << 32, 1 << 45}, {1000, 2000}, {1, 1 << 60}} {
		try(a, object{"chunks": sizes[0], "bytes": sizes[1]}).refused(400, "invalid_request")
	}
	toStranger := a.sealFor(stranger.id, stranger.Statement(stranger.account), content{text: "x"})
	a.do("POST", "/transfers", toStranger.create).refused(404, "not_found")

	o := a.seal(b, content{text: "x"}).send()
	in := b.receive(o.id())
	forged := object{"result": "delivered", "receipt": b.SignReceipt(o.route, in.sealed, "failed")}
	b.do("POST", o.path("receipt"), forged).refused(400, "invalid_signature")
}

func TestOnlyTheEndsTouchATransfer(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	third := s.addByQR(a)
	stranger := s.firstDevice(s.user())
	o := a.seal(b, content{files: []file{{"a", random(10)}}}).open()
	o.put(0).ok(204, nil)

	requests := [][2]string{
		{"GET", o.path()}, {"PATCH", o.path()}, {"GET", o.path("chunks")}, {"PUT", o.path("chunks", "0")}, {"GET", o.path("chunks", "0")},
		{"POST", o.path("received")}, {"POST", o.path("complete")}, {"POST", o.path("cancel")}, {"POST", o.path("receipt")},
	}
	for _, r := range requests {
		third.do(r[0], r[1], object{}).refused(404, "not_found")
		stranger.do(r[0], r[1], object{}).refused(404, "not_found")
		a.do(r[0], strings.Replace(r[1], o.id().String(), protocol.NewID().String(), 1), object{}).refused(404, "not_found")
		a.do(r[0], strings.Replace(r[1], o.id().String(), "x", 1), object{}).refused(404, "not_found")
	}
	for _, i := range []int{1, 3, 6, 7} {
		b.do(requests[i][0], requests[i][1], object{}).refused(403, "forbidden")
	}
	for _, i := range []int{4, 5, 8} {
		a.do(requests[i][0], requests[i][1], object{}).refused(403, "forbidden")
	}
	if got := a.transfer(o.id()); got.SealedKey != nil || got.SealedManifest != nil || got.Signature != nil {
		t.Error("the sender was given the sealed parts")
	}

	// Another account's devices, pairings and requests don't exist either.
	stranger.do("PATCH", "/devices/"+a.id.String(), object{"name": "x"}).refused(404, "not_found")
	stranger.do("GET", messages(a.id), nil).refused(404, "not_found")
	stranger.do("POST", messages(a.id), object{"step": "reject"}).refused(404, "not_found")
	q := a.showQR()
	stranger.do("DELETE", "/pairings/"+q.pairing.String(), nil).refused(404, "not_found")
	stranger.do("POST", "/pairings", object{"pairing_id": q.pairing, "join_token_hash": sha(nil)}).refused(409, "conflict")

	// The same transfer ID in two accounts is two transfers.
	mate := s.addByQR(stranger)
	twin := stranger.seal(mate, content{text: "x"})
	twin.route.Transfer = o.id()
	twin.create["id"] = o.id()
	twin.create["signature"] = stranger.SignTransfer(twin.route, twin.create["sealed_key"].(protocol.Bytes), twin.create["sealed_manifest"].(protocol.Bytes))
	stranger.do("POST", "/transfers", twin.create).ok(201, nil)
}

func TestBadChunks(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	o := a.seal(b, someFiles()).open()
	good := o.chunks[0]
	o.putBytes(0, good, digest([]byte("something else"))).refused(422, "digest_mismatch")
	o.putBytes(0, good[:len(good)-1], digest(good)).refused(422, "digest_mismatch")
	for _, header := range []string{"", "sha-256=" + digest(good)[9:], "sha-512=:AAAA:", "sha-256=:AAAA:", strings.TrimSuffix(digest(good), ":")} {
		o.putBytes(0, good, header).refused(400, "invalid_request")
	}
	o.putBytes(0, good[:29], digest(good[:29])).refused(400, "invalid_request")
	for _, n := range []string{strconv.Itoa(len(o.chunks)), "-1", "x", "99999999999999999999"} {
		req := a.request("PUT", o.path("chunks", n), bytes.NewReader(good))
		req.Header.Set("Content-Digest", digest(good))
		a.send(req).refused(400, "invalid_request")
	}
	if files := s.chunkFiles(); len(files) != 0 {
		t.Errorf("refused chunks left files: %v", files)
	}
	req := a.request("PUT", o.path("chunks", "0"), bytes.NewReader(good))
	req.Header.Set("Content-Digest", "sha-512=:AAAA:, "+digest(good)) // other algorithms may stand beside it
	a.send(req).ok(204, nil)

	// More than it announced.
	rest := random(o.create["bytes"].(int))
	o.putBytes(1, rest, digest(rest)).refused(413, "too_large")
}

func TestOversizedBodies(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	o := a.seal(b, someFiles())
	o.create["bytes"] = 100 << 20
	o.open()
	limit := 16<<20 + 64<<10
	exact := random(limit)
	o.putBytes(0, exact, digest(exact)).ok(204, nil)
	over := random(limit + 1)
	o.putBytes(1, over, digest(over)).refused(413, "too_large")
	// Without a length, it's found out on the way.
	req := a.request("PUT", o.path("chunks", "1"), struct{ *bytes.Reader }{bytes.NewReader(over)})
	req.ContentLength = -1
	req.Header.Set("Content-Digest", digest(over))
	a.send(req).refused(413, "too_large")
	if files := s.chunkFiles(); fmt.Sprint(files) != "[0]" {
		t.Errorf("on disk: %v", files)
	}

	long := strings.Repeat("a", 2<<20)
	a.do("PATCH", "/devices/"+a.id.String(), object{"name": long}).refused(413, "too_large")
	s.client().do("POST", "/auth/login", object{"username": long, "password": "x", "transport": "bearer"}).refused(413, "too_large")
	for _, body := range []string{"", "{", "[]", `{"name":"x"} more`, `{"name":1}`} {
		a.send(a.request("PATCH", "/devices/"+a.id.String(), strings.NewReader(body))).refused(400, "invalid_request")
	}
}

func TestReportedRanges(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	// The most chunks a transfer can have, reported at once: a list of ranges, not of chunks.
	s.policy(a, `pending_bytes = 9000000000000000, max_transfer_bytes = 9000000000000000`)
	o := a.seal(b, content{text: "x"})
	o.create["chunks"], o.create["bytes"] = int64(1<<32-1), int64(1)<<40
	o.open()
	in := &incoming{to: b, route: o.route}
	for _, bad := range [][2]int{{-1, 0}, {1, 0}, {0, 1<<32 - 1}} {
		in.report(bad).refused(400, "invalid_request")
	}
	in.report().ok(200, nil)
	in.report([2]int{5, 5}, [2]int{0, 4}, [2]int{4, 9}, [2]int{20, 1<<32 - 2}).ok(200, nil)
	var have struct{ Received [][2]int }
	a.do("GET", o.path("chunks"), nil).ok(200, &have)
	if fmt.Sprint(have.Received) != "[[0 9] [20 4294967294]]" {
		t.Errorf("received %v", have.Received)
	}
	if got := a.transfer(o.id()); got.Received != 1<<32-1-10 {
		t.Errorf("%d received", got.Received)
	}
	o.complete().refused(409, "missing_chunks")
	in.report([2]int{0, 1<<32 - 2}).ok(200, nil)
	if got := o.complete().transfer(); got.State != "ready" {
		t.Errorf("completed as %s", got.State)
	}
}

func TestListingTransfers(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	c := s.addByQR(a)
	s.policy(a, `pending_transfers = 1000`)
	list := func(d *device, query string) (ids []protocol.ID, all []transfer) {
		t.Helper()
		var answer struct{ Transfers []transfer }
		d.do("GET", "/transfers"+query, nil).ok(200, &answer)
		for _, x := range answer.Transfers {
			ids = append(ids, x.ID)
		}
		return ids, answer.Transfers
	}
	if ids, all := list(a, ""); all == nil || len(ids) != 0 {
		t.Error("an empty list isn't an empty list")
	}

	var sent []protocol.ID
	for i := range 105 {
		if i%50 == 0 {
			s.advance(time.Minute) // past the limit of 60 a minute
		}
		sent = append(sent, a.seal(b, content{text: "x"}).open().id())
	}
	slices.Reverse(sent)
	first, _ := list(a, "")
	rest, _ := list(a, "?after="+first[len(first)-1].String())
	if !slices.Equal(first, sent[:100]) || !slices.Equal(rest, sent[100:]) {
		t.Errorf("paging gave %d and %d transfers, in another order or not all", len(first), len(rest))
	}

	back := b.seal(a, content{text: "x"}).send()
	b.seal(c, content{text: "x"}).open()
	if ids, _ := list(a, "?role=destination"); !slices.Equal(ids, []protocol.ID{back.id()}) {
		t.Errorf("a receives %d transfers, want 1", len(ids))
	}
	if ids, all := list(a, "?state=ready,delivered"); len(ids) != 1 || all[0].SealedManifest != nil {
		t.Errorf("%d are ready or delivered, want 1 without its manifest", len(ids))
	}
	if ids, _ := list(b, "?state=open&role=sender"); len(ids) != 1 {
		t.Errorf("b has %d open transfers of its own, want 1", len(ids))
	}
	a.do("GET", "/transfers?state=lost", nil).refused(400, "invalid_request")
	a.do("GET", "/transfers?role=owner", nil).refused(400, "invalid_request")
	a.do("GET", "/transfers?after=x", nil).refused(400, "invalid_request")
	a.do("GET", "/transfers?after="+protocol.NewID().String(), nil).refused(404, "not_found")

	s.advance(2 * time.Hour)
	if ids, _ := list(a, "?state=open"); len(ids) != 0 {
		t.Errorf("%d transfers are listed as open after they ran out", len(ids))
	}
}

func TestTransferLimitPerDevice(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	s.policy(a, `pending_transfers = 1000`)
	o := a.seal(b, content{text: "x"})
	for range 60 {
		if r := a.do("POST", "/transfers", o.create); r.status >= 300 {
			t.Fatalf("refused early: %d %s", r.status, r.body)
		}
	}
	a.do("POST", "/transfers", o.create).refused(429, "rate_limited")
	b.seal(a, content{text: "x"}).open()
}

func TestUploadsAtOnce(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	o := a.seal(b, someFiles()).open()
	var started []*io.PipeWriter
	done := make(chan struct{})
	for range 16 {
		r, w := io.Pipe()
		started = append(started, w)
		req := a.request("PUT", o.path("chunks", "0"), r)
		req.Header.Set("Content-Digest", digest(o.chunks[0]))
		go func() {
			if resp, err := s.Client().Do(req); err == nil {
				resp.Body.Close()
			}
			done <- struct{}{}
		}()
		if _, err := w.Write(o.chunks[0][:1]); err != nil {
			t.Fatal(err)
		}
	}
	for tries := 0; ; tries++ { // until all of them have reached the server
		if len(s.chunkFiles()) == 16 {
			break
		}
		if tries == 1000 {
			t.Fatalf("%d uploads are under way, want 16", len(s.chunkFiles()))
		}
		time.Sleep(10 * time.Millisecond)
	}
	if r := o.put(1).refused(429, "rate_limited"); r.header.Get("Retry-After") == "" {
		t.Error("no Retry-After")
	}
	started[0].CloseWithError(io.ErrUnexpectedEOF)
	<-done
	for tries := 0; ; tries++ { // the server notices a moment later
		if r := o.put(1); r.status == 204 {
			break
		} else if tries == 1000 {
			t.Fatalf("a finished upload still counts: %d", r.status)
		}
		time.Sleep(10 * time.Millisecond)
	}
	for _, w := range started[1:] {
		w.CloseWithError(io.ErrUnexpectedEOF)
		<-done
	}
}

func TestLostChunks(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	o := a.seal(b, someFiles()).send()
	onA := a.connect()
	folder := filepath.Join(s.dir, "v1")

	// The whole folder missing is a disk that isn't there; nothing is given up.
	if err := os.Rename(folder, folder+"-away"); err != nil {
		t.Fatal(err)
	}
	b.do("GET", o.path("chunks", "0"), nil).refused(503, "unavailable")
	if err := os.Rename(folder+"-away", folder); err != nil {
		t.Fatal(err)
	}
	b.do("GET", o.path("chunks", "0"), nil).ok(200, nil)

	files, _ := filepath.Glob(filepath.Join(folder, "*", "0"))
	if len(files) != 1 {
		t.Fatalf("chunk 0 is in %v", files)
	}
	if err := os.Remove(files[0]); err != nil {
		t.Fatal(err)
	}
	b.do("GET", o.path("chunks", "0"), nil).refused(404, "not_found")
	onA.wait("transfer", object{"state": "failed", "reason": "content_lost"})
	b.do("GET", o.path("chunks", "0"), nil).refused(409, "wrong_state")
}

// What a crash can leave behind is found, and nothing else is touched.
func TestSweep(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	o := a.seal(b, someFiles()).open()
	o.put(0).ok(204, nil)
	dirs, err := filepath.Glob(filepath.Join(s.dir, "v1", "*"))
	if err != nil || len(dirs) != 1 {
		t.Fatalf("folders: %v, %v", dirs, err)
	}
	write := func(path string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("x"), 0o640); err != nil {
			t.Fatal(err)
		}
	}
	write(filepath.Join(dirs[0], "2"))             // renamed, but never recorded
	write(filepath.Join(dirs[0], "3-123.tmp"))     // may still be arriving
	write(filepath.Join(s.dir, "v1", "unrelated")) // not ours
	orphan := strings.Repeat("ab", 16) + "-" + strings.Repeat("cd", 16)
	write(filepath.Join(s.dir, "v1", orphan, "0"))

	s.v1.Cleanup(context.Background())
	if got := fmt.Sprint(s.chunkFiles()); got != "[0 3-123.tmp unrelated]" {
		t.Errorf("after the sweep: %s", got)
	}
	s.advance(59 * time.Minute)
	o.put(1).ok(204, nil)
	s.advance(2 * time.Minute)
	s.v1.Cleanup(context.Background())
	if got := fmt.Sprint(s.chunkFiles()); got != "[0 1 unrelated]" {
		t.Errorf("an hour later: %s", got)
	}
	o.put(2).ok(204, nil)
}

// The API before v1 kept each send in a folder of its own, beside v1's.
func TestOlderSendsAreRemoved(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	o := a.seal(b, someFiles()).open()
	o.put(0).ok(204, nil)

	const id = "0b9e4a6e-1111-4222-8333-0123456789ab"
	name := func(n int) string { return fmt.Sprintf("%s%02x", id[:len(id)-2], n) }
	outside := t.TempDir()
	write := func(parts ...string) string {
		t.Helper()
		path := filepath.Join(parts...)
		if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("x"), 0o640); err != nil {
			t.Fatal(err)
		}
		return path
	}
	link := func(to string, parts ...string) string {
		t.Helper()
		path := filepath.Join(parts...)
		if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(to, path); err != nil {
			t.Skipf("no symbolic links here: %v", err)
		}
		return path
	}
	write(s.dir, name(1), "files", "photo.jpg")
	write(s.dir, name(1), "files", "message.txt")
	if err := os.MkdirAll(filepath.Join(s.dir, name(2)), 0o750); err != nil { // cut off before its first file
		t.Fatal(err)
	}
	link(outside, s.dir, name(3), "files")
	link(filepath.Join(s.dir, "v1"), s.dir, name(4), "files", "v1")

	kept := []string{
		write(outside, "files", "mine.txt"),
		write(s.dir, "v1", name(5), "files", "x"),
		write(s.dir, name(6), "something else"),
		write(s.dir, name(7), "files", "x"),
		write(s.dir, name(7), "and more"),
		write(s.dir, strings.ToUpper(name(8)), "files", "x"),
		write(s.dir, strings.ReplaceAll(name(9), "-", ""), "files", "x"),
		write(s.dir, "{"+name(10)+"}", "files", "x"),
		write(s.dir, "lost+found", "x"),
		write(s.dir, name(11)),
		link(outside, s.dir, name(12)),
	}

	stopped, stop := context.WithCancel(context.Background())
	stop()
	for range 2 {
		s.v1.Run(stopped) // it's done at the start, before anything else
	}
	for n := range 5 {
		if _, err := os.Lstat(filepath.Join(s.dir, name(n))); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("%s is still there (%v)", name(n), err)
		}
	}
	for _, path := range kept {
		if _, err := os.Lstat(path); err != nil {
			t.Errorf("it removed %v", err)
		}
	}
	for n := range o.chunks[1:] {
		o.put(n+1).ok(204, nil)
	}
	o.complete().ok(200, nil)
	b.receiveAll(o.id())
}

// newServerWithEnds is a server, and what it logs about the end of a transfer.
func newServerWithEnds(t *testing.T) (*server, func(*outgoing) string) {
	var logged strings.Builder
	log, mu := newTextLog(&logged)
	s := newServer(t, func(c *v1.Config) { c.Log = log })
	return s, func(o *outgoing) string {
		t.Helper()
		mu.Lock()
		defer mu.Unlock()
		for line := range strings.Lines(logged.String()) {
			if strings.Contains(line, `msg="transfer ended"`) && strings.Contains(line, o.id().String()) {
				return line
			}
		}
		t.Fatal("the end isn't logged")
		return ""
	}
}

func TestTheRouteIsLogged(t *testing.T) {
	s, ended := newServerWithEnds(t)
	a, b := s.pair()
	open := func(direct bool, uploaded ...int) *outgoing {
		t.Helper()
		o := a.seal(b, someFiles())
		o.create["direct"] = direct
		o.open()
		for _, n := range uploaded {
			o.put(n).ok(204, nil)
		}
		return o
	}
	deliver := func(o *outgoing) {
		t.Helper()
		in := b.receive(o.id())
		in.report([2]int{0, len(o.chunks) - 1}).ok(200, nil)
		o.complete().ok(200, nil)
		in.receipt("delivered", "").ok(200, nil)
	}
	all := []int{}
	for n := range a.seal(b, someFiles()).chunks {
		all = append(all, n)
	}
	direct, both, server, fellBack := open(true), open(true, 2, 0), open(false, all...), open(true, all...)
	// The sender's own count comes too late for the log, and isn't needed.
	for _, o := range []*outgoing{direct, both, server, fellBack} {
		deliver(o)
	}
	canceled := open(true)
	b.receive(canceled.id()).report([2]int{0, 1}).ok(200, nil)
	untouched, message := open(true), a.seal(b, content{text: "x"}).send()
	for _, o := range []*outgoing{canceled, untouched} {
		a.do("POST", o.path("cancel"), nil).ok(200, nil)
	}
	b.receiveAll(message.id())
	for _, c := range []struct {
		o    *outgoing
		want string
	}{{direct, "direct"}, {both, "both"}, {server, "server"}, {fellBack, "server"}, {canceled, "direct"}, {untouched, "server"}, {message, "server"}} {
		if line := ended(c.o); !strings.Contains(line, " route="+c.want+" ") {
			t.Errorf("%q, want the route %s", line, c.want)
		}
	}
}

func TestOnlyTheSenderSetsTheRoute(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	o := a.seal(b, content{text: "x"}).send()
	long := object{"direct": strings.Repeat("x", 4<<10)}
	for _, bad := range []any{"direct", nil, []int{1}, long} {
		a.do("PATCH", o.path(), object{"route": bad}).refused(400, "invalid_request")
	}
	b.do("PATCH", o.path(), object{"route": object{"direct": 1}}).refused(403, "forbidden")
	s.addByQR(a).do("PATCH", o.path(), object{"route": object{"direct": 1}}).refused(404, "not_found")
	b.receiveAll(o.id())
	// It's counted once everything is over, too.
	if got := a.do("PATCH", o.path(), object{"route": object{"direct": 1, "server": 2}}).transfer(); got.State != "delivered" || got.Route["server"] != float64(2) {
		t.Errorf("got %+v", got)
	}
}

func TestEndedTransfersAreTimed(t *testing.T) {
	s, ended := newServerWithEnds(t)
	a, b := s.pair()
	took := func(o *outgoing, from, to int) {
		t.Helper()
		line := ended(o)
		_, rest, _ := strings.Cut(line, "duration_ms=")
		ms, err := strconv.Atoi(strings.TrimSpace(rest))
		if err != nil || ms < from || ms > to {
			t.Errorf("%q, want %d to %d ms", line, from, to)
		}
	}
	o := a.seal(b, content{text: "x"}).send()
	s.advance(90 * time.Second)
	b.receiveAll(o.id())
	took(o, 90_000, 120_000)

	o = a.seal(b, content{text: "x"}).open()
	s.advance(time.Hour)
	s.v1.Cleanup(context.Background())
	took(o, 3_600_000, 3_630_000)
}

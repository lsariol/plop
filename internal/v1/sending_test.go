package v1_test

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"testing"

	"github.com/lsariol/plop/internal/protocol"
)

func sha(b []byte) protocol.Bytes {
	sum := sha256.Sum256(b)
	return sum[:]
}

func digest(b []byte) string {
	return "sha-256=:" + base64.StdEncoding.EncodeToString(sha(b)) + ":"
}

// content is what a person sends: a message and named files.
type content struct {
	text  string
	files []file
}

type file struct {
	name string
	data []byte
}

func random(n int) []byte {
	b := make([]byte, n)
	rand.Read(b)
	return b
}

// someFiles covers the cases a transfer has to handle: several pieces, one, none, and data that compresses.
func someFiles() content {
	return content{text: "Hello", files: []file{
		{"photo.jpg", random(700 << 10)}, // three pieces, the last one short
		{"empty.txt", nil},
		{"log.txt", bytes.Repeat([]byte("the same line\n"), 40000)},
		{"exact.bin", random(256 << 10)},
	}}
}

// outgoing is a transfer as its sender saved it, sealed and ready to send or resend.
type outgoing struct {
	from    *device
	route   protocol.Route
	create  object
	chunks  [][]byte
	trailer protocol.Bytes
}

func (o *outgoing) id() protocol.ID { return o.route.Transfer }

func (o *outgoing) path(rest ...string) string {
	return "/transfers/" + strings.Join(append([]string{o.id().String()}, rest...), "/")
}

// seal prepares a transfer to another device, with its current key.
func (d *device) seal(to *device, c content) *outgoing {
	d.t.Helper()
	keys := d.find(to.id)
	return d.sealFor(keys.ID, keys.KeyStatement, c)
}

func (d *device) sealFor(to protocol.ID, keys protocol.KeyStatement, c content) *outgoing {
	d.t.Helper()
	must := func(err error) {
		d.t.Helper()
		if err != nil {
			d.t.Fatal(err)
		}
	}
	o := &outgoing{from: d, route: protocol.Route{
		Account: d.account, Transfer: protocol.NewID(), Sender: d.id, Destination: to, KeyNo: keys.KeyNo,
	}}
	m := protocol.Manifest{V: 1, CreatedAt: d.s.now().Unix(), Text: c.text, ChunkSize: protocol.MinChunkSize}
	for _, f := range c.files {
		m.Files = append(m.Files, protocol.File{Name: f.name, Size: uint64(len(f.data))})
	}
	key := protocol.NewContentKey()
	sealer := protocol.NewSealer(o.id(), key)
	sealedKey, err := protocol.SealKey(o.route, keys.EncPub, key)
	must(err)
	sealedManifest, err := m.Seal(sealer)
	must(err)

	hashes := make([][][32]byte, len(m.Files))
	size := 0
	for _, p := range m.Pieces() {
		data := c.files[p.File].data[p.Offset : p.Offset+p.Size]
		hashes[p.File] = append(hashes[p.File], protocol.PieceHash(data))
		coded, err := protocol.EncodePiece(protocol.Gzip, data)
		must(err)
		sealed := sealer.SealChunk(p.Place, coded)
		o.chunks = append(o.chunks, sealed)
		size += len(sealed)
	}
	trailer := protocol.Trailer{V: 1, Digests: []protocol.Bytes{}}
	for i, f := range m.Files {
		trailer.Digests = append(trailer.Digests, protocol.FileDigest(f.Size, hashes[i]))
	}
	o.trailer, err = trailer.Seal(sealer)
	must(err)
	o.create = object{
		"id": o.id(), "destination_id": to, "key_no": keys.KeyNo, "sealed_key": sealedKey, "sealed_manifest": sealedManifest,
		"signature": d.SignTransfer(o.route, sealedKey, sealedManifest), "chunks": len(o.chunks), "bytes": size, "direct": false,
	}
	return o
}

func (o *outgoing) open() *outgoing {
	o.from.t.Helper()
	o.from.do("POST", "/transfers", o.create).ok(201, nil)
	return o
}

func (o *outgoing) put(n int) *reply {
	o.from.t.Helper()
	return o.putBytes(n, o.chunks[n], digest(o.chunks[n]))
}

func (o *outgoing) putBytes(n int, chunk []byte, digest string) *reply {
	o.from.t.Helper()
	req := o.from.request("PUT", o.path("chunks", strconv.Itoa(n)), bytes.NewReader(chunk))
	req.Header.Set("Content-Digest", digest)
	return o.from.send(req)
}

func (o *outgoing) complete() *reply {
	o.from.t.Helper()
	return o.from.do("POST", o.path("complete"), object{"sealed_trailer": o.trailer})
}

// send uploads everything and completes.
func (o *outgoing) send() *outgoing {
	o.from.t.Helper()
	o.open()
	for n := range o.chunks {
		o.put(n).ok(204, nil)
	}
	if t := o.complete().transfer(); t.State != "ready" {
		o.from.t.Fatalf("completed as %s, want ready", t.State)
	}
	return o
}

// transfer is the server's answer, read as the protocol describes it.
type transfer struct {
	ID            protocol.ID
	SenderID      protocol.ID `json:"sender_id"`
	DestinationID protocol.ID `json:"destination_id"`
	KeyNo         uint64      `json:"key_no"`
	State         string
	Reason        *string
	Result        *string
	Receipt       *protocol.Bytes
	Chunks        uint64
	Bytes         int64
	Stored        int
	Received      int
	Direct        bool
	Route         object
	CreatedAt     string  `json:"created_at"`
	ReadyAt       *string `json:"ready_at"`
	ExpiresAt     *string `json:"expires_at"`
	FinishedAt    *string `json:"finished_at"`

	SealedKey      *protocol.Bytes `json:"sealed_key"`
	SealedManifest *protocol.Bytes `json:"sealed_manifest"`
	Signature      *protocol.Bytes
	SealedTrailer  *protocol.Bytes `json:"sealed_trailer"`
}

func (r *reply) transfer() transfer {
	r.t.Helper()
	var t transfer
	r.ok(200, &t)
	return t
}

func (d *device) transfer(id protocol.ID) transfer {
	d.t.Helper()
	return d.do("GET", "/transfers/"+id.String(), nil).transfer()
}

// incoming is a transfer on its way to being saved, checked as the protocol asks at every step.
type incoming struct {
	to       *device
	route    protocol.Route
	sealed   protocol.Bytes // the manifest, for the receipt
	sealer   *protocol.Sealer
	manifest *protocol.Manifest
	pieces   []protocol.Piece
	have     map[uint64][]byte
}

// receive fetches a transfer and opens it, having checked who sent it.
func (d *device) receive(id protocol.ID) *incoming {
	d.t.Helper()
	t := d.transfer(id)
	if t.SealedKey == nil || t.SealedManifest == nil || t.Signature == nil {
		d.t.Fatal("the destination didn't get the sealed parts")
	}
	in := &incoming{to: d, sealed: *t.SealedManifest, have: map[uint64][]byte{},
		route: protocol.Route{Account: d.account, Transfer: id, Sender: t.SenderID, Destination: d.id, KeyNo: t.KeyNo}}
	from := d.find(t.SenderID)
	if !d.trusts(from.ID) {
		d.t.Fatal("the sender isn't trusted")
	}
	if err := protocol.VerifyTransfer(in.route, from.SignPub, *t.SealedKey, *t.SealedManifest, *t.Signature); err != nil {
		d.t.Fatal(err)
	}
	key, err := protocol.OpenKey(in.route, d.Enc, *t.SealedKey)
	if err != nil {
		d.t.Fatal(err)
	}
	in.sealer = protocol.NewSealer(id, key)
	if in.manifest, err = protocol.OpenManifest(in.sealer, *t.SealedManifest); err != nil {
		d.t.Fatal(err)
	}
	if in.pieces = in.manifest.Pieces(); uint64(len(in.pieces)) != t.Chunks {
		d.t.Fatalf("the manifest has %d chunks, the transfer %d", len(in.pieces), t.Chunks)
	}
	return in
}

func (in *incoming) get(n int) *reply {
	in.to.t.Helper()
	return in.to.do("GET", fmt.Sprintf("/transfers/%s/chunks/%d", in.route.Transfer, n), nil)
}

// fetch gets one chunk and opens it; false means it isn't there yet.
func (in *incoming) fetch(n int) bool {
	in.to.t.Helper()
	r := in.get(n)
	if r.status == http.StatusNotFound {
		if r.refused(404, "not_found").header.Get("Retry-After") == "" {
			in.to.t.Fatal("a chunk that isn't there yet comes without Retry-After")
		}
		return false
	}
	r.ok(200, nil)
	if got := r.header.Get("Content-Digest"); got != digest(r.body) {
		in.to.t.Fatalf("chunk %d: Content-Digest %q doesn't match its body", n, got)
	}
	p := in.pieces[n]
	coded, err := in.sealer.OpenChunk(p.Place, r.body)
	if err != nil {
		in.to.t.Fatal(err)
	}
	data, err := protocol.DecodePiece(coded, p.Size)
	if err != nil {
		in.to.t.Fatal(err)
	}
	in.have[p.Chunk] = data
	return true
}

func (in *incoming) report(ranges ...[2]int) *reply {
	in.to.t.Helper()
	return in.to.do("POST", "/transfers/"+in.route.Transfer.String()+"/received", object{"ranges": ranges})
}

// save checks the trailer and returns the files put back together.
func (in *incoming) save() content {
	in.to.t.Helper()
	t := in.to.transfer(in.route.Transfer)
	if t.State != "ready" || t.SealedTrailer == nil {
		in.to.t.Fatalf("the transfer is %s, want ready with its trailer", t.State)
	}
	trailer, err := protocol.OpenTrailer(in.sealer, *t.SealedTrailer, len(in.manifest.Files))
	if err != nil {
		in.to.t.Fatal(err)
	}
	out := content{text: in.manifest.Text}
	hashes := make([][][32]byte, len(in.manifest.Files))
	for _, f := range in.manifest.Files {
		out.files = append(out.files, file{name: f.Name})
	}
	for _, p := range in.pieces {
		data, ok := in.have[p.Chunk]
		if !ok {
			in.to.t.Fatalf("chunk %d never came", p.Chunk)
		}
		out.files[p.File].data = append(out.files[p.File].data, data...)
		hashes[p.File] = append(hashes[p.File], protocol.PieceHash(data))
	}
	for i, f := range in.manifest.Files {
		if !bytes.Equal(protocol.FileDigest(f.Size, hashes[i]), trailer.Digests[i]) {
			in.to.t.Fatalf("%s doesn't match its digest", f.Name)
		}
	}
	return out
}

func (in *incoming) receipt(result, reason string) *reply {
	in.to.t.Helper()
	body := object{"result": result, "receipt": in.to.SignReceipt(in.route, in.sealed, result)}
	if reason != "" {
		body["reason"] = reason
	}
	return in.to.do("POST", "/transfers/"+in.route.Transfer.String()+"/receipt", body)
}

// receiveAll takes a finished transfer from start to receipt.
func (d *device) receiveAll(id protocol.ID) content {
	d.t.Helper()
	in := d.receive(id)
	for n := range in.pieces {
		if !in.fetch(n) {
			d.t.Fatalf("chunk %d isn't there", n)
		}
	}
	got := in.save()
	if t := in.receipt("delivered", "").transfer(); t.State != "delivered" {
		d.t.Fatalf("after the receipt the transfer is %s, want delivered", t.State)
	}
	return got
}

func same(t *testing.T, got, want content) {
	t.Helper()
	if got.text != want.text || len(got.files) != len(want.files) {
		t.Fatalf("got %q and %d files, want %q and %d", got.text, len(got.files), want.text, len(want.files))
	}
	for i := range want.files {
		if got.files[i].name != want.files[i].name || !bytes.Equal(got.files[i].data, want.files[i].data) {
			t.Fatalf("file %d differs", i)
		}
	}
}

// deliveredTo checks the receipt the way a sender does before it shows "Delivered".
func (o *outgoing) deliveredTo(d *device) {
	o.from.t.Helper()
	t := o.from.transfer(o.id())
	if t.State != "delivered" || t.Result == nil || t.Receipt == nil {
		o.from.t.Fatalf("the sender sees %s with result %v", t.State, t.Result)
	}
	to := o.from.find(d.id)
	if err := protocol.VerifyReceipt(o.route, to.SignPub, o.create["sealed_manifest"].(protocol.Bytes), *t.Result, *t.Receipt); err != nil {
		o.from.t.Fatal(err)
	}
	if t.SealedKey != nil || t.SealedManifest != nil || t.SealedTrailer != nil {
		o.from.t.Fatal("the sender was given sealed parts")
	}
}

package protocol

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"errors"
	"testing"
)

func identity(t *testing.T) *Identity {
	t.Helper()
	i, err := NewIdentity()
	if err != nil {
		t.Fatal(err)
	}
	return i
}

func TestTupleSeparatesFields(t *testing.T) {
	a := tuple("x", []byte("ab"), []byte("c"))
	b := tuple("x", []byte("a"), []byte("bc"))
	if bytes.Equal(a, b) {
		t.Fatal("different fields gave the same bytes")
	}
	want := "\x00\x00\x00\x09plop/v1/x\x00\x00\x00\x02ab\x00\x00\x00\x01c"
	if string(a) != want {
		t.Fatalf("tuple = %q, want %q", a, want)
	}
}

func TestBytesHasOneSpelling(t *testing.T) {
	for _, bad := range []string{`"AA=="`, `"AB"`, `"A+8A"`, `"A"`, `"AA\n"`, `" AA"`} {
		var b Bytes
		if err := json.Unmarshal([]byte(bad), &b); err == nil {
			t.Errorf("%s was accepted as %x", bad, b)
		}
	}
	var b Bytes
	if err := json.Unmarshal([]byte(`"-_8"`), &b); err != nil || !bytes.Equal(b, []byte{0xfb, 0xff}) {
		t.Fatalf("got %x, %v", b, err)
	}
}

func TestKeyStatement(t *testing.T) {
	account, other := NewID(), NewID()
	i, j := identity(t), identity(t)
	s := i.Statement(account)
	if err := s.Verify(account, i.DeviceID()); err != nil {
		t.Fatal(err)
	}
	if s.Verify(other, i.DeviceID()) == nil {
		t.Error("accepted in another account")
	}
	if s.Verify(account, j.DeviceID()) == nil {
		t.Error("accepted for another device")
	}
	swapped := s
	swapped.EncPub = j.Statement(account).EncPub
	if swapped.Verify(account, i.DeviceID()) == nil {
		t.Error("accepted with a swapped encryption key")
	}
	challenge := bytes.Repeat([]byte{7}, 32)
	proof := i.ProveRegistration(account, challenge)
	if err := VerifyRegistration(account, challenge, s, proof); err != nil {
		t.Fatal(err)
	}
	if VerifyRegistration(account, bytes.Repeat([]byte{8}, 32), s, proof) == nil {
		t.Error("a proof fits another challenge")
	}
}

// graph builds statements between named devices: "a>b" approves, "a!b" revokes.
func graph(t *testing.T, account ID, edges ...string) (map[byte]*Identity, []Statement) {
	devices := map[byte]*Identity{}
	get := func(n byte) *Identity {
		if devices[n] == nil {
			devices[n] = identity(t)
		}
		return devices[n]
	}
	var out []Statement
	for i, e := range edges {
		kind := Approval
		if e[1] == '!' {
			kind = Revocation
		}
		out = append(out, get(e[0]).State(kind, account, get(e[2]).DeviceID(), uint64(i)))
	}
	return devices, out
}

func TestTrusted(t *testing.T) {
	cases := []struct {
		name  string
		edges []string
		want  string // whom a trusts
	}{
		{"alone", []string{"b>c"}, "a"},
		{"pair", []string{"a>b", "b>a"}, "ab"},
		{"approval must come from someone I trust", []string{"b>a"}, "a"},
		{"through another device", []string{"a>b", "b>a", "b>c", "c>b"}, "abc"},
		{"revoked by me", []string{"a>b", "b>a", "a!b"}, "a"},
		{"revoked by a device I reach", []string{"a>b", "b>c", "c>d", "c!b"}, "a"},
		{"revoked, but the rest approved again first", []string{"a>b", "b>c", "a>c", "a!b"}, "ac"},
		{"a stranger can't revoke", []string{"a>b", "x!b"}, "ab"},
		{"two devices revoke each other", []string{"a>b", "a>c", "b!c", "c!b"}, "a"},
		{"a thief's second device goes with the first", []string{"a>b", "b>a", "b>x", "x>b", "a!b"}, "a"},
		{"I still trust myself when revoked", []string{"a>b", "b!a"}, "ab"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			account := NewID()
			devices, statements := graph(t, account, append(c.edges, "a!z")...)
			got := Trusted(account, devices['a'].DeviceID(), statements)
			names := ""
			for n := byte('a'); n <= 'z'; n++ {
				if devices[n] != nil && got[devices[n].DeviceID()] {
					names += string(n)
				}
			}
			if names != c.want {
				t.Fatalf("trusted = %q, want %q", names, c.want)
			}
		})
	}
}

func TestTrustedIgnoresForgeries(t *testing.T) {
	account := NewID()
	devices, statements := graph(t, account, "a>b", "x>x")
	a, x := devices['a'].DeviceID(), devices['x']
	forged := x.State(Approval, account, x.DeviceID(), 1)
	forged.By = a
	elsewhere := devices['a'].State(Approval, NewID(), x.DeviceID(), 1)
	got := Trusted(account, a, append(statements, forged, elsewhere))
	if got[x.DeviceID()] {
		t.Fatal("a forged approval was believed")
	}
	// The server claims a's ID with a key that isn't a's, or a's key on someone else's signature.
	for _, key := range []Bytes{Bytes(x.SignPub()), Bytes(devices['a'].SignPub())} {
		forged.SignPub = key
		if len(Trusted(account, a, []Statement{forged})) != 1 {
			t.Fatal("a statement a didn't sign was believed")
		}
	}
}

func TestPairing(t *testing.T) {
	account, pairing, a, b := NewID(), NewID(), NewID(), NewID()
	s := NewPairingSecret()
	mac := s.MAC(account, pairing, a, b)
	if !s.VerifyMAC(account, pairing, a, b, mac) {
		t.Fatal("the MAC doesn't verify")
	}
	if s.VerifyMAC(account, pairing, b, a, mac) || NewPairingSecret().VerifyMAC(account, pairing, a, b, mac) {
		t.Fatal("the MAC fits other devices or another secret")
	}
	if bytes.Equal(s.JoinToken(pairing), s.derive(pairing, "pair-mac")) {
		t.Fatal("the server's token is the MAC key")
	}
}

func route(from, to *Identity) Route {
	return Route{Account: NewID(), Transfer: NewID(), Sender: from.DeviceID(), Destination: to.DeviceID(), KeyNo: to.KeyNo}
}

func TestSealedKeyIsBoundToItsRoute(t *testing.T) {
	from, to := identity(t), identity(t)
	r, key := route(from, to), NewContentKey()
	sealed, err := SealKey(r, to.Enc.PublicKey().Bytes(), key)
	if err != nil {
		t.Fatal(err)
	}
	if len(sealed) != SealedKeySize {
		t.Fatalf("sealed key has %d bytes", len(sealed))
	}
	if got, err := OpenKey(r, to.Enc, sealed); err != nil || got != key {
		t.Fatalf("open: %v", err)
	}
	for name, change := range map[string]func(*Route){
		"account":     func(r *Route) { r.Account = NewID() },
		"transfer":    func(r *Route) { r.Transfer = NewID() },
		"sender":      func(r *Route) { r.Sender = NewID() },
		"destination": func(r *Route) { r.Destination = NewID() },
		"key number":  func(r *Route) { r.KeyNo++ },
	} {
		moved := r
		change(&moved)
		if _, err := OpenKey(moved, to.Enc, sealed); !errors.Is(err, ErrOpen) {
			t.Errorf("another %s: %v", name, err)
		}
		if VerifyTransfer(moved, from.SignPub(), sealed, nil, from.SignTransfer(r, sealed, nil)) == nil {
			t.Errorf("a signature fits another %s", name)
		}
		// A receipt doesn't name the key: it's about the transfer, not how it was sealed.
		if name != "key number" && VerifyReceipt(moved, to.SignPub(), nil, "delivered", to.SignReceipt(r, nil, "delivered")) == nil {
			t.Errorf("a receipt fits another %s", name)
		}
	}
	if VerifyReceipt(r, to.SignPub(), nil, "delivered", to.SignReceipt(r, nil, "declined")) == nil {
		t.Error("a receipt fits another result")
	}
	if VerifyReceipt(r, to.SignPub(), []byte("other"), "delivered", to.SignReceipt(r, nil, "delivered")) == nil {
		t.Error("a receipt fits other content")
	}
}

func TestChunksStayInPlace(t *testing.T) {
	s := NewSealer(NewID(), NewContentKey())
	at := Place{Chunk: 3, File: 1, Piece: 2}
	sealed := s.SealChunk(at, []byte("data"))
	if len(sealed) != 4+SealOverhead {
		t.Fatalf("sealed to %d bytes", len(sealed))
	}
	if got, err := s.OpenChunk(at, sealed); err != nil || string(got) != "data" {
		t.Fatalf("open: %q, %v", got, err)
	}
	for _, p := range []Place{{4, 1, 2, false}, {3, 0, 2, false}, {3, 1, 1, false}, {3, 1, 2, true}} {
		if _, err := s.OpenChunk(p, sealed); !errors.Is(err, ErrOpen) {
			t.Errorf("opened at %+v", p)
		}
	}
	if _, err := s.OpenChunk(at, sealed[:len(sealed)-1]); !errors.Is(err, ErrOpen) {
		t.Error("opened when cut short")
	}
	if bytes.Equal(sealed, s.SealChunk(at, []byte("data"))) {
		t.Error("sealing twice repeated the nonce")
	}
	if _, err := s.OpenManifest(sealed); !errors.Is(err, ErrOpen) {
		t.Error("a chunk opened as a manifest")
	}
}

func TestManifestPieces(t *testing.T) {
	m := Manifest{V: 1, ChunkSize: MinChunkSize, Files: []File{
		{Name: "exact", Size: 2 * MinChunkSize}, {Name: "empty"}, {Name: "over", Size: MinChunkSize + 1}}}
	got := m.Pieces()
	want := []Piece{
		{Place{0, 0, 0, false}, 0, MinChunkSize},
		{Place{1, 0, 1, true}, MinChunkSize, MinChunkSize},
		{Place{2, 2, 0, false}, 0, MinChunkSize},
		{Place{3, 2, 1, true}, MinChunkSize, 1},
	}
	if len(got) != len(want) || uint64(len(got)) != m.Chunks() {
		t.Fatalf("%d pieces, Chunks says %d, want %d", len(got), m.Chunks(), len(want))
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("piece %d = %+v, want %+v", i, got[i], want[i])
		}
	}
}

func TestManifestSealing(t *testing.T) {
	s := NewSealer(NewID(), NewContentKey())
	m := Manifest{V: 1, CreatedAt: 1, Text: "héllo", Tags: []string{"Work"}, ChunkSize: DefaultChunkSize}
	sealed, err := m.Seal(s)
	if err != nil {
		t.Fatal(err)
	}
	got, err := OpenManifest(s, sealed)
	if err != nil || got.Text != m.Text {
		t.Fatalf("open: %+v, %v", got, err)
	}
	for name, plain := range map[string]string{
		"newer version":   `{"v":2,"chunk_size":4194304,"text":"x"}`,
		"odd chunk size":  `{"v":1,"chunk_size":4194305,"text":"x"}`,
		"empty":           `{"v":1,"chunk_size":4194304}`,
		"too many chunks": `{"v":1,"chunk_size":262144,"files":[{"name":"x","size":1125899906842624}]}`,
		"huge file":       `{"v":1,"chunk_size":4194304,"files":[{"name":"x","size":9007199254740994}]}`,
	} {
		if _, err := OpenManifest(s, s.SealManifest([]byte(plain))); err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
}

func TestPieceCodecs(t *testing.T) {
	text := bytes.Repeat([]byte("plop "), 1000)
	random := make([]byte, 5000)
	rand.Read(random)
	for _, c := range []struct {
		data []byte
		want Codec
	}{{text, Gzip}, {random, Stored}} {
		coded, err := EncodePiece(Gzip, c.data)
		if err != nil || Codec(coded[0]) != c.want {
			t.Fatalf("codec %d, %v; want %d", coded[0], err, c.want)
		}
		if got, err := DecodePiece(coded, uint64(len(c.data))); err != nil || !bytes.Equal(got, c.data) {
			t.Fatalf("decode: %v", err)
		}
		for _, size := range []uint64{0, uint64(len(c.data)) - 1, uint64(len(c.data)) + 1} {
			if _, err := DecodePiece(coded, size); err == nil {
				t.Errorf("accepted as %d bytes", size)
			}
		}
	}
	one, _ := EncodePiece(Gzip, text)
	for name, extra := range map[string][]byte{"another member": one[1:], "junk": []byte("junk")} {
		if _, err := DecodePiece(append(bytes.Clone(one), extra...), uint64(len(text))); err == nil {
			t.Errorf("%s after the end was accepted", name)
		}
	}
	if _, err := DecodePiece([]byte{9, 1}, 1); err == nil {
		t.Error("an unknown codec was accepted")
	}
	if _, err := DecodePiece(nil, 0); err == nil {
		t.Error("an empty chunk was accepted")
	}
}

func TestTrailerCountsFiles(t *testing.T) {
	s := NewSealer(NewID(), NewContentKey())
	tr := Trailer{V: 1, Digests: []Bytes{FileDigest(0, nil)}}
	sealed, err := tr.Seal(s)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := OpenTrailer(s, sealed, 1); err != nil {
		t.Fatal(err)
	}
	if _, err := OpenTrailer(s, sealed, 2); err == nil {
		t.Error("accepted for two files")
	}
}

// A newer version may change any field but v.
func TestNewerVersions(t *testing.T) {
	s := NewSealer(NewID(), NewContentKey())
	newer := []byte(`{"v":2,"files":"elsewhere","digests":7}`)
	if _, err := OpenManifest(s, s.SealManifest(newer)); !errors.Is(err, ErrVersion) {
		t.Errorf("a newer manifest: %v", err)
	}
	if _, err := OpenTrailer(s, s.SealTrailer(newer), 1); !errors.Is(err, ErrVersion) {
		t.Errorf("a newer trailer: %v", err)
	}
}

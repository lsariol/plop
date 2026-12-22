package protocol

import (
	"bytes"
	"crypto/ecdh"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/json"
	"flag"
	"os"
	"reflect"
	"testing"
)

var update = flag.Bool("update", false, "write new vectors to protocol/vectors/v1.json")

const vectorsPath = "../../protocol/vectors/v1.json"

// vectors is what every implementation of the protocol is tested against. Sealing is random, so
// sealed values are to be opened; everything else must come out the same.
type vectors struct {
	About     string         `json:"about"`
	Encoding  []tupleVector  `json:"encoding"`
	Devices   []deviceVector `json:"devices"`
	Trust     []trustVector  `json:"trust"`
	PairingQR pairingVector  `json:"pairing_qr"`
	SAS       sasVector      `json:"sas"`
	Transfer  transferVector `json:"transfer"`
}

type tupleVector struct {
	Label  string  `json:"label"`
	Fields []Bytes `json:"fields"`
	Out    Bytes   `json:"out"`
}

type deviceVector struct {
	Name      string       `json:"name"`
	SignSeed  Bytes        `json:"sign_seed"`
	EncPriv   Bytes        `json:"enc_priv"`
	DeviceID  ID           `json:"device_id"`
	Account   ID           `json:"account_id"`
	Statement KeyStatement `json:"statement"`
	Challenge Bytes        `json:"challenge"`
	Proof     Bytes        `json:"proof"`
}

type trustVector struct {
	Name       string      `json:"name"`
	Account    ID          `json:"account_id"`
	Me         ID          `json:"me"`
	Statements []Statement `json:"statements"`
	Trusted    []ID        `json:"trusted"`
}

type pairingVector struct {
	Account   ID     `json:"account_id"`
	Pairing   ID     `json:"pairing_id"`
	A         ID     `json:"a"`
	B         ID     `json:"b"`
	Secret    Bytes  `json:"secret"`
	Link      string `json:"link"`
	JoinToken Bytes  `json:"join_token"`
	MAC       Bytes  `json:"mac"`
}

type sasVector struct {
	Account    ID     `json:"account_id"`
	A          ID     `json:"a"`
	B          ID     `json:"b"`
	NonceA     Bytes  `json:"nonce_a"`
	NonceB     Bytes  `json:"nonce_b"`
	Commitment Bytes  `json:"commitment"`
	Code       string `json:"code"`
}

type transferVector struct {
	Account        ID            `json:"account_id"`
	Transfer       ID            `json:"transfer_id"`
	Sender         string        `json:"sender"` // names in devices
	Destination    string        `json:"destination"`
	KeyNo          uint64        `json:"key_no"`
	ContentKey     Bytes         `json:"content_key"`
	SealedKey      Bytes         `json:"sealed_key"`
	Manifest       string        `json:"manifest"` // the exact JSON that was sealed
	SealedManifest Bytes         `json:"sealed_manifest"`
	SenderSig      Bytes         `json:"sender_sig"`
	Chunks         []chunkVector `json:"chunks"`
	Trailer        string        `json:"trailer"`
	SealedTrailer  Bytes         `json:"sealed_trailer"`
	Receipt        Bytes         `json:"receipt"` // for "delivered"
}

type chunkVector struct {
	Chunk  uint64 `json:"chunk"`
	File   uint64 `json:"file"`
	Piece  uint64 `json:"piece"`
	Last   bool   `json:"last"`
	Fill   string `json:"fill"` // the piece is this text, repeated up to size
	Size   uint64 `json:"size"`
	SHA256 Bytes  `json:"sha256"`
	Sealed Bytes  `json:"sealed"`
}

func (c chunkVector) data() []byte {
	return bytes.Repeat([]byte(c.Fill), int(c.Size)/len(c.Fill)+1)[:c.Size]
}

func (d deviceVector) identity(t *testing.T) *Identity {
	t.Helper()
	enc, err := ecdh.X25519().NewPrivateKey(d.EncPriv)
	if err != nil {
		t.Fatal(err)
	}
	return &Identity{Sign: ed25519.NewKeyFromSeed(d.SignSeed), Enc: enc, KeyNo: d.Statement.KeyNo}
}

// fixed returns the same bytes for the same name, so updating changes only what has to.
func fixed(name string, n int) []byte {
	sum := sha256.Sum256([]byte("plop test vector: " + name))
	return sum[:n]
}

func makeVectors(t *testing.T) vectors {
	account := ID(fixed("account", 16))
	v := vectors{About: "Made by `go test ./internal/protocol -update`. Binary values are unpadded base64url. The keys are public: never use them."}

	for _, c := range []struct {
		label  string
		fields []Bytes
	}{{"empty", nil}, {"example", []Bytes{{}, {1, 2, 3}, u64(258)}}} {
		raw := make([][]byte, len(c.fields))
		for i := range c.fields {
			raw[i] = c.fields[i]
		}
		v.Encoding = append(v.Encoding, tupleVector{c.label, append([]Bytes{}, c.fields...), tuple(c.label, raw...)})
	}

	ids := map[string]*Identity{}
	for i, name := range []string{"pc", "phone", "laptop"} {
		d := deviceVector{Name: name, SignSeed: fixed(name+" sign", 32), EncPriv: fixed(name+" enc", 32),
			Account: account, Challenge: fixed(name+" challenge", 32)}
		d.Statement.KeyNo = uint64(i + 1)
		id := d.identity(t)
		ids[name] = id
		d.DeviceID, d.Statement, d.Proof = id.DeviceID(), id.Statement(account), id.ProveRegistration(account, d.Challenge)
		v.Devices = append(v.Devices, d)
	}

	say := func(kind StatementKind, by, about string, at uint64) Statement {
		return ids[by].State(kind, account, ids[about].DeviceID(), at)
	}
	forged := say(Approval, "laptop", "laptop", 5)
	forged.By = ids["pc"].DeviceID()
	for _, c := range []struct {
		name       string
		statements []Statement
	}{
		{"nothing is approved", nil},
		{"through another device", []Statement{say(Approval, "pc", "phone", 1), say(Approval, "phone", "laptop", 2)}},
		{"approved by a stranger", []Statement{say(Approval, "laptop", "pc", 1)}},
		{"revoked by a trusted device", []Statement{say(Approval, "pc", "phone", 1), say(Approval, "pc", "laptop", 2), say(Revocation, "laptop", "phone", 3)}},
		{"what a revoked device approved", []Statement{say(Approval, "pc", "phone", 1), say(Approval, "phone", "laptop", 2), say(Revocation, "pc", "phone", 3)}},
		{"revoked by a stranger", []Statement{say(Approval, "pc", "phone", 1), say(Revocation, "laptop", "phone", 2)}},
		{"a forged approval", []Statement{forged}},
	} {
		tv := trustVector{Name: c.name, Account: account, Me: ids["pc"].DeviceID(), Statements: append([]Statement{}, c.statements...)}
		trusted := Trusted(account, tv.Me, c.statements)
		for _, d := range v.Devices {
			if trusted[d.DeviceID] {
				tv.Trusted = append(tv.Trusted, d.DeviceID)
			}
		}
		v.Trust = append(v.Trust, tv)
	}

	pc, phone := ids["pc"].DeviceID(), ids["phone"].DeviceID()
	secret, pairing := PairingSecret(fixed("pairing secret", 16)), ID(fixed("pairing", 16))
	v.PairingQR = pairingVector{account, pairing, pc, phone, secret[:], PairingLink("https://plop.example", pairing, secret, pc),
		secret.JoinToken(pairing), secret.MAC(account, pairing, pc, phone)}
	na, nb := fixed("nonce a", 32), fixed("nonce b", 32)
	v.SAS = sasVector{account, pc, phone, na, nb, SASCommitment(account, pc, phone, na), SASCode(account, pc, phone, na, nb)}

	v.Transfer = makeTransfer(t, account, ids["phone"], ids["pc"])
	return v
}

func makeTransfer(t *testing.T, account ID, from, to *Identity) transferVector {
	r := Route{account, ID(fixed("transfer", 16)), from.DeviceID(), to.DeviceID(), to.KeyNo}
	key := ContentKey(fixed("content key", 32))
	s := NewSealer(r.Transfer, key)
	v := transferVector{Account: account, Transfer: r.Transfer, Sender: "phone", Destination: "pc", KeyNo: r.KeyNo, ContentKey: key[:]}
	check := func(err error) {
		if err != nil {
			t.Fatal(err)
		}
	}

	var err error
	v.SealedKey, err = SealKey(r, to.Enc.PublicKey().Bytes(), key)
	check(err)
	m := Manifest{V: 1, CreatedAt: 1798000000, Text: "Two files and a héllo", Tags: []string{"Work"}, ChunkSize: MinChunkSize, Files: []File{
		{Name: "notes.txt", Size: MinChunkSize + 10, Type: "text/plain", ModifiedAt: 1797999999}, {Name: "empty.bin"}}}
	plain, err := json.Marshal(m)
	check(err)
	v.Manifest, v.SealedManifest = string(plain), s.SealManifest(plain)
	v.SenderSig = from.SignTransfer(r, v.SealedKey, v.SealedManifest)

	hashes := make([][][32]byte, len(m.Files))
	for _, p := range m.Pieces() {
		c := chunkVector{Chunk: p.Chunk, File: p.File, Piece: p.Piece, Last: p.Last, Fill: "plop! ", Size: p.Size}
		h := PieceHash(c.data())
		c.SHA256 = h[:]
		hashes[p.File] = append(hashes[p.File], h)
		coded, err := EncodePiece(Gzip, c.data())
		check(err)
		c.Sealed = s.SealChunk(p.Place, coded)
		v.Chunks = append(v.Chunks, c)
	}
	tr := Trailer{V: 1}
	for i, f := range m.Files {
		tr.Digests = append(tr.Digests, FileDigest(f.Size, hashes[i]))
	}
	plain, err = json.Marshal(tr)
	check(err)
	v.Trailer, v.SealedTrailer = string(plain), s.SealTrailer(plain)
	v.Receipt = to.SignReceipt(r, v.SealedManifest, "delivered")
	return v
}

func TestVectors(t *testing.T) {
	want := makeVectors(t)
	if *update {
		out, err := json.MarshalIndent(want, "", "  ")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(vectorsPath, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	raw, err := os.ReadFile(vectorsPath)
	if err != nil {
		t.Fatal(err)
	}
	var got vectors
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatal(err)
	}
	openTransfer(t, got)

	// What's sealed is random, and so are the signatures over it.
	for _, v := range []*vectors{&got, &want} {
		v.Transfer.SealedKey, v.Transfer.SealedManifest, v.Transfer.SealedTrailer, v.Transfer.SenderSig, v.Transfer.Receipt = nil, nil, nil, nil, nil
		for i := range v.Transfer.Chunks {
			v.Transfer.Chunks[i].Sealed = nil
		}
	}
	a, _ := json.Marshal(got)
	b, _ := json.Marshal(want)
	if !bytes.Equal(a, b) {
		t.Fatal("the protocol no longer matches its vectors: a change here breaks every other client")
	}
}

// openTransfer receives the stored transfer the way a client does.
func openTransfer(t *testing.T, v vectors) {
	t.Helper()
	devices := map[string]*Identity{}
	for _, d := range v.Devices {
		devices[d.Name] = d.identity(t)
	}
	x := v.Transfer
	from, to := devices[x.Sender], devices[x.Destination]
	r := Route{x.Account, x.Transfer, from.DeviceID(), to.DeviceID(), x.KeyNo}
	if err := VerifyTransfer(r, from.SignPub(), x.SealedKey, x.SealedManifest, x.SenderSig); err != nil {
		t.Fatal(err)
	}
	key, err := OpenKey(r, to.Enc, x.SealedKey)
	if err != nil {
		t.Fatal(err)
	}
	s := NewSealer(r.Transfer, key)
	m, err := OpenManifest(s, x.SealedManifest)
	if err != nil {
		t.Fatal(err)
	}
	pieces := m.Pieces()
	if len(pieces) != len(x.Chunks) {
		t.Fatalf("%d chunks, want %d", len(x.Chunks), len(pieces))
	}
	hashes := make([][][32]byte, len(m.Files))
	for i, p := range pieces {
		coded, err := s.OpenChunk(p.Place, x.Chunks[i].Sealed)
		if err != nil {
			t.Fatal(err)
		}
		data, err := DecodePiece(coded, p.Size)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(data, x.Chunks[i].data()) {
			t.Fatalf("chunk %d holds something else", i)
		}
		hashes[p.File] = append(hashes[p.File], PieceHash(data))
	}
	tr, err := OpenTrailer(s, x.SealedTrailer, len(m.Files))
	if err != nil {
		t.Fatal(err)
	}
	for i, f := range m.Files {
		if !reflect.DeepEqual(tr.Digests[i], FileDigest(f.Size, hashes[i])) {
			t.Errorf("the digest of %s doesn't match", f.Name)
		}
	}
	if err := VerifyReceipt(r, to.SignPub(), x.SealedManifest, "delivered", x.Receipt); err != nil {
		t.Fatal(err)
	}
}

// pc stands in for PCs in the browser tests: devices made with the Go protocol package, driven over HTTP.
package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"github.com/lsariol/plop/internal/protocol"
)

type object = map[string]any

type wireDevice struct {
	ID    protocol.ID `json:"id"`
	Name  string      `json:"name"`
	State string      `json:"state"`
	protocol.KeyStatement
}

type step struct {
	Step      string              `json:"step"`
	From      protocol.ID         `json:"from"`
	PairingID protocol.ID         `json:"pairing_id"`
	MAC       protocol.Bytes      `json:"mac"`
	Commit    protocol.Bytes      `json:"commit"`
	Nonce     protocol.Bytes      `json:"nonce"`
	Approval  *protocol.Statement `json:"approval"`
}

type gotFile struct {
	Name   string `json:"name"`
	Size   uint64 `json:"size"`
	SHA256 string `json:"sha256"`
	Type   string `json:"type"`
}

type got struct {
	Text  string    `json:"text"`
	Tags  []string  `json:"tags"`
	Files []gotFile `json:"files"`
	From  string    `json:"from"`
}

type pc struct {
	*protocol.Identity
	base, ip, token, name string
	id, account           protocol.ID
	mu                    sync.Mutex
	statements            map[string]protocol.Statement
	pairing               protocol.ID
	secret                protocol.PairingSecret
	received              []got
	problems              []string
	done                  map[protocol.ID]bool
	mode                  string   // "", "decline", "fail", "damaged", "hold", "slow" or "late"
	unconfirmed           []func() // receipts that "confirm" sends
	ws                    *websocket.Conn
	nonces                map[protocol.ID][]byte
	online                bool
	sent                  map[string]*sending
}

// sending is a transfer from this PC.
type sending struct {
	route          protocol.Route
	sealer         *protocol.Sealer
	manifest       protocol.Manifest
	sealedManifest protocol.Bytes
	contents       []content
	pieces         []protocol.Piece
	next           int
	hashes         [][][32]byte
	out            []gotFile
}

type content struct {
	Data string `json:"data"` // base64, or made up from the seed
	Seed byte   `json:"seed"`
	data []byte
}

// piece returns part of a file that is never whole in memory.
func (c *content) piece(offset, size uint64) []byte {
	if c.Data != "" {
		if c.data == nil {
			c.data, _ = base64.StdEncoding.DecodeString(c.Data)
		}
		return c.data[offset : offset+size]
	}
	out := make([]byte, size)
	x := (offset+1)*0x9E3779B97F4A7C15 + uint64(c.Seed)
	for i := range out {
		if i%8 == 0 {
			x ^= x << 13
			x ^= x >> 7
			x ^= x << 17
		}
		out[i] = byte(x >> (8 * (i % 8)))
	}
	return out
}

// send makes a transfer of whatever the test wants, right or not, and uploads it up to the chunk "until".
func (d *pc) send(to protocol.ID, in map[string]string) any {
	var spec struct {
		Text      string
		Tags      []string
		Files     []protocol.File
		Contents  []content
		V         int
		ChunkSize uint64 `json:"chunk_size"`
	}
	if err := json.Unmarshal([]byte(in["content"]), &spec); err != nil {
		panic(err)
	}
	if spec.V == 0 {
		spec.V = 1
	}
	if spec.ChunkSize == 0 {
		spec.ChunkSize = 4 << 20
	}
	dest := d.find(to)
	s := &sending{contents: spec.Contents}
	s.manifest = protocol.Manifest{V: spec.V, CreatedAt: time.Now().Unix(), Text: spec.Text, Tags: spec.Tags, ChunkSize: spec.ChunkSize, Files: spec.Files}
	plain, _ := json.Marshal(s.manifest)
	var transfer protocol.ID
	copy(transfer[:], fresh())
	key := protocol.NewContentKey()
	s.route = protocol.Route{Account: d.account, Transfer: transfer, Sender: d.id, Destination: to, KeyNo: dest.KeyNo}
	s.sealer = protocol.NewSealer(transfer, key)
	sealedKey, err := protocol.SealKey(s.route, dest.EncPub, key)
	if err != nil {
		panic(err)
	}
	s.sealedManifest = s.sealer.SealManifest(plain)
	sig := d.SignTransfer(s.route, sealedKey, s.sealedManifest)
	if in["break"] == "signature" {
		sig[3] ^= 1
	}
	s.pieces = s.manifest.Pieces()
	s.hashes = make([][][32]byte, len(s.manifest.Files))
	total := uint64(0)
	for _, p := range s.pieces {
		total += p.Size + 1 + 40
	}
	d.do("POST", "/transfers", object{"id": transfer, "destination_id": to, "key_no": dest.KeyNo, "sealed_key": sealedKey, "sealed_manifest": s.sealedManifest,
		"signature": sig, "chunks": len(s.pieces), "bytes": total, "direct": false}, nil)
	if d.sent == nil {
		d.sent = map[string]*sending{}
	}
	d.sent[transfer.String()] = s
	until := len(s.pieces)
	if in["until"] != "" {
		fmt.Sscan(in["until"], &until)
	}
	d.upload(s, until, in["break"])
	if in["until"] == "" {
		d.finish(transfer.String(), in["break"])
	}
	return object{"transfer": transfer}
}

func (d *pc) upload(s *sending, until int, broken string) {
	for ; s.next < until; s.next++ {
		p := s.pieces[s.next]
		data := s.contents[p.File].piece(p.Offset, p.Size)
		s.hashes[p.File] = append(s.hashes[p.File], protocol.PieceHash(data))
		coded, _ := protocol.EncodePiece(protocol.Gzip, data)
		switch broken {
		case "size":
			coded = append([]byte{0}, data[1:]...)
		case "gzip-size":
			coded, _ = protocol.EncodePiece(protocol.Gzip, append(data, make([]byte, 50<<20)...))
		case "gzip":
			coded = append([]byte{1}, data...)
		case "codec":
			coded = append([]byte{9}, data...)
		}
		place := p.Place
		if broken == "place" {
			place.Piece++
		}
		sealed := s.sealer.SealChunk(place, coded)
		sum := sha256.Sum256(sealed)
		req, _ := http.NewRequest("PUT", fmt.Sprintf("%s/api/v1/transfers/%s/chunks/%d", d.base, s.route.Transfer, p.Chunk), bytes.NewReader(sealed))
		req.Header.Set("Plop-Client", "desktop/0.1.0")
		req.Header.Set("CF-Connecting-IP", d.ip)
		req.Header.Set("Authorization", "Bearer "+d.token)
		req.Header.Set("Content-Digest", "sha-256=:"+base64.StdEncoding.EncodeToString(sum[:])+":")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			panic(err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode == 429 { // Relay is full until the destination took some
			s.hashes[p.File] = s.hashes[p.File][:len(s.hashes[p.File])-1]
			s.next--
			time.Sleep(300 * time.Millisecond)
			continue
		}
		if resp.StatusCode >= 300 {
			panic(fmt.Errorf("chunk %d: %d %s", p.Chunk, resp.StatusCode, body))
		}
	}
}

func (d *pc) finish(transfer, broken string) {
	s := d.sent[transfer]
	d.upload(s, len(s.pieces), broken)
	t := protocol.Trailer{V: 1, Digests: []protocol.Bytes{}}
	for i, f := range s.manifest.Files {
		t.Digests = append(t.Digests, protocol.FileDigest(f.Size, s.hashes[i]))
	}
	switch broken {
	case "digest":
		t.Digests[0][0] ^= 1
	case "trailer":
		t.Digests = append(t.Digests, make([]byte, 32))
	}
	plain, _ := json.Marshal(t)
	d.do("POST", "/transfers/"+transfer+"/complete", object{"sealed_trailer": s.sealer.SealTrailer(plain)}, nil)
}

var (
	base    = os.Args[1]
	mu      sync.Mutex
	pcs     = map[string]*pc{}
	counter int
)

type apiError struct {
	Status        int
	Code, Message string
}

func (e apiError) Error() string { return fmt.Sprintf("%d %s %s", e.Status, e.Code, e.Message) }

func (d *pc) raw(method, path string, body io.Reader) (int, http.Header, []byte) {
	req, err := http.NewRequest(method, d.base+"/api/v1"+path, body)
	if err != nil {
		panic(err)
	}
	req.Header.Set("Plop-Client", "desktop/0.1.0")
	req.Header.Set("CF-Connecting-IP", d.ip)
	if d.token != "" {
		req.Header.Set("Authorization", "Bearer "+d.token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		panic(err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		panic(err)
	}
	return resp.StatusCode, resp.Header, data
}

func (d *pc) do(method, path string, body, out any) {
	var r io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			panic(err)
		}
		r = bytes.NewReader(b)
	}
	status, _, data := d.raw(method, path, r)
	if status >= 300 {
		var e struct{ Error apiError }
		json.Unmarshal(data, &e)
		e.Error.Status = status
		panic(e.Error)
	}
	if out != nil {
		if err := json.Unmarshal(data, out); err != nil {
			panic(err)
		}
	}
}

func (d *pc) signIn(path string, body object) {
	body["transport"] = "bearer"
	var a struct{ Token string }
	d.do("POST", path, body, &a)
	d.token = a.Token
	var c struct {
		Challenge protocol.Bytes
		AccountID protocol.ID `json:"account_id"`
	}
	d.do("POST", "/auth/challenge", nil, &c)
	d.account = c.AccountID
	k := d.Statement(d.account)
	d.do("POST", "/devices", object{
		"kind": "desktop", "platform": "windows", "name": d.name,
		"capabilities": object{"protocol": 1, "codecs": []string{"stored", "gzip"}, "receive": true, "direct": false, "max_file_bytes": nil},
		"sign_pub":     k.SignPub, "enc_pub": k.EncPub, "key_no": k.KeyNo, "key_sig": k.Sig,
		"challenge": c.Challenge, "proof": d.ProveRegistration(d.account, c.Challenge),
	}, &a)
	if a.Token != "" {
		d.token = a.Token
	}
}

func (d *pc) devices() []wireDevice {
	var list struct {
		Devices    []wireDevice
		Statements []protocol.Statement
	}
	d.do("GET", "/devices", nil, &list)
	for _, s := range list.Statements {
		if s.Verify(d.account) == nil {
			d.statements[string(s.Kind)+s.By.String()+s.Subject.String()] = s
		}
	}
	return list.Devices
}

func (d *pc) find(id protocol.ID) wireDevice {
	for _, o := range d.devices() {
		if o.ID == id {
			if err := o.Verify(d.account, id); err != nil {
				panic(err)
			}
			return o
		}
	}
	panic(fmt.Errorf("no device %s", id))
}

func (d *pc) trusts(id protocol.ID) bool {
	d.devices()
	var all []protocol.Statement
	for _, s := range d.statements {
		all = append(all, s)
	}
	return protocol.Trusted(d.account, d.id, all)[id]
}

func (d *pc) say(kind protocol.StatementKind, id protocol.ID) protocol.Statement {
	s := d.State(kind, d.account, id, uint64(time.Now().Unix()))
	d.statements[string(s.Kind)+s.By.String()+s.Subject.String()] = s
	return s
}

func messages(id protocol.ID) string { return "/pairings/requests/" + id.String() + "/messages" }

func (d *pc) steps(id protocol.ID) []step {
	var list struct{ Messages []step }
	d.do("GET", messages(id), nil, &list)
	return list.Messages
}

func (d *pc) awaitStep(id protocol.ID, name string) step {
	for range 100 {
		for _, s := range d.steps(id) {
			if s.Step == name && s.From != d.id {
				return s
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	panic(fmt.Errorf("no %s came", name))
}

func (d *pc) connect() {
	if d.ws != nil {
		return
	}
	u := "ws" + strings.TrimPrefix(d.base, "http") + "/api/v1/events"
	ws, _, err := websocket.DefaultDialer.Dial(u, http.Header{"Authorization": {"Bearer " + d.token}, "Plop-Client": {"desktop/0.1.0"}, "CF-Connecting-IP": {d.ip}})
	if err != nil {
		d.problems = append(d.problems, "events: "+err.Error())
		return
	}
	d.ws = ws
	go func() {
		for {
			if _, _, err := ws.ReadMessage(); err != nil {
				d.mu.Lock()
				if d.ws == ws {
					d.ws = nil
				}
				d.mu.Unlock()
				return
			}
		}
	}()
}

type transfer struct {
	ID            protocol.ID
	SenderID      protocol.ID    `json:"sender_id"`
	KeyNo         uint64         `json:"key_no"`
	SealedKey     protocol.Bytes `json:"sealed_key"`
	SealedMan     protocol.Bytes `json:"sealed_manifest"`
	Signature     protocol.Bytes
	SealedTrailer protocol.Bytes `json:"sealed_trailer"`
}

func (d *pc) receive(id protocol.ID) {
	var t transfer
	d.do("GET", "/transfers/"+id.String(), nil, &t)
	r := protocol.Route{Account: d.account, Transfer: id, Sender: t.SenderID, Destination: d.id, KeyNo: t.KeyNo}
	if !d.trusts(t.SenderID) {
		panic(fmt.Errorf("the sender isn't trusted"))
	}
	from := d.find(t.SenderID)
	if err := protocol.VerifyTransfer(r, from.SignPub, t.SealedKey, t.SealedMan, t.Signature); err != nil {
		panic(err)
	}
	result, reason := "delivered", ""
	if d.mode == "decline" {
		result = "declined"
	}
	if d.mode == "fail" {
		result, reason = "failed", "a_reason_from_the_future"
	}
	if d.mode == "damaged" {
		result, reason = "failed", "digest_mismatch"
	}
	if result == "delivered" {
		key, err := protocol.OpenKey(r, d.Enc, t.SealedKey)
		if err != nil {
			panic(err)
		}
		s := protocol.NewSealer(id, key)
		m, err := protocol.OpenManifest(s, t.SealedMan)
		if err != nil {
			panic(err)
		}
		trailer, err := protocol.OpenTrailer(s, t.SealedTrailer, len(m.Files))
		if err != nil {
			panic(err)
		}
		g := got{Text: m.Text, Tags: m.Tags, Files: []gotFile{}, From: from.Name}
		hashes := make([][][32]byte, len(m.Files))
		whole := make([]interface {
			io.Writer
			Sum([]byte) []byte
		}, len(m.Files))
		for i := range m.Files {
			whole[i] = sha256.New()
		}
		for _, p := range m.Pieces() {
			status, _, sealed := d.raw("GET", fmt.Sprintf("/transfers/%s/chunks/%d", id, p.Chunk), nil)
			if status != 200 {
				panic(fmt.Errorf("chunk %d: %d %s", p.Chunk, status, sealed))
			}
			coded, err := s.OpenChunk(p.Place, sealed)
			if err != nil {
				panic(err)
			}
			data, err := protocol.DecodePiece(coded, p.Size)
			if err != nil {
				panic(err)
			}
			hashes[p.File] = append(hashes[p.File], protocol.PieceHash(data))
			whole[p.File].Write(data)
		}
		for i, f := range m.Files {
			if !bytes.Equal(protocol.FileDigest(f.Size, hashes[i]), trailer.Digests[i]) {
				panic(fmt.Errorf("the digest of %s differs", f.Name))
			}
			g.Files = append(g.Files, gotFile{f.Name, f.Size, hex.EncodeToString(whole[i].Sum(nil)), f.Type})
		}
		d.received = append(d.received, g)
		if d.mode == "slow" { // everything is here, but the server doesn't know yet
			time.Sleep(3 * time.Second)
		}
	}
	confirm := func() {
		d.do("POST", "/transfers/"+id.String()+"/receipt", object{"result": result, "reason": reason, "receipt": d.SignReceipt(r, t.SealedMan, result)}, nil)
	}
	if d.mode == "late" { // everything is here, and the server hears of it when a test wants that
		d.unconfirmed = append(d.unconfirmed, confirm)
		return
	}
	confirm()
}

// tick does what a PC does by itself: approve who scanned its code, and fetch what's ready.
func (d *pc) tick() {
	defer func() {
		if r := recover(); r != nil {
			d.problems = append(d.problems, fmt.Sprint(r))
		}
	}()
	if !d.online {
		return
	}
	d.connect()
	if d.secret != (protocol.PairingSecret{}) {
		for _, o := range d.devices() {
			if o.State != "pending" {
				continue
			}
			for _, s := range d.steps(o.ID) {
				if s.Step == "qr" && s.PairingID == d.pairing && d.secret.VerifyMAC(d.account, d.pairing, d.id, o.ID, s.MAC) {
					d.find(o.ID)
					d.do("POST", messages(o.ID), object{"step": "approve", "approval": d.say(protocol.Approval, o.ID)}, nil)
					d.secret = protocol.PairingSecret{}
				}
			}
		}
	}
	if d.mode == "hold" {
		return
	}
	var list struct{ Transfers []transfer }
	d.do("GET", "/transfers?role=destination&state=ready", nil, &list)
	for _, t := range list.Transfers {
		if !d.done[t.ID] {
			d.done[t.ID] = true
			d.receive(t.ID)
		}
	}
}

func (d *pc) act(what string, in map[string]string) any {
	id := func() protocol.ID {
		id, err := protocol.ParseID(in["device"])
		if err != nil {
			panic(err)
		}
		return id
	}
	switch what {
	case "invite":
		d.pairing, d.secret = protocol.NewID(), protocol.NewPairingSecret()
		var a struct{ Code string }
		h := sha256.Sum256(d.secret.JoinToken(d.pairing))
		d.do("POST", "/pairings", object{"pairing_id": d.pairing, "join_token_hash": protocol.Bytes(h[:])}, &a)
		return object{"code": a.Code, "link": protocol.PairingLink("", d.pairing, d.secret, d.id)}
	case "forget-secret":
		d.secret = protocol.PairingSecret{}
	case "devices":
		return d.devices()
	case "trusts":
		return d.trusts(id())
	case "compare": // as the approving device, up to the digits
		b := id()
		d.find(b)
		nonce := bytes.Repeat([]byte{byte(time.Now().UnixNano())}, 32)
		copy(nonce, fresh())
		d.do("POST", messages(b), object{"step": "commit", "from": d.id, "commit": protocol.SASCommitment(d.account, d.id, b, nonce)}, nil)
		s := d.awaitStep(b, "nonce_b")
		d.do("POST", messages(b), object{"step": "nonce_a", "nonce": protocol.Bytes(nonce)}, nil)
		return protocol.SASCode(d.account, d.id, b, nonce, s.Nonce)
	case "approve":
		b := id()
		d.do("POST", messages(b), object{"step": "approve", "approval": d.say(protocol.Approval, b)}, nil)
	case "reject":
		d.do("POST", messages(id()), object{"step": "reject"}, nil)
	case "answer": // as the waiting device, up to the digits
		c := d.awaitStep(d.id, "commit")
		d.find(c.From)
		nonce := fresh()
		d.do("POST", messages(d.id), object{"step": "nonce_b", "nonce": protocol.Bytes(nonce)}, nil)
		a := d.awaitStep(d.id, "nonce_a")
		if !bytes.Equal(protocol.SASCommitment(d.account, c.From, d.id, a.Nonce), c.Commit) {
			panic(fmt.Errorf("the commitment differs"))
		}
		d.nonces[c.From] = nonce
		return object{"digits": protocol.SASCode(d.account, c.From, d.id, a.Nonce, nonce), "peer": c.From}
	case "agree":
		d.do("POST", messages(d.id), object{"step": "approve", "approval": d.say(protocol.Approval, id())}, nil)
	case "scan": // link: another device's QR code
		parts := strings.Split(in["link"][strings.Index(in["link"], "#")+1:], ".")
		pairing, _ := protocol.ParseID(parts[1])
		var secret protocol.PairingSecret
		var raw protocol.Bytes
		if err := raw.UnmarshalText([]byte(parts[2])); err != nil {
			panic(err)
		}
		copy(secret[:], raw)
		a, _ := protocol.ParseID(parts[3])
		d.signIn("/auth/join", object{"pairing_id": pairing, "join_token": secret.JoinToken(pairing)})
		d.find(a)
		d.do("POST", messages(d.id), object{"step": "qr", "pairing_id": pairing, "mac": secret.MAC(d.account, pairing, a, d.id), "approval": d.say(protocol.Approval, a)}, nil)
	case "revoke":
		d.do("POST", "/devices/statements", object{"statements": []protocol.Statement{d.say(protocol.Revocation, id())}, "keep_received": in["keep"] == "yes"}, nil)
	case "password":
		d.do("PUT", "/auth/password", object{"new": in["password"]}, nil)
	case "mode":
		d.mode = in["mode"]
	case "confirm":
		for _, confirm := range d.unconfirmed {
			confirm()
		}
		d.unconfirmed = nil
	case "online":
		d.online = in["online"] == "yes"
		if !d.online && d.ws != nil {
			d.ws.Close()
			d.ws = nil
		}
	case "send":
		return d.send(id(), in)
	case "tags":
		var t object
		d.do("GET", "/tags", nil, &t)
		return t
	case "change-tags":
		var t object
		d.do("POST", "/tags", json.RawMessage(in["body"]), &t)
		return t
	case "finish": // what "send" with "until" left open
		d.finish(in["transfer"], in["break"])
	case "hashes": // of each piece of each file that was sent
		out := [][]string{}
		for _, file := range d.sent[in["transfer"]].hashes {
			list := []string{}
			for _, sum := range file {
				list = append(list, hex.EncodeToString(sum[:]))
			}
			out = append(out, list)
		}
		return out
	case "cancel":
		d.do("POST", "/transfers/"+in["transfer"]+"/cancel", nil, nil)
	case "transfer":
		var t object
		d.do("GET", "/transfers/"+in["transfer"], nil, &t)
		return t
	case "receipt": // whether the destination's receipt for what was sent is right
		s := d.sent[in["transfer"]]
		var t struct {
			Receipt       protocol.Bytes
			Result, State string
		}
		d.do("GET", "/transfers/"+in["transfer"], nil, &t)
		to := d.find(s.route.Destination)
		return object{"state": t.State, "result": t.Result, "valid": protocol.VerifyReceipt(s.route, to.SignPub, s.sealedManifest, in["result"], t.Receipt) == nil}
	case "received":
		return object{"received": d.received, "problems": d.problems}
	default:
		panic(fmt.Errorf("unknown %s", what))
	}
	return true
}

func main() {
	go func() {
		for {
			time.Sleep(250 * time.Millisecond)
			mu.Lock()
			all := make([]*pc, 0, len(pcs))
			for _, d := range pcs {
				all = append(all, d)
			}
			mu.Unlock()
			for _, d := range all {
				d.mu.Lock()
				d.tick()
				d.mu.Unlock()
			}
		}
	}()
	http.HandleFunc("POST /{pc}/{what}", func(w http.ResponseWriter, r *http.Request) {
		var in map[string]string
		json.NewDecoder(r.Body).Decode(&in)
		defer func() {
			if p := recover(); p != nil {
				w.WriteHeader(500)
				fmt.Fprint(w, p)
			}
		}()
		var out any
		if r.PathValue("pc") == "new" {
			keys, err := protocol.NewIdentity()
			if err != nil {
				panic(err)
			}
			mu.Lock()
			counter++
			key := fmt.Sprintf("pc%d", counter)
			d := &pc{Identity: keys, id: keys.DeviceID(), base: base, ip: fmt.Sprintf("198.51.100.%d", counter%250+1), name: in["name"],
				statements: map[string]protocol.Statement{}, done: map[protocol.ID]bool{}, nonces: map[protocol.ID][]byte{}, online: true}
			mu.Unlock()
			body := object{}
			for _, k := range []string{"username", "password", "invite", "code"} {
				if in[k] != "" {
					body[k] = in[k]
				}
			}
			switch r.PathValue("what") {
			case "register":
				d.signIn("/auth/register", body)
			case "login":
				d.signIn("/auth/login", body)
			case "join":
				d.signIn("/auth/join", body)
			case "reset":
				d.signIn("/auth/reset", body)
			case "scan":
				d.act("scan", in)
			}
			mu.Lock()
			pcs[key] = d
			mu.Unlock()
			out = object{"key": key, "id": d.id}
		} else {
			mu.Lock()
			d := pcs[r.PathValue("pc")]
			mu.Unlock()
			d.mu.Lock()
			defer d.mu.Unlock()
			out = d.act(r.PathValue("what"), in)
		}
		json.NewEncoder(w).Encode(out)
	})
	fmt.Println("pc ready")
	panic(http.ListenAndServe("127.0.0.1:"+os.Args[2], nil))
}

func fresh() []byte {
	k := protocol.NewContentKey()
	return k[:]
}

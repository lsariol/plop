// Package webpushtest is a push service and a browser for tests: nothing leaves the computer.
package webpushtest

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/lsariol/plop/internal/webpush"
)

// Push is one message as the push service got it.
type Push struct {
	Host   string
	Path   string
	Header http.Header
	Body   []byte
}

// Service stands in for every push service.
type Service struct {
	t      *testing.T
	server *httptest.Server

	mu     sync.Mutex
	pushes []Push
	answer http.HandlerFunc
}

func NewService(t *testing.T) *Service {
	s := &Service{t: t}
	s.server = httptest.NewUnstartedServer(http.HandlerFunc(s.take))
	s.server.EnableHTTP2 = true
	s.server.StartTLS()
	t.Cleanup(s.server.Close)
	return s
}

func (s *Service) take(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(r.Body)
	if err != nil {
		return
	}
	s.mu.Lock()
	s.pushes = append(s.pushes, Push{Host: r.Host, Path: r.URL.RequestURI(), Header: r.Header.Clone(), Body: body})
	answer := s.answer
	s.mu.Unlock()
	if answer == nil {
		w.WriteHeader(http.StatusCreated)
		return
	}
	answer(w, r)
}

// Answer changes how the service answers from now on; nil accepts everything.
func (s *Service) Answer(answer http.HandlerFunc) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.answer = answer
}

// Status answers with a status and, if it isn't empty, a Retry-After.
func Status(code int, retryAfter string) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		if retryAfter != "" {
			w.Header().Set("Retry-After", retryAfter)
		}
		w.WriteHeader(code)
	}
}

// Pushes returns what arrived since the last call.
func (s *Service) Pushes() []Push {
	s.mu.Lock()
	defer s.mu.Unlock()
	pushes := s.pushes
	s.pushes = nil
	return pushes
}

// Catch makes the sender reach this service whatever host it calls, and changes nothing else about it.
func (s *Service) Catch(sender *webpush.Sender) {
	client := *sender.Client
	transport := client.Transport.(*http.Transport).Clone()
	transport.DialContext = func(ctx context.Context, network, _ string) (net.Conn, error) {
		return new(net.Dialer).DialContext(ctx, network, s.server.Listener.Addr().String())
	}
	transport.TLSClientConfig = &tls.Config{InsecureSkipVerify: true}
	client.Transport = transport
	s.t.Cleanup(client.CloseIdleConnections)
	sender.Client = &client
}

// Browser is the receiving end of a subscription.
type Browser struct {
	Key  *ecdh.PrivateKey
	Auth []byte
}

func NewBrowser(t *testing.T) *Browser {
	t.Helper()
	key, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	auth := make([]byte, 16)
	rand.Read(auth)
	return &Browser{Key: key, Auth: auth}
}

func (b *Browser) Subscription(endpoint string) webpush.Subscription {
	return webpush.Subscription{Endpoint: endpoint, P256DH: b.Key.PublicKey().Bytes(), Auth: b.Auth}
}

// Open decrypts a message as RFC 8188 and 8291 describe.
func (b *Browser) Open(body []byte) ([]byte, error) {
	if len(body) < 21 || len(body) < 21+int(body[20])+17 {
		return nil, errors.New("too short")
	}
	salt, size, from := body[:16], binary.BigEndian.Uint32(body[16:20]), body[21:21+int(body[20])]
	sealed := body[21+int(body[20]):]
	if len(sealed) > int(size) || size < 18 {
		return nil, fmt.Errorf("a record of %d bytes, announced as %d", len(sealed), size)
	}
	sender, err := ecdh.P256().NewPublicKey(from)
	if err != nil {
		return nil, err
	}
	shared, err := b.Key.ECDH(sender)
	if err != nil {
		return nil, err
	}
	info := append(append([]byte("WebPush: info\x00"), b.Key.PublicKey().Bytes()...), from...)
	input, err := hkdf.Key(sha256.New, shared, b.Auth, string(info), 32)
	if err != nil {
		return nil, err
	}
	key, err := hkdf.Key(sha256.New, input, salt, "Content-Encoding: aes128gcm\x00", 16)
	if err != nil {
		return nil, err
	}
	nonce, err := hkdf.Key(sha256.New, input, salt, "Content-Encoding: nonce\x00", 12)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	plain, err := gcm.Open(nil, nonce, sealed, nil)
	if err != nil {
		return nil, err
	}
	message := strings.TrimRight(string(plain), "\x00")
	message, last := strings.CutSuffix(message, "\x02")
	if !last {
		return nil, errors.New("the last record has no delimiter")
	}
	return []byte(message), nil
}

// Claims are what a VAPID token says.
type Claims struct {
	Audience string `json:"aud"`
	Expires  int64  `json:"exp"`
	Subject  string `json:"sub"`
}

// CheckAuthorization verifies a VAPID header (RFC 8292) and returns its claims and the key that signed it.
func CheckAuthorization(header string) (c Claims, key []byte, err error) {
	rest, ok := strings.CutPrefix(header, "vapid ")
	params := map[string]string{}
	for _, param := range strings.Split(rest, ",") {
		name, value, _ := strings.Cut(strings.TrimSpace(param), "=")
		params[name] = value
	}
	parts := strings.Split(params["t"], ".")
	if !ok || len(parts) != 3 {
		return c, nil, errors.New("not a vapid header")
	}
	b64 := base64.RawURLEncoding.Strict()
	if key, err = b64.DecodeString(params["k"]); err != nil {
		return c, nil, fmt.Errorf("k: %w", err)
	}
	head, err := b64.DecodeString(parts[0])
	if err != nil {
		return c, nil, fmt.Errorf("the token's header: %w", err)
	}
	var h struct{ Typ, Alg string }
	if err := json.Unmarshal(head, &h); err != nil || h.Typ != "JWT" || h.Alg != "ES256" {
		return c, nil, fmt.Errorf("the token's header is %s (%v)", head, err)
	}
	claims, err := b64.DecodeString(parts[1])
	if err != nil {
		return c, nil, fmt.Errorf("the claims: %w", err)
	}
	if err := json.Unmarshal(claims, &c); err != nil {
		return c, nil, fmt.Errorf("the claims: %w", err)
	}
	sig, err := b64.DecodeString(parts[2])
	if err != nil || len(sig) != 64 {
		return c, nil, fmt.Errorf("a signature of %d bytes (%v)", len(sig), err)
	}
	public, err := ecdsa.ParseUncompressedPublicKey(elliptic.P256(), key)
	if err != nil {
		return c, nil, fmt.Errorf("k: %w", err)
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if !ecdsa.Verify(public, digest[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])) {
		return c, nil, errors.New("the signature is wrong")
	}
	return c, key, nil
}

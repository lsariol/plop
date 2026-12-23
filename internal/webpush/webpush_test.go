package webpush

import (
	"bytes"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"math/big"
	"net/url"
	"strings"
	"testing"
	"time"
)

func unb64(t *testing.T, text string) []byte {
	t.Helper()
	raw, err := base64.RawURLEncoding.DecodeString(text)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

// RFC 8291, section 5 and appendix A.
func TestEncryptionExample(t *testing.T) {
	ephemeral, err := ecdh.P256().NewPrivateKey(unb64(t, "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"))
	if err != nil {
		t.Fatal(err)
	}
	sub := Subscription{
		P256DH: unb64(t, "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"),
		Auth:   unb64(t, "BTBZMqHH6r4Tts7J_aSIgg"),
	}
	got, err := encryptWith(sub, []byte("When I grow up, I want to be a watermelon"), ephemeral, unb64(t, "DGv6ra1nlYgDCS1FRnbzlw"))
	if err != nil {
		t.Fatal(err)
	}
	want := unb64(t, "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8") // the header
	want = append(want, unb64(t, "8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ")...)
	if !bytes.Equal(got, want) {
		t.Errorf("got  %x\nwant %x", got, want)
	}
}

// The largest message still fits the 4096 bytes every push service must take.
func TestMessageSizes(t *testing.T) {
	key, err := deriveKey("any")
	if err != nil {
		t.Fatal(err)
	}
	public, _ := key.PublicKey.Bytes()
	sub := Subscription{P256DH: public, Auth: make([]byte, 16)}
	body, err := encrypt(sub, make([]byte, recordSize-overhead))
	if err != nil || len(body) != 4096 {
		t.Errorf("the largest message takes %d bytes (%v), want 4096", len(body), err)
	}
	if _, err := encrypt(sub, make([]byte, recordSize-overhead+1)); err == nil {
		t.Error("a message over the limit was encrypted")
	}
}

// One signature in 128 has a number that starts with a zero byte, which has to stay in it.
func TestEverySignatureIsRight(t *testing.T) {
	sender, err := New("any", "https://plop.test", time.Now)
	if err != nil {
		t.Fatal(err)
	}
	public, err := ecdsa.ParseUncompressedPublicKey(elliptic.P256(), sender.PublicKey())
	if err != nil {
		t.Fatal(err)
	}
	short := 0
	for range 4000 {
		header, err := sender.authorize(&url.URL{Scheme: "https", Host: "web.push.apple.com"})
		if err != nil {
			t.Fatal(err)
		}
		token, _, _ := strings.Cut(strings.TrimPrefix(header, "vapid t="), ",")
		dot := strings.LastIndexByte(token, '.')
		sig, digest := unb64(t, token[dot+1:]), sha256.Sum256([]byte(token[:dot]))
		if len(sig) != 64 || !ecdsa.Verify(public, digest[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])) {
			t.Fatalf("a wrong signature: %x", sig)
		}
		if sig[0] == 0 || sig[32] == 0 {
			short++
		}
	}
	if short == 0 {
		t.Error("no signature had a short number, so this checked nothing")
	}
}

// Another key for the same secret would cut off every browser that subscribed. The value was worked out apart from this code.
func TestKeyNeverChanges(t *testing.T) {
	for range 2 {
		s, err := New("a secret used only in this test, 1", "https://plop.test", nil)
		if err != nil {
			t.Fatal(err)
		}
		if got := base64.RawURLEncoding.EncodeToString(s.PublicKey()); got != "BHDnE4dzEr4l5TcL-HoBqcbEjYEmxCNUCln66Op5Sex-sWwBLCFiiHvWx9Nlnl87gaxseJhHp12RzqI9Vo3qNy4" {
			t.Errorf("the key is %s", got)
		}
	}
	other, err := New("a secret used only in this test, 2", "https://plop.test", nil)
	if err != nil {
		t.Fatal(err)
	}
	first, _ := New("a secret used only in this test, 1", "https://plop.test", nil)
	if bytes.Equal(other.PublicKey(), first.PublicKey()) {
		t.Error("two secrets lead to one key")
	}
}

func TestInvalidScalarsAreSkipped(t *testing.T) {
	order := []byte{0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
		0xbc, 0xe6, 0xfa, 0xad, 0xa7, 0x17, 0x9e, 0x84, 0xf3, 0xb9, 0xca, 0xc2, 0xfc, 0x63, 0x25, 0x51}
	one := append(make([]byte, 31), 1)
	candidates := [][]byte{make([]byte, 32), order, bytes.Repeat([]byte{0xff}, 32), one}
	key, err := firstKey(func(try int) ([]byte, error) { return candidates[try], nil })
	if err != nil {
		t.Fatal(err)
	}
	if raw, err := key.Bytes(); err != nil || !bytes.Equal(raw, one) {
		t.Errorf("the key is %x (%v), want the first valid candidate", raw, err)
	}
	if _, err := firstKey(func(int) ([]byte, error) { return order, nil }); err == nil {
		t.Error("a key was made from nothing valid")
	}
	broken := errors.New("broken")
	if _, err := firstKey(func(int) ([]byte, error) { return nil, broken }); !errors.Is(err, broken) {
		t.Errorf("got %v", err)
	}
}

func TestEndpoints(t *testing.T) {
	s, err := New("any", "https://plop.test", nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, good := range []string{
		"https://web.push.apple.com/QGuQyavXutnMH",
		"https://fcm.googleapis.com/fcm/send/abc:APA91b-x_y",
		"https://updates.push.services.mozilla.com/wpush/v2/gAAAA",
		"https://wns2-par02p.notify.windows.com/w/?token=BQYAAAB%2fx",
	} {
		if _, err := s.parseEndpoint(good); err != nil {
			t.Errorf("%s was refused", good)
		}
	}
	for _, bad := range []string{
		"", "x", "/fcm/send/x", "//fcm.googleapis.com/x", "https:fcm.googleapis.com/x", "https:///x",
		"http://fcm.googleapis.com/x", "ftp://fcm.googleapis.com/x", "javascript:alert(1)",
		"https://user@fcm.googleapis.com/x", "https://user:pass@fcm.googleapis.com/x", "https://@fcm.googleapis.com/x",
		"https://fcm.googleapis.com@evil.test/x", "https://evil.test/fcm.googleapis.com", "https://evil.test#fcm.googleapis.com",
		"https://evil.test?.push.apple.com", `https://evil.test\.push.apple.com/x`, "https://evil.test%2f.push.apple.com/x", "https://evil.test%00.push.apple.com/x",
		"https://fcm.googleapis.com:443/x", "https://fcm.googleapis.com:8443/x", "https://fcm.googleapis.com:/x", "https://fcm.googleapis.com:22/x",
		"https://fcm.googleapis.com./x", "https://web.push.apple.com./x", "https://fcm.googleapis.com../x",
		"https://FCM.googleapis.com/x", "https://web.PUSH.apple.com/x",
		"https://127.0.0.1/x", "https://2130706433/x", "https://[::1]/x", "https://[::ffff:10.0.0.1]/x", "https://10.0.0.1/x", "https://localhost/x", "https://database/x",
		"https://fcm.googleapis.com.evil.test/x", "https://xfcm.googleapis.com/x", "https://a.fcm.googleapis.com/x", "https://googleapis.com/x", "https://storage.googleapis.com/x",
		"https://evilpush.apple.com/x", "https://push.apple.com/x", "https://.push.apple.com/x", "https://a..push.apple.com/x", "https://web.push.apple.com.evil.test/x",
		"https://-.push.apple.com/x", "https://a_b.push.apple.com/x", "https://web.push.аpple.com/x",
		"https://fcm.googleapis.com/x#part", " https://fcm.googleapis.com/x", "https://fcm.googleapis.com /x", "https://fcm.googleapis.com/x\r\nHost: evil.test", "https://fcm.googleapis.com/\x00",
		"https://fcm.googleapis.com/" + strings.Repeat("a", 2048),
	} {
		if u, err := s.parseEndpoint(bad); err == nil {
			t.Errorf("%q was accepted as %s", bad, u.Host)
		} else if strings.Contains(err.Error(), "evil") {
			t.Errorf("the refusal repeats the address: %v", err)
		}
	}
}

func TestSubscriptionKeys(t *testing.T) {
	s, err := New("any", "https://plop.test", nil)
	if err != nil {
		t.Fatal(err)
	}
	good := Subscription{Endpoint: "https://fcm.googleapis.com/x", P256DH: s.PublicKey(), Auth: make([]byte, 16)}
	if err := s.Check(good); err != nil {
		t.Errorf("a good subscription: %v", err)
	}
	offCurve := s.PublicKey()
	offCurve[64] ^= 1
	compressed := append([]byte{2}, s.PublicKey()[1:33]...)
	for name, change := range map[string]func(*Subscription){
		"off the curve": func(s *Subscription) { s.P256DH = offCurve },
		"compressed":    func(s *Subscription) { s.P256DH = compressed },
		"no key":        func(s *Subscription) { s.P256DH = nil },
		"infinity":      func(s *Subscription) { s.P256DH = []byte{0} },
		"no auth":       func(s *Subscription) { s.Auth = nil },
		"long auth":     func(s *Subscription) { s.Auth = make([]byte, 17) },
		"endpoint":      func(s *Subscription) { s.Endpoint = "https://evil.test/x" },
	} {
		sub := good
		change(&sub)
		if s.Check(sub) == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

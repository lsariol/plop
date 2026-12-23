package webpush

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"time"
)

const (
	authSize = 16
	saltSize = 16
	// recordSize is also the largest body push services must accept.
	recordSize = 4096
	// overhead is the header (salt, record size, key length, key), the delimiter and the tag.
	overhead = saltSize + 4 + 1 + 65 + 1 + 16

	// keyLabel must never change: every browser is subscribed with the key it leads to.
	keyLabel = "plop/v1/web-push-key"
	// tokenLife is half of what push services allow.
	tokenLife = 12 * time.Hour
)

// deriveKey makes the server's P-256 key from the secret, always the same one.
func deriveKey(secret string) (*ecdsa.PrivateKey, error) {
	return firstKey(func(try int) ([]byte, error) {
		return hkdf.Key(sha256.New, []byte(secret), nil, fmt.Sprintf("%s/%d", keyLabel, try), 32)
	})
}

// firstKey returns the first candidate that's a private key; all but one in 2^32 are.
func firstKey(candidate func(try int) ([]byte, error)) (*ecdsa.PrivateKey, error) {
	for try := range 100 {
		raw, err := candidate(try)
		if err != nil {
			return nil, fmt.Errorf("web push: derive the key: %w", err)
		}
		if key, err := ecdsa.ParseRawPrivateKey(elliptic.P256(), raw); err == nil {
			return key, nil
		}
	}
	return nil, errors.New("web push: WEBPUSH_SECRET leads to no key: use another one")
}

// authorize signs the VAPID token for one push service (RFC 8292).
func (s *Sender) authorize(service *url.URL) (string, error) {
	claims, err := json.Marshal(struct {
		Audience string `json:"aud"`
		Expires  int64  `json:"exp"`
		Subject  string `json:"sub"`
	}{service.Scheme + "://" + service.Host, s.now().Add(tokenLife).Unix(), s.subject})
	if err != nil {
		return "", fmt.Errorf("web push: write the token: %w", err)
	}
	b64 := base64.RawURLEncoding
	signed := b64.EncodeToString([]byte(`{"typ":"JWT","alg":"ES256"}`)) + "." + b64.EncodeToString(claims)
	digest := sha256.Sum256([]byte(signed))
	r, sig, err := ecdsa.Sign(rand.Reader, s.key, digest[:])
	if err != nil {
		return "", fmt.Errorf("web push: sign the token: %w", err)
	}
	raw := make([]byte, 64)
	r.FillBytes(raw[:32])
	sig.FillBytes(raw[32:])
	return "vapid t=" + signed + "." + b64.EncodeToString(raw) + ", k=" + b64.EncodeToString(s.public), nil
}

// encrypt seals a message so only the browser can read it (RFC 8291).
func encrypt(sub Subscription, message []byte) ([]byte, error) {
	ephemeral, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("web push: make a key: %w", err)
	}
	salt := make([]byte, saltSize)
	rand.Read(salt)
	return encryptWith(sub, message, ephemeral, salt)
}

func encryptWith(sub Subscription, message []byte, ephemeral *ecdh.PrivateKey, salt []byte) ([]byte, error) {
	if len(message) > recordSize-overhead {
		return nil, fmt.Errorf("web push: a message of %d bytes is over the limit of %d", len(message), recordSize-overhead)
	}
	browser, err := ecdh.P256().NewPublicKey(sub.P256DH)
	if err != nil {
		return nil, fmt.Errorf("web push: the browser's key: %w", err)
	}
	shared, err := ephemeral.ECDH(browser)
	if err != nil {
		return nil, fmt.Errorf("web push: agree on a key: %w", err)
	}
	own := ephemeral.PublicKey().Bytes()

	derive := func(secret, salt []byte, info string, size int) []byte {
		if err != nil {
			return nil
		}
		var key []byte
		key, err = hkdf.Key(sha256.New, secret, salt, info, size)
		return key
	}
	input := derive(shared, sub.Auth, "WebPush: info\x00"+string(sub.P256DH)+string(own), 32)
	key := derive(input, salt, "Content-Encoding: aes128gcm\x00", 16)
	nonce := derive(input, salt, "Content-Encoding: nonce\x00", 12)
	if err != nil {
		return nil, fmt.Errorf("web push: derive a key: %w", err)
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, fmt.Errorf("web push: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("web push: %w", err)
	}

	out := append([]byte{}, salt...)
	out = binary.BigEndian.AppendUint32(out, recordSize)
	out = append(out, byte(len(own)))
	out = append(out, own...)
	// The delimiter marks the only, last record.
	return gcm.Seal(out, nonce, append(message[:len(message):len(message)], 2), nil), nil
}

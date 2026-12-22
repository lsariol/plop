package protocol

import (
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"strings"
)

// PairingSecret is the part of a QR code the server never sees.
type PairingSecret [16]byte

func NewPairingSecret() PairingSecret {
	var s PairingSecret
	rand.Read(s[:])
	return s
}

func (s PairingSecret) derive(pairing ID, purpose string) []byte {
	return deriveKey(s[:], pairing[:], purpose)
}

// JoinToken lets the new device sign in; the server knows its SHA-256.
func (s PairingSecret) JoinToken(pairing ID) Bytes { return s.derive(pairing, "pair-join") }

// MAC shows a that b holds the secret from its QR code.
func (s PairingSecret) MAC(account, pairing, a, b ID) Bytes {
	m := hmac.New(sha256.New, s.derive(pairing, "pair-mac"))
	m.Write(tuple("pair-qr", account[:], pairing[:], a[:], b[:]))
	return m.Sum(nil)
}

// VerifyMAC checks a MAC in constant time.
func (s PairingSecret) VerifyMAC(account, pairing, a, b ID, mac []byte) bool {
	return hmac.Equal(s.MAC(account, pairing, a, b), mac)
}

// PairingLink is what a QR code holds: the address, then the secret after the #.
func PairingLink(origin string, pairing ID, secret PairingSecret, a ID) string {
	return strings.TrimRight(origin, "/") + "/phone#1." + pairing.String() + "." + b64.EncodeToString(secret[:]) + "." + a.String()
}

// SASCommitment binds a to nonceA before it has seen b's nonce.
func SASCommitment(account, a, b ID, nonceA []byte) Bytes {
	sum := sha256.Sum256(tuple("sas-commit", account[:], a[:], b[:], nonceA))
	return sum[:]
}

// SASCode returns the six digits both devices show, such as "493201".
func SASCode(account, a, b ID, nonceA, nonceB []byte) string {
	sum := sha256.Sum256(tuple("sas", account[:], a[:], b[:], nonceA, nonceB))
	return fmt.Sprintf("%06d", binary.BigEndian.Uint64(sum[:8])%1_000_000)
}

// deriveKey derives 32 bytes with HKDF-SHA256 and a v1 label as info.
func deriveKey(secret, salt []byte, purpose string) []byte {
	key, err := hkdf.Key(sha256.New, secret, salt, labelPrefix+purpose, 32)
	if err != nil {
		panic(fmt.Errorf("protocol: hkdf: %w", err)) // only for lengths HKDF can't make
	}
	return key
}

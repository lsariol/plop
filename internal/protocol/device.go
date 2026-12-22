package protocol

import (
	"crypto/ecdh"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
)

// ErrSignature is returned for a signature that doesn't verify.
var ErrSignature = errors.New("protocol: the signature isn't valid")

// Identity is a device's own keys.
type Identity struct {
	Sign  ed25519.PrivateKey
	Enc   *ecdh.PrivateKey
	KeyNo uint64 // number of the encryption key, from 1
}

// NewIdentity makes a new device's keys.
func NewIdentity() (*Identity, error) {
	_, sign, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("protocol: signing key: %w", err)
	}
	enc, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("protocol: encryption key: %w", err)
	}
	return &Identity{Sign: sign, Enc: enc, KeyNo: 1}, nil
}

func (i *Identity) SignPub() ed25519.PublicKey { return i.Sign.Public().(ed25519.PublicKey) }

func (i *Identity) DeviceID() ID { return DeviceID(i.SignPub()) }

// DeviceID is the fingerprint of a signing key: a device can't get other keys without another ID.
func DeviceID(signPub ed25519.PublicKey) ID {
	sum := sha256.Sum256(tuple("device-id", signPub))
	return ID(sum[:16])
}

// KeyStatement ties a device's encryption key to its signing key.
type KeyStatement struct {
	SignPub Bytes  `json:"sign_pub"`
	EncPub  Bytes  `json:"enc_pub"`
	KeyNo   uint64 `json:"key_no"`
	Sig     Bytes  `json:"key_sig"`
}

func keyStatementBytes(account ID, signPub, encPub []byte, keyNo uint64) []byte {
	return tuple("device-keys", account[:], signPub, encPub, u64(keyNo))
}

// Statement signs the device's current encryption key.
func (i *Identity) Statement(account ID) KeyStatement {
	s := KeyStatement{SignPub: Bytes(i.SignPub()), EncPub: i.Enc.PublicKey().Bytes(), KeyNo: i.KeyNo}
	s.Sig = ed25519.Sign(i.Sign, keyStatementBytes(account, s.SignPub, s.EncPub, s.KeyNo))
	return s
}

// Verify checks the statement belongs to device in account.
func (s KeyStatement) Verify(account, device ID) error {
	if len(s.SignPub) != ed25519.PublicKeySize || len(s.EncPub) != 32 || s.KeyNo == 0 {
		return errors.New("protocol: the device's keys are malformed")
	}
	if DeviceID(ed25519.PublicKey(s.SignPub)) != device {
		return errors.New("protocol: the signing key isn't this device's")
	}
	return verify(s.SignPub, keyStatementBytes(account, s.SignPub, s.EncPub, s.KeyNo), s.Sig)
}

func registerBytes(account ID, challenge []byte, s KeyStatement) []byte {
	return tuple("register", account[:], challenge, s.SignPub, s.EncPub, u64(s.KeyNo))
}

// ProveRegistration answers the server's challenge, showing this device holds its signing key.
func (i *Identity) ProveRegistration(account ID, challenge []byte) Bytes {
	return ed25519.Sign(i.Sign, registerBytes(account, challenge, i.Statement(account)))
}

// VerifyRegistration checks a proof made by ProveRegistration.
func VerifyRegistration(account ID, challenge []byte, s KeyStatement, proof []byte) error {
	return verify(s.SignPub, registerBytes(account, challenge, s), proof)
}

func verify(signPub, message, sig []byte) error {
	if len(signPub) != ed25519.PublicKeySize || !ed25519.Verify(signPub, message, sig) {
		return ErrSignature
	}
	return nil
}

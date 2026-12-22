package protocol

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ed25519"
	"crypto/hpke"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
)

const (
	// SealOverhead is what sealing adds: the nonce in front and the tag behind.
	SealOverhead = nonceSize + tagSize
	// SealedKeySize is the size of a content key sealed to a device.
	SealedKeySize = 32 + 32 + tagSize

	MinChunkSize     = 256 << 10
	DefaultChunkSize = 4 << 20
	MaxChunkSize     = 16 << 20

	nonceSize = 12
	tagSize   = 16
)

// ErrOpen is returned for sealed data that was changed, moved or sealed with another key.
var ErrOpen = errors.New("protocol: the sealed data can't be opened")

// Route names the ends of a transfer; every seal and signature is bound to it.
type Route struct {
	Account     ID
	Transfer    ID
	Sender      ID
	Destination ID
	KeyNo       uint64 // the destination's encryption key the content key is sealed to
}

func (r Route) keyInfo() []byte {
	return tuple("transfer-key", r.Account[:], r.Transfer[:], r.Sender[:], r.Destination[:], u64(r.KeyNo))
}

func (r Route) signedBytes(sealedKey, sealedManifest []byte) []byte {
	k, m := sha256.Sum256(sealedKey), sha256.Sum256(sealedManifest)
	return tuple("transfer", r.Account[:], r.Transfer[:], r.Sender[:], r.Destination[:], u64(r.KeyNo), k[:], m[:])
}

func (r Route) receiptBytes(manifestHash [32]byte, result string) []byte {
	return tuple("receipt", r.Account[:], r.Transfer[:], r.Sender[:], r.Destination[:], manifestHash[:], []byte(result))
}

// SignTransfer signs the sealed key and manifest as the sender.
func (i *Identity) SignTransfer(r Route, sealedKey, sealedManifest []byte) Bytes {
	return ed25519.Sign(i.Sign, r.signedBytes(sealedKey, sealedManifest))
}

// VerifyTransfer checks who sent a transfer, before anything in it is opened.
func VerifyTransfer(r Route, senderSignPub, sealedKey, sealedManifest, sig []byte) error {
	return verify(senderSignPub, r.signedBytes(sealedKey, sealedManifest), sig)
}

// SignReceipt signs what became of a transfer as its destination.
func (i *Identity) SignReceipt(r Route, sealedManifest []byte, result string) Bytes {
	return ed25519.Sign(i.Sign, r.receiptBytes(sha256.Sum256(sealedManifest), result))
}

// VerifyReceipt checks a receipt against the destination's signing key.
func VerifyReceipt(r Route, destSignPub, sealedManifest []byte, result string, sig []byte) error {
	return VerifyReceiptHash(r, destSignPub, sha256.Sum256(sealedManifest), result, sig)
}

// VerifyReceiptHash is VerifyReceipt for a server that has deleted the manifest and kept its SHA-256.
func VerifyReceiptHash(r Route, destSignPub []byte, manifestHash [32]byte, result string, sig []byte) error {
	return verify(destSignPub, r.receiptBytes(manifestHash, result), sig)
}

// ContentKey is a transfer's own key, sealed to its destination.
type ContentKey [32]byte

func NewContentKey() ContentKey {
	var k ContentKey
	rand.Read(k[:])
	return k
}

// SealKey seals the content key to the destination's encryption key.
func SealKey(r Route, destEncPub []byte, key ContentKey) (Bytes, error) {
	pub, err := ecdh.X25519().NewPublicKey(destEncPub)
	if err != nil {
		return nil, fmt.Errorf("protocol: destination key: %w", err)
	}
	to, err := hpke.NewDHKEMPublicKey(pub)
	if err != nil {
		return nil, fmt.Errorf("protocol: destination key: %w", err)
	}
	sealed, err := hpke.Seal(to, hpke.HKDFSHA256(), hpke.AES256GCM(), r.keyInfo(), key[:])
	if err != nil {
		return nil, fmt.Errorf("protocol: seal key: %w", err)
	}
	return sealed, nil
}

// OpenKey opens a content key sealed to enc.
func OpenKey(r Route, enc *ecdh.PrivateKey, sealed []byte) (ContentKey, error) {
	if len(sealed) != SealedKeySize {
		return ContentKey{}, ErrOpen
	}
	priv, err := hpke.NewDHKEMPrivateKey(enc)
	if err != nil {
		return ContentKey{}, fmt.Errorf("protocol: own key: %w", err)
	}
	key, err := hpke.Open(priv, hpke.HKDFSHA256(), hpke.AES256GCM(), r.keyInfo(), sealed)
	if err != nil || len(key) != 32 {
		return ContentKey{}, ErrOpen
	}
	return ContentKey(key), nil
}

// Sealer seals and opens one transfer's manifest, chunks and trailer.
type Sealer struct {
	transfer                 ID
	manifest, chunk, trailer cipher.AEAD
}

// NewSealer derives a transfer's keys from its content key.
func NewSealer(transfer ID, key ContentKey) *Sealer {
	aead := func(purpose string) cipher.AEAD {
		block, err := aes.NewCipher(deriveKey(key[:], transfer[:], purpose))
		if err != nil {
			panic(err) // the key is always 32 bytes
		}
		gcm, err := cipher.NewGCMWithRandomNonce(block)
		if err != nil {
			panic(err)
		}
		return gcm
	}
	return &Sealer{transfer: transfer, manifest: aead("manifest"), chunk: aead("chunk"), trailer: aead("trailer")}
}

func open(aead cipher.AEAD, aad, sealed []byte) ([]byte, error) {
	plain, err := aead.Open(nil, nil, sealed, aad)
	if err != nil {
		return nil, ErrOpen
	}
	return plain, nil
}

func (s *Sealer) SealManifest(plain []byte) Bytes {
	return s.manifest.Seal(nil, nil, plain, tuple("manifest", s.transfer[:]))
}

func (s *Sealer) OpenManifest(sealed []byte) ([]byte, error) {
	return open(s.manifest, tuple("manifest", s.transfer[:]), sealed)
}

func (s *Sealer) SealTrailer(plain []byte) Bytes {
	return s.trailer.Seal(nil, nil, plain, tuple("trailer", s.transfer[:]))
}

func (s *Sealer) OpenTrailer(sealed []byte) ([]byte, error) {
	return open(s.trailer, tuple("trailer", s.transfer[:]), sealed)
}

// Place is where a chunk belongs: its number in the transfer, its file, and its piece of that file.
type Place struct {
	Chunk, File, Piece uint64
	Last               bool // the file's last piece
}

func (s *Sealer) chunkAAD(p Place) []byte {
	last := []byte{0}
	if p.Last {
		last[0] = 1
	}
	return tuple("chunk", s.transfer[:], u64(p.Chunk), u64(p.File), u64(p.Piece), last)
}

// SealChunk seals a coded piece (see EncodePiece) for its place.
func (s *Sealer) SealChunk(p Place, coded []byte) []byte {
	return s.chunk.Seal(nil, nil, coded, s.chunkAAD(p))
}

func (s *Sealer) OpenChunk(p Place, sealed []byte) ([]byte, error) {
	return open(s.chunk, s.chunkAAD(p), sealed)
}

// Package protocol implements the formats of protocol v1: encodings, signatures, sealing and trust.
package protocol

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"fmt"
)

// b64 refuses padding and non-zero trailing bits, so a value has one spelling.
var b64 = base64.RawURLEncoding.Strict()

// Bytes is binary data written as unpadded base64url in JSON.
type Bytes []byte

func (b Bytes) MarshalText() ([]byte, error) {
	return []byte(b64.EncodeToString(b)), nil
}

func (b *Bytes) UnmarshalText(text []byte) error {
	raw, err := decodeB64(string(text))
	if err != nil {
		return err
	}
	*b = raw
	return nil
}

// decodeB64 decodes unpadded base64url, refusing the line breaks encoding/base64 skips.
func decodeB64(s string) ([]byte, error) {
	for i := range len(s) {
		if s[i] == '\r' || s[i] == '\n' {
			return nil, fmt.Errorf("protocol: base64url with a line break")
		}
	}
	raw, err := b64.DecodeString(s)
	if err != nil {
		return nil, fmt.Errorf("protocol: base64url: %w", err)
	}
	return raw, nil
}

// ID identifies an account, device, transfer or pairing.
type ID [16]byte

// NewID returns a random ID.
func NewID() ID {
	var id ID
	rand.Read(id[:])
	return id
}

func (id ID) String() string { return b64.EncodeToString(id[:]) }

func (id ID) MarshalText() ([]byte, error) { return []byte(id.String()), nil }

func (id *ID) UnmarshalText(text []byte) error {
	parsed, err := ParseID(string(text))
	if err != nil {
		return err
	}
	*id = parsed
	return nil
}

// ParseID reads an ID from its text form.
func ParseID(s string) (ID, error) {
	raw, err := decodeB64(s)
	if err != nil {
		return ID{}, err
	}
	if len(raw) != len(ID{}) {
		return ID{}, fmt.Errorf("protocol: an ID has 16 bytes, not %d", len(raw))
	}
	return ID(raw), nil
}

// labelPrefix starts every label, so nothing made for v1 fits another version.
const labelPrefix = "plop/v1/"

// tuple encodes a label and its fields, each preceded by its length as 4 big-endian bytes.
func tuple(label string, fields ...[]byte) []byte {
	label = labelPrefix + label
	size := 4 + len(label)
	for _, f := range fields {
		size += 4 + len(f)
	}
	out := make([]byte, 0, size)
	out = binary.BigEndian.AppendUint32(out, uint32(len(label)))
	out = append(out, label...)
	for _, f := range fields {
		out = binary.BigEndian.AppendUint32(out, uint32(len(f)))
		out = append(out, f...)
	}
	return out
}

func u64(n uint64) []byte { return binary.BigEndian.AppendUint64(nil, n) }

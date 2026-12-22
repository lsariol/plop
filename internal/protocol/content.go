package protocol

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"unicode/utf8"
)

const (
	MaxText           = 256 << 10
	MaxTags           = 20
	MaxTagLength      = 50 // characters
	MaxFiles          = 1000
	MaxSealedManifest = 1 << 20
	MaxChunks         = 1<<32 - 1
)

// ErrVersion is returned for a manifest or trailer from a newer protocol.
var ErrVersion = errors.New("protocol: made by a newer version of Plop")

// File describes one file in a manifest. Its name is only a suggestion to the receiver.
type File struct {
	Name       string `json:"name"`
	Size       uint64 `json:"size"`
	Type       string `json:"type,omitempty"`
	ModifiedAt int64  `json:"modified_at,omitempty"`
}

// Manifest is what a transfer holds, readable only by its destination.
type Manifest struct {
	V         int      `json:"v"`
	CreatedAt int64    `json:"created_at"`
	Text      string   `json:"text,omitempty"`
	Tags      []string `json:"tags,omitempty"`
	ChunkSize uint64   `json:"chunk_size"`
	Files     []File   `json:"files,omitempty"`
}

// Validate checks the manifest against the protocol's limits.
func (m *Manifest) Validate() error {
	switch {
	case m.V != 1:
		return ErrVersion
	case m.ChunkSize < MinChunkSize || m.ChunkSize > MaxChunkSize || m.ChunkSize&(m.ChunkSize-1) != 0:
		return fmt.Errorf("protocol: chunk size %d isn't a power of two from 256 KiB to 16 MiB", m.ChunkSize)
	case m.Text == "" && len(m.Files) == 0:
		return errors.New("protocol: the transfer is empty")
	case len(m.Text) > MaxText:
		return errors.New("protocol: the message is too long")
	case len(m.Tags) > MaxTags:
		return errors.New("protocol: too many tags")
	case len(m.Files) > MaxFiles:
		return errors.New("protocol: too many files")
	}
	for _, t := range m.Tags {
		if n := utf8.RuneCountInString(t); n == 0 || n > MaxTagLength {
			return errors.New("protocol: a tag is empty or too long")
		}
	}
	for _, f := range m.Files {
		// Sizes past 2^53 don't survive JavaScript's numbers.
		if f.Size >= 1<<53 {
			return errors.New("protocol: a file's size is impossible")
		}
	}
	if m.Chunks() > MaxChunks {
		return errors.New("protocol: the transfer has too many chunks")
	}
	return nil
}

// Seal checks and seals the manifest.
func (m *Manifest) Seal(s *Sealer) (Bytes, error) {
	if err := m.Validate(); err != nil {
		return nil, err
	}
	plain, err := json.Marshal(m)
	if err != nil {
		return nil, fmt.Errorf("protocol: manifest: %w", err)
	}
	sealed := s.SealManifest(plain)
	if len(sealed) > MaxSealedManifest {
		return nil, errors.New("protocol: the manifest is too large")
	}
	return sealed, nil
}

// checkVersion comes before the rest is read, since a newer version may have changed any other field.
func checkVersion(plain []byte) error {
	var v struct{ V int }
	if err := json.Unmarshal(plain, &v); err != nil {
		return fmt.Errorf("protocol: version: %w", err)
	}
	if v.V != 1 {
		return ErrVersion
	}
	return nil
}

// OpenManifest opens and checks a manifest.
func OpenManifest(s *Sealer, sealed []byte) (*Manifest, error) {
	if len(sealed) > MaxSealedManifest {
		return nil, errors.New("protocol: the manifest is too large")
	}
	plain, err := s.OpenManifest(sealed)
	if err != nil {
		return nil, err
	}
	if err := checkVersion(plain); err != nil {
		return nil, err
	}
	var m Manifest
	if err := json.Unmarshal(plain, &m); err != nil {
		return nil, fmt.Errorf("protocol: manifest: %w", err)
	}
	return &m, m.Validate()
}

// Piece is one chunk's share of a file.
type Piece struct {
	Place
	Offset uint64 // in the file, before compression
	Size   uint64
}

// Pieces lists every chunk of the transfer, in order; empty files have none.
func (m *Manifest) Pieces() []Piece {
	var out []Piece
	for i, f := range m.Files {
		for off := uint64(0); off < f.Size; off += m.ChunkSize {
			size := min(m.ChunkSize, f.Size-off)
			out = append(out, Piece{
				Place:  Place{Chunk: uint64(len(out)), File: uint64(i), Piece: off / m.ChunkSize, Last: off+size == f.Size},
				Offset: off,
				Size:   size,
			})
		}
	}
	return out
}

// Chunks counts the transfer's chunks without listing them, so a hostile size costs nothing.
func (m *Manifest) Chunks() uint64 {
	var n uint64
	for _, f := range m.Files {
		n += (f.Size + m.ChunkSize - 1) / m.ChunkSize
	}
	return n
}

// Codec is how a chunk's data is compressed: its plaintext's first byte.
type Codec byte

const (
	Stored Codec = 0
	Gzip   Codec = 1
	Zstd   Codec = 2
)

// EncodePiece compresses data when the codec makes it smaller, and stores it otherwise.
func EncodePiece(c Codec, data []byte) ([]byte, error) {
	if c == Gzip {
		var buf bytes.Buffer
		buf.WriteByte(byte(Gzip))
		w := gzip.NewWriter(&buf)
		if _, err := w.Write(data); err != nil {
			return nil, fmt.Errorf("protocol: gzip: %w", err)
		}
		if err := w.Close(); err != nil {
			return nil, fmt.Errorf("protocol: gzip: %w", err)
		}
		if buf.Len() < 1+len(data) {
			return buf.Bytes(), nil
		}
	} else if c != Stored {
		return nil, fmt.Errorf("protocol: codec %d can't be written here", c)
	}
	return append([]byte{byte(Stored)}, data...), nil
}

// DecodePiece returns a chunk's data, which must be exactly size bytes.
func DecodePiece(coded []byte, size uint64) ([]byte, error) {
	if len(coded) == 0 {
		return nil, errors.New("protocol: an empty chunk")
	}
	data := coded[1:]
	switch Codec(coded[0]) {
	case Stored:
	case Gzip:
		rest := bytes.NewReader(data)
		r, err := gzip.NewReader(rest)
		if err != nil {
			return nil, fmt.Errorf("protocol: gzip: %w", err)
		}
		r.Multistream(false) // browsers accept only one member, so everyone does
		// One byte past the size is enough to know it's wrong.
		if data, err = io.ReadAll(io.LimitReader(r, int64(size)+1)); err != nil {
			return nil, fmt.Errorf("protocol: gzip: %w", err)
		}
		if rest.Len() > 0 {
			return nil, errors.New("protocol: a chunk has data after its end")
		}
	default:
		return nil, fmt.Errorf("protocol: codec %d isn't supported", coded[0])
	}
	if uint64(len(data)) != size {
		return nil, errors.New("protocol: a piece has the wrong size")
	}
	return data, nil
}

// PieceHash is a piece's part in its file's digest.
func PieceHash(data []byte) [32]byte { return sha256.Sum256(data) }

// FileDigest combines the hashes of a file's pieces, in order.
func FileDigest(size uint64, pieces [][32]byte) Bytes {
	joined := make([]byte, 0, 32*len(pieces))
	for _, h := range pieces {
		joined = append(joined, h[:]...)
	}
	sum := sha256.Sum256(tuple("file", u64(size), joined))
	return sum[:]
}

// Trailer holds the files' digests, known only once everything has been read.
type Trailer struct {
	V       int     `json:"v"`
	Digests []Bytes `json:"digests"`
}

// Seal seals the trailer.
func (t *Trailer) Seal(s *Sealer) (Bytes, error) {
	plain, err := json.Marshal(t)
	if err != nil {
		return nil, fmt.Errorf("protocol: trailer: %w", err)
	}
	return s.SealTrailer(plain), nil
}

// OpenTrailer opens a trailer, which must have a digest for each of files files.
func OpenTrailer(s *Sealer, sealed []byte, files int) (*Trailer, error) {
	plain, err := s.OpenTrailer(sealed)
	if err != nil {
		return nil, err
	}
	if err := checkVersion(plain); err != nil {
		return nil, err
	}
	var t Trailer
	if err := json.Unmarshal(plain, &t); err != nil {
		return nil, fmt.Errorf("protocol: trailer: %w", err)
	}
	if len(t.Digests) != files {
		return nil, errors.New("protocol: the trailer doesn't match the manifest")
	}
	return &t, nil
}

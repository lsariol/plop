// Package storage keeps protocol v1's records in Postgres and its sealed chunks on disk.
package storage

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"path/filepath"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/lsariol/plop/internal/protocol"
)

// Store decides what requests could race for in transactions, locking the user's row, the account's, then a transfer's.
type Store struct {
	pool *pgxpool.Pool
	dir  string // chunks live here, in a folder of their own in the payload folder
	now  func() time.Time
	log  *slog.Logger
}

// New returns a Store keeping chunks under payloadDir; now is the clock, so tests can move it.
func New(pool *pgxpool.Pool, payloadDir string, now func() time.Time, log *slog.Logger) *Store {
	return &Store{pool: pool, dir: filepath.Join(payloadDir, "v1"), now: now, log: log}
}

// Code is an error code of the protocol; clients act on it.
type Code string

const (
	InvalidRequest     Code = "invalid_request"
	InvalidSignature   Code = "invalid_signature"
	InvalidCode        Code = "invalid_code"
	SignedOut          Code = "signed_out"
	NotTrusted         Code = "not_trusted"
	DeviceRevoked      Code = "device_revoked"
	Forbidden          Code = "forbidden"
	CrossOrigin        Code = "cross_origin"
	NotFound           Code = "not_found"
	Conflict           Code = "conflict"
	WrongState         Code = "wrong_state"
	DestinationOffline Code = "destination_offline"
	DestinationRevoked Code = "destination_revoked"
	StaleKey           Code = "stale_key"
	MissingChunks      Code = "missing_chunks"
	TooLarge           Code = "too_large"
	DigestMismatch     Code = "digest_mismatch"
	ClientTooOld       Code = "client_too_old"
	RateLimited        Code = "rate_limited"
	QuotaFull          Code = "quota_full"
	BufferFull         Code = "buffer_full"
	Internal           Code = "internal"
	Unavailable        Code = "unavailable"
)

// Refusal is an answer the client can act on, as opposed to something that broke here.
type Refusal struct {
	Code       Code
	Message    string
	RetryAfter time.Duration
	Missing    []Range // with MissingChunks
	// KeepReceived, with DeviceRevoked, asks the device to keep what it received.
	KeepReceived bool
}

func (r *Refusal) Error() string { return string(r.Code) + ": " + r.Message }

func Refuse(code Code, message string) error { return &Refusal{Code: code, Message: message} }

// txTimeout is far longer than any transaction takes.
const txTimeout = 30 * time.Second

// inTx runs f in a transaction; what names the work in an error that isn't a Refusal.
func (s *Store) inTx(ctx context.Context, what string, f func(pgx.Tx) error) error {
	// A client that leaves mustn't cancel the commit: it might go through all the same, and nobody would be told.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), txTimeout)
	defer cancel()
	return dbError(what, pgx.BeginFunc(ctx, s.pool, f))
}

func dbError(what string, err error) error {
	var refused *Refusal
	if err == nil || errors.As(err, &refused) {
		return err
	}
	return fmt.Errorf("database: %s: %w", what, err)
}

// idColumn scans a 16-byte column into an ID.
type idColumn struct{ id *protocol.ID }

func (c idColumn) ScanBytes(b []byte) error {
	if b == nil {
		*c.id = protocol.ID{}
		return nil
	}
	if len(b) != len(c.id) {
		return fmt.Errorf("an ID column has %d bytes", len(b))
	}
	copy(c.id[:], b)
	return nil
}

// idOrNull is how an ID that may be missing is written: null instead of zeros.
func idOrNull(id protocol.ID) *protocol.ID {
	if id == (protocol.ID{}) {
		return nil
	}
	return &id
}

// Optional is a field of a request that may be left out, which isn't the same as null.
type Optional[T any] struct {
	Given bool
	Value *T // nil for null
}

func (o *Optional[T]) UnmarshalJSON(b []byte) error {
	o.Given = true
	return json.Unmarshal(b, &o.Value)
}

func collectIDs(rows pgx.Rows, err error) ([]protocol.ID, error) {
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (id protocol.ID, err error) {
		return id, row.Scan(idColumn{&id})
	})
}

func hash(b []byte) []byte {
	sum := sha256.Sum256(b)
	return sum[:]
}

// HashToken is how a session token is stored and looked up.
func HashToken(token string) []byte { return hash([]byte(token)) }

func newToken() string {
	b := make([]byte, 32)
	rand.Read(b)
	text, _ := protocol.Bytes(b).MarshalText()
	return string(text)
}

// codeAlphabet leaves out the characters people mix up: 0 and O, 1, I and L, U and V.
const codeAlphabet = "23456789ABCDEFGHJKMNPQRSTVWXYZ"

// newCode returns a code to type, in groups of four: "ABCD-EFGH".
func newCode(groups int) string {
	var code strings.Builder
	for n := 0; n < groups*4; {
		var b [1]byte
		rand.Read(b[:])
		// 240 is the last multiple of 30 that fits, so no character is likelier.
		if b[0] >= 240 {
			continue
		}
		if n > 0 && n%4 == 0 {
			code.WriteByte('-')
		}
		code.WriteByte(codeAlphabet[int(b[0])%len(codeAlphabet)])
		n++
	}
	return code.String()
}

// hashCode is how a typed code is stored and looked up, whatever its case, dashes and spaces.
func hashCode(code string) []byte {
	return hash([]byte(strings.ToUpper(strings.NewReplacer("-", "", " ", "").Replace(code))))
}

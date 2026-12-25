package storage

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/lsariol/plop/internal/protocol"
)

// The states of a transfer; the last four are final.
const (
	Open      = "open"
	Ready     = "ready"
	Delivered = "delivered"
	Canceled  = "canceled"
	Expired   = "expired"
	Failed    = "failed"
)

// The results a receipt can sign.
const (
	ResultDelivered = "delivered"
	ResultDeclined  = "declined"
	ResultFailed    = "failed"
)

const (
	// openIdle and relayOpenIdle end a transfer whose sender stopped sending.
	openIdle      = time.Hour
	relayOpenIdle = 10 * time.Minute
	// minSealedChunk is a sealed chunk of one byte: nonce, tag, codec and the byte.
	minSealedChunk = protocol.SealOverhead + 2
	maxTrailer     = 64 << 10 // 1000 digests fit
	maxRoute       = 4 << 10
	pageSize       = 100
)

// Range is the first and last of a run of chunks.
type Range [2]int64

// Transfer is the server's record of one transfer.
type Transfer struct {
	Account, ID, Sender, Destination protocol.ID

	KeyNo     int64
	State     string
	Reason    *string
	Result    *string
	Receipt   []byte
	Chunks    int64
	Bytes     int64
	Stored    int64 // chunks on the server now
	Received  int64 // chunks the destination holds
	Direct    bool
	Route     json.RawMessage
	Signature []byte

	CreatedAt  time.Time
	ReadyAt    *time.Time
	ExpiresAt  *time.Time
	FinishedAt *time.Time

	// Only filled in by SealedTransfer.
	SealedKey, SealedManifest, SealedTrailer []byte

	policy         string
	holdSeconds    *int64
	uploadedChunks int64
	uploadedBytes  int64
	reservedBytes  int64
	storedBytes    int64
	manifestHash   []byte
	contentHash    []byte
}

func (t *Transfer) final() bool { return t.State != Open && t.State != Ready }

// Routes a transfer's chunks can take.
const (
	RouteDirect = "direct"
	RouteServer = "server"
	RouteBoth   = "both"
)

// Taken is the route a transfer that ended took, as far as its chunks got.
func (t *Transfer) Taken() string {
	arrived := t.Received
	if t.State == Delivered {
		arrived = t.Chunks
	}
	switch {
	case !t.Direct || t.uploadedChunks >= arrived:
		return RouteServer
	case t.uploadedChunks == 0:
		return RouteDirect
	}
	return RouteBoth
}

func (t *Transfer) route() protocol.Route {
	return protocol.Route{Account: t.Account, Transfer: t.ID, Sender: t.Sender, Destination: t.Destination, KeyNo: uint64(t.KeyNo)}
}

// Overdue reports a transfer whose time ran out before the cleanup got to it.
func (t *Transfer) Overdue(now time.Time) bool {
	return !t.final() && t.ExpiresAt != nil && !t.ExpiresAt.After(now)
}

const transferColumns = `account_id, id, sender_id, destination_id, key_no, state, reason, result, receipt, chunks, bytes,
	stored_chunks, received_chunks, direct, route, signature, created_at, ready_at, expires_at, finished_at,
	policy, hold_seconds, uploaded_chunks, uploaded_bytes, reserved_bytes, stored_bytes, manifest_hash, content_hash`

func scanTransfer(row pgx.Row) (t Transfer, err error) {
	err = row.Scan(idColumn{&t.Account}, idColumn{&t.ID}, idColumn{&t.Sender}, idColumn{&t.Destination}, &t.KeyNo,
		&t.State, &t.Reason, &t.Result, &t.Receipt, &t.Chunks, &t.Bytes,
		&t.Stored, &t.Received, &t.Direct, (*[]byte)(&t.Route), &t.Signature, &t.CreatedAt, &t.ReadyAt, &t.ExpiresAt, &t.FinishedAt,
		&t.policy, &t.holdSeconds, &t.uploadedChunks, &t.uploadedBytes, &t.reservedBytes, &t.storedBytes, &t.manifestHash, &t.contentHash)
	return t, err
}

func collectTransfers(rows pgx.Rows, err error) ([]Transfer, error) {
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (Transfer, error) { return scanTransfer(row) })
}

// NewTransfer is what a sender sends to create one.
type NewTransfer struct {
	ID             protocol.ID    `json:"id"`
	Destination    protocol.ID    `json:"destination_id"`
	KeyNo          int64          `json:"key_no"`
	SealedKey      protocol.Bytes `json:"sealed_key"`
	SealedManifest protocol.Bytes `json:"sealed_manifest"`
	Signature      protocol.Bytes `json:"signature"`
	Chunks         int64          `json:"chunks"`
	Bytes          int64          `json:"bytes"`
	Direct         bool           `json:"direct"`
}

func (n *NewTransfer) check(sender protocol.ID) error {
	switch {
	case n.ID == protocol.ID{} || n.Destination == protocol.ID{}:
		return Refuse(InvalidRequest, "id and destination_id are required.")
	case n.Destination == sender:
		return Refuse(InvalidRequest, "A device can't send to itself.")
	case n.KeyNo < 1 || n.KeyNo > maxSafeInteger:
		return Refuse(InvalidRequest, "key_no is out of range.")
	case len(n.SealedKey) != protocol.SealedKeySize:
		return Refuse(InvalidRequest, "sealed_key has the wrong size.")
	case len(n.SealedManifest) > protocol.MaxSealedManifest:
		return Refuse(TooLarge, "The sealed manifest is over 1 MiB.")
	case len(n.SealedManifest) <= protocol.SealOverhead:
		return Refuse(InvalidRequest, "sealed_manifest is too short.")
	case n.Chunks < 0 || n.Chunks > protocol.MaxChunks:
		return Refuse(InvalidRequest, "chunks is out of range.")
	case n.Bytes < n.Chunks*minSealedChunk || n.Bytes > maxSafeInteger || (n.Chunks == 0 && n.Bytes != 0):
		return Refuse(InvalidRequest, "bytes doesn't fit the number of chunks.")
	}
	return nil
}

// contentHash covers everything a repeated create must repeat; every field has a fixed size or is hashed.
func (n *NewTransfer) contentHash(sender protocol.ID) []byte {
	b := bytes.Join([][]byte{sender[:], n.Destination[:], hash(n.SealedKey), hash(n.SealedManifest), hash(n.Signature)}, nil)
	for _, v := range []int64{n.KeyNo, n.Chunks, n.Bytes} {
		b = binary.BigEndian.AppendUint64(b, uint64(v))
	}
	if n.Direct {
		b = append(b, 1)
	}
	return hash(b)
}

// CreateTransfer opens a transfer and reserves its share of the quota; created is false for a repeat.
func (s *Store) CreateTransfer(ctx context.Context, c Caller, n NewTransfer, destinationOnline bool) (t Transfer, created bool, err error) {
	if err := n.check(c.Device.ID); err != nil {
		return t, false, err
	}
	route := protocol.Route{Account: c.Account, Transfer: n.ID, Sender: c.Device.ID, Destination: n.Destination, KeyNo: uint64(n.KeyNo)}
	if protocol.VerifyTransfer(route, []byte(c.Device.SignPub), n.SealedKey, n.SealedManifest, n.Signature) != nil {
		return t, false, Refuse(InvalidSignature, "The transfer's signature is wrong.")
	}
	content := n.contentHash(c.Device.ID)

	err = s.inTx(ctx, "create the transfer", func(tx pgx.Tx) error {
		policy, err := lockAccount(ctx, tx, c.Account)
		if err != nil {
			return err
		}
		t, err = scanTransfer(tx.QueryRow(ctx,
			`SELECT `+transferColumns+` FROM transfers WHERE account_id = $1 AND id = $2`, c.Account[:], n.ID[:]))
		if err == nil {
			if !bytes.Equal(t.contentHash, content) {
				return Refuse(Conflict, "This transfer ID was used for something else.")
			}
			return nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}

		if err := s.checkEnds(ctx, tx, c, n); err != nil {
			return err
		}
		if policy.Name == Relay && !destinationOnline {
			return Refuse(DestinationOffline, "The other device isn't connected.")
		}
		reserved, err := s.reserve(ctx, tx, c.Account, policy, n)
		if err != nil {
			return err
		}
		created = true
		now := s.now()
		t, err = scanTransfer(tx.QueryRow(ctx,
			`INSERT INTO transfers (account_id, id, sender_id, destination_id, key_no, sealed_key, sealed_manifest, signature,
                                    manifest_hash, content_hash, chunks, bytes, direct, policy, hold_seconds,
                                    reserved_bytes, created_at, expires_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
             RETURNING `+transferColumns,
			c.Account[:], n.ID[:], c.Device.ID[:], n.Destination[:], n.KeyNo, []byte(n.SealedKey), []byte(n.SealedManifest),
			[]byte(n.Signature), hash(n.SealedManifest), content, n.Chunks, n.Bytes, n.Direct, policy.Name, policy.HoldSeconds,
			reserved, now, now.Add(idleTime(policy.Name))))
		return err
	})
	return t, created, err
}

func idleTime(policy string) time.Duration {
	if policy == Relay {
		return relayOpenIdle
	}
	return openIdle
}

// checkEnds makes sure both devices are trusted now, and the key is the destination's current one.
func (s *Store) checkEnds(ctx context.Context, tx pgx.Tx, c Caller, n NewTransfer) error {
	sender, err := getDevice(ctx, tx, c.Account, c.Device.ID)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	if sender.State != Trusted {
		return refuseUntrusted(ctx, tx, c.Account, sender, "This device can't send.")
	}
	destination, err := destinationDevice(ctx, tx, c.Account, n.Destination)
	if err != nil {
		return err
	}
	if destination.KeyNo != uint64(n.KeyNo) {
		return Refuse(StaleKey, "The other device has a new encryption key.")
	}
	return nil
}

// destinationDevice returns a trusted device of the account, or refuses one that can't be sent to.
func destinationDevice(ctx context.Context, tx pgx.Tx, account, id protocol.ID) (Device, error) {
	d, err := getDevice(ctx, tx, account, id)
	if errors.Is(err, pgx.ErrNoRows) {
		revoked, err := isRevoked(ctx, tx, account, id)
		if err != nil {
			return d, err
		}
		if !revoked {
			return d, Refuse(NotFound, "There's no such destination.")
		}
		d.State = Revoked
	} else if err != nil {
		return d, err
	}
	switch d.State {
	case Revoked:
		return d, Refuse(DestinationRevoked, "The other device was removed from the account.")
	case Pending:
		return d, Refuse(WrongState, "The other device is still waiting for approval.")
	}
	return d, nil
}

// reserve checks a new transfer against the policy and returns the bytes to set aside for it.
func (s *Store) reserve(ctx context.Context, tx pgx.Tx, account protocol.ID, p Policy, n NewTransfer) (int64, error) {
	stays := p.Name != Relay && !n.Direct // everything it sends will wait on the server
	if n.Bytes > p.MaxTransferBytes || (stays && n.Bytes > p.PendingBytes) {
		return 0, Refuse(TooLarge, "This is more than the account can send at once.")
	}
	used, err := s.usage(ctx, tx, account)
	if err != nil {
		return 0, err
	}
	if used.Transfers >= p.PendingTransfers {
		return 0, quotaFull(p, "Too many transfers are waiting to be delivered.")
	}
	if !stays {
		return 0, nil
	}
	if used.Bytes+n.Bytes > p.PendingBytes {
		return 0, quotaFull(p, "There's no room for this until something waiting is delivered.")
	}
	return n.Bytes, nil
}

// quotaFull tells a relaying sender to slow down, and any other that the quota is used up.
func quotaFull(p Policy, message string) error {
	if p.Name == Relay {
		return &Refusal{Code: BufferFull, Message: message, RetryAfter: 2 * time.Second}
	}
	return Refuse(QuotaFull, message)
}

// Transfer returns one of the account's transfers without its sealed parts.
func (s *Store) Transfer(ctx context.Context, account, id protocol.ID) (Transfer, error) {
	t, err := scanTransfer(s.pool.QueryRow(ctx,
		`SELECT `+transferColumns+` FROM transfers WHERE account_id = $1 AND id = $2`, account[:], id[:]))
	if errors.Is(err, pgx.ErrNoRows) {
		return t, Refuse(NotFound, "There's no such transfer.")
	}
	return t, dbError("read the transfer", err)
}

// ReadSealed fills in the transfer's sealed parts, which are gone once it's over.
func (s *Store) ReadSealed(ctx context.Context, t *Transfer) error {
	err := s.pool.QueryRow(ctx,
		`SELECT sealed_key, sealed_manifest, sealed_trailer FROM transfers WHERE account_id = $1 AND id = $2`,
		t.Account[:], t.ID[:]).Scan(&t.SealedKey, &t.SealedManifest, &t.SealedTrailer)
	return dbError("read the sealed manifest", err)
}

// TransferFilter narrows a list of a device's transfers.
type TransferFilter struct {
	States []string     // empty for all
	Role   string       // "sender", "destination" or "" for both
	After  *protocol.ID // only those older than this one
}

// Transfers lists a device's transfers, newest first, 100 at a time.
func (s *Store) Transfers(ctx context.Context, account, device protocol.ID, f TransferFilter) ([]Transfer, error) {
	var before *time.Time
	var beforeID []byte
	if f.After != nil {
		t, err := s.Transfer(ctx, account, *f.After)
		if err != nil {
			return nil, err
		}
		before, beforeID = &t.CreatedAt, t.ID[:]
	}
	list, err := collectTransfers(s.pool.Query(ctx,
		`SELECT `+transferColumns+` FROM transfers
          WHERE account_id = $1
            AND ((sender_id = $2 AND $3 <> 'destination') OR (destination_id = $2 AND $3 <> 'sender'))
            AND (coalesce(cardinality($4::text[]), 0) = 0 OR state = ANY($4))
            AND ($5::timestamptz IS NULL OR (created_at, id) < ($5, $6::bytea))
          ORDER BY created_at DESC, id DESC LIMIT $7`,
		account[:], device[:], f.Role, f.States, before, beforeID, pageSize))
	return list, dbError("list the transfers", err)
}

// lockTransfer reads a transfer for a change. One that ran out counts as expired already.
func (s *Store) lockTransfer(ctx context.Context, tx pgx.Tx, account, id protocol.ID) (Transfer, error) {
	t, err := scanTransfer(tx.QueryRow(ctx,
		`SELECT `+transferColumns+` FROM transfers WHERE account_id = $1 AND id = $2 FOR UPDATE`, account[:], id[:]))
	if errors.Is(err, pgx.ErrNoRows) {
		return t, Refuse(NotFound, "There's no such transfer.")
	}
	if err == nil && t.Overdue(s.now()) {
		t.State = Expired
	}
	return t, err
}

func wrongState(t Transfer) error {
	return Refuse(WrongState, fmt.Sprintf("The transfer is %s.", t.State))
}

// finish ends the unfinished transfers matching where (its arguments start at $4); RemoveContent deletes their files.
func (s *Store) finish(ctx context.Context, tx pgx.Tx, state, reason, where string, args ...any) ([]Transfer, error) {
	ended, err := collectTransfers(tx.Query(ctx,
		`UPDATE transfers SET state = $1, reason = nullif($2, ''), finished_at = $3,
                reserved_bytes = 0, stored_chunks = 0, stored_bytes = 0,
                sealed_key = NULL, sealed_manifest = NULL, sealed_trailer = NULL
          WHERE (account_id, id) IN (
                SELECT account_id, id FROM transfers
                 WHERE state IN ('open', 'ready') AND `+where+` ORDER BY account_id, id FOR UPDATE)
         RETURNING `+transferColumns,
		append([]any{state, reason, s.now()}, args...)...))
	if err != nil {
		return nil, err
	}
	for _, t := range ended {
		if _, err := tx.Exec(ctx,
			`DELETE FROM transfer_chunks WHERE account_id = $1 AND transfer_id = $2`, t.Account[:], t.ID[:],
		); err != nil {
			return nil, err
		}
	}
	return ended, nil
}

func (s *Store) finishOne(ctx context.Context, tx pgx.Tx, t Transfer, state, reason string) (Transfer, error) {
	ended, err := s.finish(ctx, tx, state, reason, `account_id = $4 AND id = $5`, t.Account[:], t.ID[:])
	if err != nil {
		return t, err
	}
	return ended[0], nil
}

// Received adds chunks the destination holds; a relayed transfer's are deleted here.
func (s *Store) Received(ctx context.Context, account, id protocol.ID, ranges []Range) (t Transfer, err error) {
	var first, last []int64
	for _, r := range ranges {
		first, last = append(first, r[0]), append(last, r[1])
	}
	var dropped []int64
	err = s.inTx(ctx, "record received chunks", func(tx pgx.Tx) error {
		if t, err = s.lockTransfer(ctx, tx, account, id); err != nil {
			return err
		}
		if t.State == Delivered {
			return nil // a report that arrived after the receipt
		}
		if t.final() {
			return wrongState(t)
		}
		for _, r := range ranges {
			if r[0] < 0 || r[1] < r[0] || r[1] >= t.Chunks {
				return Refuse(InvalidRequest, "ranges must be pairs of chunk numbers, first and last.")
			}
		}
		if len(ranges) > 0 {
			if _, err := tx.Exec(ctx,
				`UPDATE transfers SET received = received +
                        (SELECT range_agg(int8range(f, l, '[]')) FROM unnest($3::bigint[], $4::bigint[]) AS r(f, l))
                  WHERE account_id = $1 AND id = $2`, account[:], id[:], first, last,
			); err != nil {
				return err
			}
		}
		if t.policy == Relay {
			if dropped, err = dropReceived(ctx, tx, t); err != nil {
				return err
			}
		}
		expires := t.ExpiresAt
		if t.State == Open {
			at := s.now().Add(idleTime(t.policy))
			expires = &at
		}
		t, err = scanTransfer(tx.QueryRow(ctx,
			`UPDATE transfers SET expires_at = $3,
                    received_chunks = (SELECT coalesce(sum(upper(r) - lower(r)), 0) FROM unnest(received) r)
              WHERE account_id = $1 AND id = $2 RETURNING `+transferColumns, account[:], id[:], expires))
		return err
	})
	if err == nil {
		s.removeChunkFiles(t, dropped)
	}
	return t, err
}

// dropReceived forgets the stored chunks the destination has, and gives back their room.
func dropReceived(ctx context.Context, tx pgx.Tx, t Transfer) ([]int64, error) {
	rows, err := tx.Query(ctx,
		`WITH gone AS (
             DELETE FROM transfer_chunks c USING transfers t
              WHERE t.account_id = $1 AND t.id = $2 AND c.account_id = $1 AND c.transfer_id = $2 AND t.received @> c.n
             RETURNING c.n, c.size),
         freed AS (
             UPDATE transfers t SET stored_chunks = stored_chunks - g.count, stored_bytes = stored_bytes - g.size,
                                    reserved_bytes = reserved_bytes - g.size
               FROM (SELECT count(*) AS count, coalesce(sum(size), 0)::bigint AS size FROM gone) g
              WHERE t.account_id = $1 AND t.id = $2)
         SELECT n FROM gone`, t.Account[:], t.ID[:])
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[int64])
}

// Complete marks a transfer as fully sent, once every chunk is here or with the destination.
func (s *Store) Complete(ctx context.Context, account, id protocol.ID, trailer []byte) (t Transfer, changed bool, err error) {
	if len(trailer) <= protocol.SealOverhead || len(trailer) > maxTrailer {
		return t, false, Refuse(InvalidRequest, "sealed_trailer has an impossible size.")
	}
	err = s.inTx(ctx, "complete the transfer", func(tx pgx.Tx) error {
		if t, err = s.lockTransfer(ctx, tx, account, id); err != nil {
			return err
		}
		switch t.State {
		case Open:
		case Ready, Delivered:
			return nil
		default:
			return wrongState(t)
		}
		missing, err := ranges(tx.Query(ctx,
			`SELECT lower(r), upper(r) - 1 FROM transfers t,
                    unnest(int8multirange(int8range(0, t.chunks)) - t.received - coalesce(
                        (SELECT range_agg(int8range(n, n, '[]')) FROM transfer_chunks WHERE account_id = $1 AND transfer_id = $2),
                        '{}')) r
              WHERE t.account_id = $1 AND t.id = $2`, account[:], id[:]))
		if err != nil {
			return err
		}
		if len(missing) > 0 {
			return &Refusal{Code: MissingChunks, Message: "Some chunks haven't arrived.", Missing: missing}
		}
		var expires *time.Time
		if t.holdSeconds != nil {
			at := s.now().Add(time.Duration(*t.holdSeconds) * time.Second)
			expires = &at
		}
		changed = true
		// Nothing more is coming, so it keeps only the room it uses.
		t, err = scanTransfer(tx.QueryRow(ctx,
			`UPDATE transfers SET state = 'ready', sealed_trailer = $3, ready_at = $4, expires_at = $5, reserved_bytes = stored_bytes
              WHERE account_id = $1 AND id = $2 RETURNING `+transferColumns, account[:], id[:], trailer, s.now(), expires))
		return err
	})
	return t, changed, err
}

func ranges(rows pgx.Rows, err error) ([]Range, error) {
	if err != nil {
		return nil, err
	}
	return pgx.AppendRows([]Range{}, rows, func(row pgx.CollectableRow) (r Range, err error) {
		return r, row.Scan(&r[0], &r[1])
	})
}

// ChunkRanges returns which chunks are stored here and which the destination holds.
func (s *Store) ChunkRanges(ctx context.Context, t Transfer) (stored, received []Range, err error) {
	stored, err = ranges(s.pool.Query(ctx,
		`SELECT lower(r), upper(r) - 1 FROM unnest(
                (SELECT range_agg(int8range(n, n, '[]')) FROM transfer_chunks WHERE account_id = $1 AND transfer_id = $2)) r`,
		t.Account[:], t.ID[:]))
	if err == nil {
		received, err = ranges(s.pool.Query(ctx,
			`SELECT lower(r), upper(r) - 1 FROM transfers t, unnest(t.received) r WHERE t.account_id = $1 AND t.id = $2`,
			t.Account[:], t.ID[:]))
	}
	return stored, received, dbError("list the chunks", err)
}

// Cancel withdraws a transfer for its sender.
func (s *Store) Cancel(ctx context.Context, account, id protocol.ID) (t Transfer, changed bool, err error) {
	err = s.inTx(ctx, "cancel the transfer", func(tx pgx.Tx) error {
		if t, err = s.lockTransfer(ctx, tx, account, id); err != nil {
			return err
		}
		if t.State == Canceled {
			return nil
		}
		if t.final() {
			return wrongState(t)
		}
		changed = true
		t, err = s.finishOne(ctx, tx, t, Canceled, "")
		return err
	})
	return t, changed, err
}

var reasonPattern = regexp.MustCompile(`^[a-z0-9_]{1,40}$`)

// Receipt is the destination's signed word on what became of a transfer.
type Receipt struct {
	Result string         `json:"result"`
	Reason string         `json:"reason"`
	Sig    protocol.Bytes `json:"receipt"`
}

// AddReceipt ends a transfer as its destination says; "delivered" counts even after it ended another way.
func (s *Store) AddReceipt(ctx context.Context, c Caller, id protocol.ID, r Receipt) (t Transfer, changed bool, err error) {
	state, ok := map[string]string{ResultDelivered: Delivered, ResultDeclined: Canceled, ResultFailed: Failed}[r.Result]
	if !ok {
		return t, false, Refuse(InvalidRequest, "result must be delivered, declined or failed.")
	}
	if r.Reason != "" && !reasonPattern.MatchString(r.Reason) {
		return t, false, Refuse(InvalidRequest, "reason must be a short code such as chunks_lost.")
	}
	if state == Delivered {
		r.Reason = ""
	}
	err = s.inTx(ctx, "take the receipt", func(tx pgx.Tx) error {
		if t, err = s.lockTransfer(ctx, tx, c.Account, id); err != nil {
			return err
		}
		if protocol.VerifyReceiptHash(t.route(), []byte(c.Device.SignPub), [32]byte(t.manifestHash), r.Result, r.Sig) != nil {
			return Refuse(InvalidSignature, "The receipt's signature is wrong.")
		}
		if t.Result != nil && *t.Result == r.Result {
			return nil
		}
		if state == Delivered && t.State == Open {
			return Refuse(WrongState, "The sender hasn't finished this transfer.")
		}
		if state != Delivered && t.final() {
			return wrongState(t)
		}
		if _, err := s.finish(ctx, tx, state, r.Reason, `account_id = $4 AND id = $5`, c.Account[:], id[:]); err != nil {
			return err
		}
		changed = true
		t, err = scanTransfer(tx.QueryRow(ctx,
			`UPDATE transfers SET state = $3, reason = nullif($4, ''), result = $5, receipt = $6, finished_at = $7
              WHERE account_id = $1 AND id = $2 RETURNING `+transferColumns,
			c.Account[:], id[:], state, r.Reason, r.Result, []byte(r.Sig), s.now()))
		return err
	})
	return t, changed, err
}

// SetRoute records which route carried how much, as the sender counted it.
func (s *Store) SetRoute(ctx context.Context, account, id protocol.ID, route json.RawMessage) (Transfer, error) {
	if len(route) > maxRoute || !bytes.HasPrefix(route, []byte("{")) || !utf8.Valid(route) {
		return Transfer{}, Refuse(InvalidRequest, "route must be a JSON object of at most 4 KiB.")
	}
	t, err := scanTransfer(s.pool.QueryRow(ctx,
		`UPDATE transfers SET route = $3 WHERE account_id = $1 AND id = $2 RETURNING `+transferColumns, account[:], id[:], string(route)))
	return t, dbError("save the route", err)
}

package storage

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/lsariol/plop/internal/protocol"
	"github.com/lsariol/plop/internal/store"
)

// pairingTTL is how long a QR code or short code works, and how long an introduction may take.
const pairingTTL = 10 * time.Minute

// CreatePairing registers a trusted device's QR code and returns the short code beside it.
// Repeating it gives a new short code, since the server doesn't keep the first one.
func (s *Store) CreatePairing(ctx context.Context, c Caller, id protocol.ID, joinTokenHash []byte) (code string, expires time.Time, err error) {
	if len(joinTokenHash) != 32 {
		return "", expires, Refuse(InvalidRequest, "join_token_hash must be a SHA-256.")
	}
	code = newCode(2)
	err = s.pool.QueryRow(ctx,
		`INSERT INTO pairings AS p (id, account_id, maker_id, join_token_hash, code_hash, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (id) DO UPDATE SET code_hash = excluded.code_hash
           WHERE p.account_id = $2 AND p.maker_id = $3 AND p.join_token_hash = $4 AND p.used_by IS NULL
         RETURNING expires_at`,
		id[:], c.Account[:], c.Device.ID[:], joinTokenHash, hashCode(code), s.now().Add(pairingTTL),
	).Scan(&expires)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", expires, Refuse(Conflict, "This pairing ID is already in use.")
	}
	return code, expires, dbError("create the pairing", err)
}

// CancelPairing withdraws the caller's pairing, and sign-ins from it that haven't registered a device.
func (s *Store) CancelPairing(ctx context.Context, c Caller, id protocol.ID) error {
	tag, err := s.pool.Exec(ctx,
		`DELETE FROM pairings WHERE id = $1 AND account_id = $2 AND maker_id = $3`, id[:], c.Account[:], c.Device.ID[:])
	if err != nil {
		return dbError("cancel the pairing", err)
	}
	if tag.RowsAffected() == 0 {
		return Refuse(NotFound, "There's no such pairing.")
	}
	return nil
}

// The steps two devices take to be introduced.
const (
	StepQR      = "qr"
	StepCommit  = "commit"
	StepNonceB  = "nonce_b"
	StepNonceA  = "nonce_a"
	StepApprove = "approve"
	StepReject  = "reject"
)

// PairingStep is one message between two devices that are being introduced.
type PairingStep struct {
	Step      string              `json:"step"`
	From      protocol.ID         `json:"from"`
	PairingID *protocol.ID        `json:"pairing_id,omitempty"`
	MAC       protocol.Bytes      `json:"mac,omitempty"`
	Commit    protocol.Bytes      `json:"commit,omitempty"`
	Nonce     protocol.Bytes      `json:"nonce,omitempty"`
	Approval  *protocol.Statement `json:"approval,omitempty"`
}

// only returns the step with just the fields its kind has, or a refusal if one is malformed.
func (p PairingStep) only() (PairingStep, error) {
	out := PairingStep{Step: p.Step, From: p.From}
	ok := true
	switch p.Step {
	case StepQR:
		out.PairingID, out.MAC, out.Approval = p.PairingID, p.MAC, p.Approval
		ok = p.PairingID != nil && len(p.MAC) == 32 && p.Approval != nil
	case StepCommit:
		out.Commit, ok = p.Commit, len(p.Commit) == 32
	case StepNonceA, StepNonceB:
		out.Nonce, ok = p.Nonce, len(p.Nonce) == 32
	case StepApprove:
		out.Approval, ok = p.Approval, p.Approval != nil
	case StepReject:
	default:
		ok = false
	}
	if !ok {
		return out, Refuse(InvalidRequest, "This isn't a complete pairing step.")
	}
	return out, nil
}

// introduction is the current attempt to introduce device to peer.
type introduction struct {
	device, peer protocol.ID
	steps        []PairingStep
}

func (i introduction) has(step string, from protocol.ID) bool {
	return slices.ContainsFunc(i.steps, func(p PairingStep) bool { return p.Step == step && p.From == from })
}

// introductionOf returns the attempt for a device; one that ran out counts as none.
func (s *Store) introductionOf(ctx context.Context, db store.DB, account, device protocol.ID) (introduction, error) {
	in := introduction{device: device}
	rows, err := db.Query(ctx,
		`SELECT peer_id, body FROM pairing_messages
          WHERE account_id = $1 AND device_id = $2
            AND (SELECT min(created_at) FROM pairing_messages WHERE account_id = $1 AND device_id = $2) > $3
          ORDER BY seq`, account[:], device[:], s.now().Add(-pairingTTL))
	if err != nil {
		return in, err
	}
	in.steps, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (p PairingStep, err error) {
		var body []byte
		if err := row.Scan(idColumn{&in.peer}, &body); err != nil {
			return p, err
		}
		return p, json.Unmarshal(body, &p)
	})
	return in, err
}

// peerOf returns the device this one is being introduced to: by an attempt, else by the pairing it joined.
func (s *Store) peerOf(ctx context.Context, db store.DB, account, device protocol.ID) (*protocol.ID, error) {
	in, err := s.introductionOf(ctx, db, account, device)
	if err != nil {
		return nil, err
	}
	if len(in.steps) > 0 {
		return &in.peer, nil
	}
	var maker protocol.ID
	err = db.QueryRow(ctx,
		`SELECT maker_id FROM pairings WHERE account_id = $1 AND used_by = $2 AND expires_at > $3
          ORDER BY expires_at DESC LIMIT 1`, account[:], device[:], s.now(),
	).Scan(idColumn{&maker})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	return &maker, err
}

// PairingSteps returns the attempt for a device, to that device or the one introducing it.
func (s *Store) PairingSteps(ctx context.Context, c Caller, device protocol.ID) ([]PairingStep, error) {
	if c.Device.State != Trusted && c.Device.ID != device {
		return nil, Refuse(NotTrusted, "This device is waiting for approval.")
	}
	if _, err := getDevice(ctx, s.pool, c.Account, device); errors.Is(err, pgx.ErrNoRows) {
		return nil, Refuse(NotFound, "There's no such device.")
	} else if err != nil {
		return nil, dbError("read the device", err)
	}
	in, err := s.introductionOf(ctx, s.pool, c.Account, device)
	if err != nil {
		return nil, dbError("read the pairing", err)
	}
	if len(in.steps) > 0 && c.Device.ID != device && c.Device.ID != in.peer {
		return nil, Refuse(Forbidden, "Another device is approving this one.")
	}
	if in.steps == nil {
		in.steps = []PairingStep{}
	}
	return in.steps, nil
}

// PairingOutcome is what one step led to.
type PairingOutcome struct {
	Step    PairingStep
	To      []protocol.ID // who to pass it on to; empty for a step repeated or without a peer
	Changed bool          // the devices or statements changed
}

// AddPairingStep checks a step's order and sender, keeps it, and applies the approvals in it.
func (s *Store) AddPairingStep(ctx context.Context, c Caller, device protocol.ID, step PairingStep) (out PairingOutcome, err error) {
	if step.From != c.Device.ID && step.From != (protocol.ID{}) {
		return out, Refuse(Forbidden, "A device can only send steps as itself.")
	}
	step.From = c.Device.ID
	if step, err = step.only(); err != nil {
		return out, err
	}
	out.Step = step
	err = s.inTx(ctx, "take a pairing step", func(tx pgx.Tx) error {
		if _, err := lockAccount(ctx, tx, c.Account); err != nil {
			return err
		}
		caller, err := getDevice(ctx, tx, c.Account, c.Device.ID)
		if errors.Is(err, pgx.ErrNoRows) {
			return Refuse(SignedOut, "You're signed out.")
		}
		if err != nil {
			return err
		}
		isDevice := caller.ID == device
		if caller.State != Trusted && !(isDevice && caller.State == Pending) {
			return Refuse(NotTrusted, "This device is waiting for approval.")
		}
		subject, err := getDevice(ctx, tx, c.Account, device)
		if errors.Is(err, pgx.ErrNoRows) {
			return Refuse(NotFound, "There's no such device.")
		}
		if err != nil {
			return err
		}
		if subject.State == Revoked {
			return Refuse(WrongState, "That device was removed from the account.")
		}

		in, err := s.introductionOf(ctx, tx, c.Account, device)
		if err != nil {
			return err
		}
		if in.repeats(step) {
			return nil
		}
		switch step.Step {
		case StepReject:
			return s.reject(ctx, tx, c, subject, in, &out)
		case StepQR:
			if in.peer, err = s.checkQR(ctx, tx, c, isDevice, in, *step.PairingID); err != nil {
				return err
			}
		case StepCommit:
			if isDevice {
				return Refuse(Forbidden, "The device that approves sends the commitment.")
			}
			in.peer = caller.ID
		default:
			if err := in.check(step); err != nil {
				return err
			}
		}
		other := in.peer
		if !isDevice {
			other = device
		}
		out.To = []protocol.ID{other}
		// The first step of an attempt discards the one before it.
		if step.Step == StepQR || step.Step == StepCommit {
			if _, err := tx.Exec(ctx,
				`DELETE FROM pairing_messages WHERE account_id = $1 AND device_id = $2`, c.Account[:], device[:],
			); err != nil {
				return err
			}
		}

		if step.Approval != nil {
			if step.Approval.Kind != protocol.Approval || step.Approval.Subject != other {
				return Refuse(InvalidRequest, "The approval must be for the other device.")
			}
			if _, err := s.addStatement(ctx, tx, c.Account, caller.ID, *step.Approval); err != nil {
				return err
			}
			out.Changed = true
		}
		body, err := json.Marshal(step)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx,
			`INSERT INTO pairing_messages (account_id, device_id, peer_id, from_id, step, body, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
			c.Account[:], device[:], in.peer[:], caller.ID[:], step.Step, string(body), s.now())
		return err
	})
	return out, err
}

// repeats reports whether the step was already taken with the same content, by a client that missed the answer.
func (i introduction) repeats(step PairingStep) bool {
	want, _ := json.Marshal(step)
	return slices.ContainsFunc(i.steps, func(p PairingStep) bool {
		got, _ := json.Marshal(p)
		return bytes.Equal(got, want)
	})
}

// check refuses a nonce or an approval out of order or from the wrong device.
func (i introduction) check(step PairingStep) error {
	fromDevice := step.From == i.device
	if len(i.steps) == 0 {
		return Refuse(WrongState, "This pairing hasn't started or has run out.")
	}
	if !fromDevice && step.From != i.peer {
		return Refuse(Forbidden, "Another device is approving this one.")
	}
	byQR := i.has(StepQR, i.device)
	ready := false
	switch step.Step {
	case StepNonceB:
		if !fromDevice {
			return Refuse(Forbidden, "The waiting device sends nonce_b.")
		}
		ready = !byQR
	case StepNonceA:
		if fromDevice {
			return Refuse(Forbidden, "The approving device sends nonce_a.")
		}
		ready = i.has(StepNonceB, i.device)
	case StepApprove:
		if byQR && fromDevice {
			return Refuse(WrongState, "Its approval already came with the QR code.")
		}
		ready = byQR || i.has(StepNonceA, i.peer)
	}
	if !ready || i.has(step.Step, step.From) {
		return Refuse(WrongState, "This pairing step is out of order.")
	}
	return nil
}

// checkQR returns the maker of the pairing the device joined with.
func (s *Store) checkQR(ctx context.Context, tx pgx.Tx, c Caller, isDevice bool, in introduction, pairing protocol.ID) (maker protocol.ID, err error) {
	if !isDevice {
		return maker, Refuse(Forbidden, "The device that scanned the code sends this step.")
	}
	if len(in.steps) > 0 {
		return maker, Refuse(WrongState, "This pairing step is out of order.")
	}
	err = tx.QueryRow(ctx,
		`SELECT maker_id FROM pairings WHERE id = $1 AND account_id = $2 AND used_by = $3 AND expires_at > $4`,
		pairing[:], c.Account[:], c.Device.ID[:], s.now(),
	).Scan(idColumn{&maker})
	if errors.Is(err, pgx.ErrNoRows) {
		return maker, Refuse(InvalidCode, "This QR code isn't the one this device joined with, or has expired.")
	}
	return maker, err
}

// reject ends an attempt, and removes the device if it was only waiting, which any trusted device may do.
func (s *Store) reject(ctx context.Context, tx pgx.Tx, c Caller, subject Device, in introduction, out *PairingOutcome) error {
	started := len(in.steps) > 0
	switch {
	case started && subject.State != Pending && c.Device.ID != subject.ID && c.Device.ID != in.peer:
		return Refuse(Forbidden, "Another device is approving this one.")
	case !started && subject.State != Pending:
		return Refuse(WrongState, "This device isn't being paired.")
	}
	for _, id := range []protocol.ID{subject.ID, in.peer} {
		if id != c.Device.ID && id != (protocol.ID{}) {
			out.To = append(out.To, id)
		}
	}
	query := `DELETE FROM pairing_messages WHERE account_id = $1 AND device_id = $2`
	if subject.State == Pending {
		out.Changed = true
		query = `DELETE FROM devices WHERE account_id = $1 AND id = $2`
	}
	_, err := tx.Exec(ctx, query, c.Account[:], subject.ID[:])
	return err
}

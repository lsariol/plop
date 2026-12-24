package storage

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/lsariol/plop/internal/protocol"
	"github.com/lsariol/plop/internal/store"
)

// What the server lets a device do.
const (
	Pending = "pending"
	Trusted = "trusted"
	Revoked = "revoked"
)

const (
	maxNameLength       = 100 // characters
	maxPlatformLength   = 40
	maxCapabilities     = 8 << 10
	maxStatementsAtOnce = 1000
	maxSafeInteger      = 1<<53 - 1 // beyond it, JavaScript's numbers aren't exact
)

// Device is one installation and its keys.
type Device struct {
	ID       protocol.ID `json:"id"`
	Kind     string      `json:"kind"`
	Platform string      `json:"platform"`
	Name     string      `json:"name"`
	State    string      `json:"state"`
	protocol.KeyStatement
	Capabilities json.RawMessage `json:"capabilities"`
	// DefaultDestination is where it sends unless its person picks another; nil: where the account says.
	DefaultDestination *protocol.ID `json:"default_destination"`
	Push               bool         `json:"push"`   // these two are filled in by who knows
	Online             bool         `json:"online"` // the server's key and the connections
	CreatedAt          time.Time    `json:"created_at"`
	LastSeenAt         time.Time    `json:"last_seen_at"`

	PushKey []byte `json:"-"` // the server's key its push subscription was made with; nil without one
}

const deviceColumns = `id, kind, platform, name, state, sign_pub, enc_pub, key_no, key_sig, capabilities, created_at, last_seen_at,
	default_destination, (SELECT server_key FROM push_subscriptions p WHERE p.account_id = devices.account_id AND p.device_id = devices.id)`

func scanDevice(row pgx.Row) (d Device, err error) {
	var to protocol.ID
	err = row.Scan(idColumn{&d.ID}, &d.Kind, &d.Platform, &d.Name, &d.State,
		(*[]byte)(&d.SignPub), (*[]byte)(&d.EncPub), &d.KeyNo, (*[]byte)(&d.Sig),
		(*[]byte)(&d.Capabilities), &d.CreatedAt, &d.LastSeenAt, idColumn{&to}, &d.PushKey)
	d.DefaultDestination = idOrNull(to)
	d.CreatedAt, d.LastSeenAt = d.CreatedAt.UTC().Truncate(time.Second), d.LastSeenAt.UTC().Truncate(time.Second)
	return d, err
}

// getDevice returns one of the account's devices, or pgx.ErrNoRows.
func getDevice(ctx context.Context, db store.DB, account, id protocol.ID) (Device, error) {
	return scanDevice(db.QueryRow(ctx,
		`SELECT `+deviceColumns+` FROM devices WHERE account_id = $1 AND id = $2`, account[:], id[:]))
}

// Registration is what a device says about itself when it registers or returns.
type Registration struct {
	Kind     string `json:"kind"`
	Platform string `json:"platform"`
	Name     string `json:"name"`
	protocol.KeyStatement
	Challenge    protocol.Bytes  `json:"challenge"`
	Proof        protocol.Bytes  `json:"proof"`
	Capabilities json.RawMessage `json:"capabilities"`
}

func (r *Registration) check(account protocol.ID) error {
	if r.Kind != "desktop" && r.Kind != "web" && r.Kind != "extension" {
		return Refuse(InvalidRequest, "kind must be desktop, web or extension.")
	}
	if !isLabel(r.Platform, maxPlatformLength) {
		return Refuse(InvalidRequest, "platform must be 1 to 40 characters.")
	}
	if err := checkName(r.Name); err != nil {
		return err
	}
	if err := checkCapabilities(r.Capabilities); err != nil {
		return err
	}
	if err := checkKeys(r.KeyStatement, account); err != nil {
		return err
	}
	if protocol.VerifyRegistration(account, r.Challenge, r.KeyStatement, r.Proof) != nil {
		return Refuse(InvalidSignature, "The proof doesn't match the challenge and the keys.")
	}
	return nil
}

// isLabel reports whether s is short, visible text.
func isLabel(s string, max int) bool {
	n := utf8.RuneCountInString(s)
	return n >= 1 && n <= max && strings.TrimSpace(s) != "" && !strings.ContainsFunc(s, unicode.IsControl)
}

func checkName(name string) error {
	if !isLabel(name, maxNameLength) {
		return Refuse(InvalidRequest, "A device's name must be 1 to 100 characters.")
	}
	return nil
}

func checkCapabilities(c json.RawMessage) error {
	if len(c) > maxCapabilities || !bytes.HasPrefix(c, []byte("{")) || !utf8.Valid(c) {
		return Refuse(InvalidRequest, "capabilities must be a JSON object of at most 8 KiB.")
	}
	return nil
}

func checkKeys(k protocol.KeyStatement, account protocol.ID) error {
	if len(k.SignPub) != 32 || len(k.EncPub) != 32 || k.KeyNo < 1 || k.KeyNo > maxSafeInteger {
		return Refuse(InvalidRequest, "The device's keys are malformed.")
	}
	if k.Verify(account, protocol.DeviceID([]byte(k.SignPub))) != nil {
		return Refuse(InvalidSignature, "The key statement's signature is wrong.")
	}
	return nil
}

// checkNewKey refuses a key number that goes back, or one used again for another key.
func checkNewKey(current Device, k protocol.KeyStatement) error {
	if k.KeyNo < current.KeyNo || (k.KeyNo == current.KeyNo && !bytes.Equal(k.EncPub, current.EncPub)) {
		return Refuse(Conflict, "This device already has another encryption key with this number or a later one.")
	}
	return nil
}

// Registered is the outcome of registering a device.
type Registered struct {
	Device Device
	Token  string // replaces the session's
	ByQR   bool   // it scanned a QR code, so its introduction runs by itself
}

// Register adds the session's device to the account, or signs it in again if it's already there.
func (s *Store) Register(ctx context.Context, c Caller, r Registration) (Registered, error) {
	if err := s.useChallenge(ctx, c, r.Challenge); err != nil {
		return Registered{}, err
	}
	if err := r.check(c.Account); err != nil {
		return Registered{}, err
	}
	id := protocol.DeviceID([]byte(r.SignPub))
	out := Registered{Token: newToken()}
	err := s.inTx(ctx, "register the device", func(tx pgx.Tx) error {
		if _, err := lockAccount(ctx, tx, c.Account); err != nil {
			return err
		}
		var err error
		if out.ByQR, err = s.claimSignIn(ctx, tx, c, id); err != nil {
			return err
		}
		if err := checkNotRevoked(ctx, tx, c.Account, id); err != nil {
			return err
		}

		current, err := getDevice(ctx, tx, c.Account, id)
		switch {
		case errors.Is(err, pgx.ErrNoRows):
			err = s.addDevice(ctx, tx, c.Account, id, r)
		case err == nil:
			err = s.returnDevice(ctx, tx, c.Account, current, r)
		}
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx,
			`UPDATE device_sessions SET device_id = $2 WHERE token_hash = $1 AND signin`, c.TokenHash, id[:],
		); err != nil {
			return err
		}

		// One unused token at a time: a repeated request takes back the token whose answer was lost.
		if _, err := tx.Exec(ctx,
			`DELETE FROM device_sessions WHERE account_id = $1 AND device_id = $2 AND NOT signin AND used_at IS NULL`,
			c.Account[:], id[:],
		); err != nil {
			return err
		}
		_, err = tx.Exec(ctx,
			`INSERT INTO device_sessions (token_hash, account_id, signin, device_id, cookie, expires_at)
             VALUES ($1, $2, false, $3, $4, $5)`,
			HashToken(out.Token), c.Account[:], id[:], c.Cookie, s.now().Add(deviceTTL))
		if err != nil {
			return err
		}
		out.Device, err = getDevice(ctx, tx, c.Account, id)
		return err
	})
	return out, err
}

// claimSignIn refuses a second device on one sign-in or pairing, and marks the pairing as used.
func (s *Store) claimSignIn(ctx context.Context, tx pgx.Tx, c Caller, id protocol.ID) (byQR bool, err error) {
	var claimed, pairing []byte
	err = tx.QueryRow(ctx,
		`SELECT device_id, pairing_id, by_qr FROM device_sessions WHERE token_hash = $1`, c.TokenHash,
	).Scan(&claimed, &pairing, &byQR)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, Refuse(SignedOut, "You're signed out.")
	}
	if err != nil {
		return false, err
	}
	if claimed != nil {
		if !bytes.Equal(claimed, id[:]) {
			return false, Refuse(Conflict, "Another device already registered with this sign-in.")
		}
		return byQR, nil
	}
	if pairing == nil {
		return false, nil
	}
	tag, err := tx.Exec(ctx,
		`UPDATE pairings SET used_by = $2 WHERE id = $1 AND used_by IS NULL AND expires_at > $3`, pairing, id[:], s.now())
	if err == nil && tag.RowsAffected() == 0 {
		err = Refuse(Conflict, "This code was already used or has expired.")
	}
	return byQR, err
}

// checkNotRevoked refuses an ID that was ever revoked, even if its device was forgotten since.
func checkNotRevoked(ctx context.Context, tx pgx.Tx, account, id protocol.ID) error {
	revoked, err := isRevoked(ctx, tx, account, id)
	if err == nil && revoked {
		return refuseRevoked(ctx, tx, account, id)
	}
	return err
}

// refuseRevoked tells a removed device so, and whether to keep what it received.
func refuseRevoked(ctx context.Context, db store.DB, account, id protocol.ID) error {
	refused := &Refusal{Code: DeviceRevoked, Message: "This device was removed from the account. Register it again with new keys."}
	err := db.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM statements WHERE account_id = $1 AND kind = 'revocation' AND subject_id = $2 AND keep_received)`,
		account[:], id[:]).Scan(&refused.KeepReceived)
	if err != nil {
		return dbError("read what a removed device should keep", err)
	}
	return refused
}

// RefuseRevoked returns the error that tells the caller's device it was removed.
func (s *Store) RefuseRevoked(ctx context.Context, c Caller) error {
	return refuseRevoked(ctx, s.pool, c.Account, c.Device.ID)
}

// refuseUntrusted refuses a device that may have been removed since its request began.
func refuseUntrusted(ctx context.Context, tx pgx.Tx, account protocol.ID, d Device, message string) error {
	if d.State == Revoked {
		return refuseRevoked(ctx, tx, account, d.ID)
	}
	return Refuse(NotTrusted, message)
}

func isRevoked(ctx context.Context, db store.DB, account, id protocol.ID) (revoked bool, err error) {
	err = db.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM statements WHERE account_id = $1 AND kind = 'revocation' AND subject_id = $2)`,
		account[:], id[:]).Scan(&revoked)
	return revoked, err
}

// stateToJoin is what a device registers as: trusted if it's the account's first, otherwise waiting.
func stateToJoin(ctx context.Context, tx pgx.Tx, account protocol.ID) (string, error) {
	// Revoked devices count: whoever revoked them all mustn't be able to start over.
	var others bool
	err := tx.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM devices WHERE account_id = $1 AND state <> 'pending')`, account[:],
	).Scan(&others)
	if others {
		return Pending, err
	}
	return Trusted, err
}

func (s *Store) addDevice(ctx context.Context, tx pgx.Tx, account, id protocol.ID, r Registration) error {
	state, err := stateToJoin(ctx, tx, account)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx,
		`INSERT INTO devices (account_id, id, kind, platform, name, state, sign_pub, enc_pub, key_no, key_sig, capabilities, created_at, last_seen_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12)`,
		account[:], id[:], r.Kind, r.Platform, r.Name, state,
		[]byte(r.SignPub), []byte(r.EncPub), int64(r.KeyNo), []byte(r.Sig), string(r.Capabilities), s.now())
	return err
}

// returnDevice updates a device that signs in again; it keeps the name it was given here.
func (s *Store) returnDevice(ctx context.Context, tx pgx.Tx, account protocol.ID, current Device, r Registration) error {
	if err := checkNewKey(current, r.KeyStatement); err != nil {
		return err
	}
	state := current.State
	if state == Pending { // nobody may be left to approve it
		var err error
		if state, err = stateToJoin(ctx, tx, account); err != nil {
			return err
		}
	}
	_, err := tx.Exec(ctx,
		`UPDATE devices SET platform = $3, enc_pub = $4, key_no = $5, key_sig = $6, capabilities = $7, last_seen_at = $8, state = $9
          WHERE account_id = $1 AND id = $2`,
		account[:], current.ID[:], r.Platform, []byte(r.EncPub), int64(r.KeyNo), []byte(r.Sig), string(r.Capabilities), s.now(), state)
	return err
}

// Devices returns what the caller may see: everything, or for a waiting device itself and its peer.
func (s *Store) Devices(ctx context.Context, c Caller) ([]Device, []protocol.Statement, error) {
	devices, statements := []Device{}, []protocol.Statement{}
	if c.Device.State != Trusted {
		self, err := getDevice(ctx, s.pool, c.Account, c.Device.ID)
		if err != nil {
			return nil, nil, dbError("read the device", err)
		}
		devices = append(devices, self)
		peer, err := s.peerOf(ctx, s.pool, c.Account, c.Device.ID)
		if err != nil {
			return nil, nil, dbError("find the pairing device", err)
		}
		if peer != nil {
			d, err := getDevice(ctx, s.pool, c.Account, *peer)
			if err != nil && !errors.Is(err, pgx.ErrNoRows) {
				return nil, nil, dbError("read the pairing device", err)
			}
			if err == nil {
				d.DefaultDestination = nil // it may name a third device
				devices = append(devices, d)
			}
		}
		return devices, statements, nil
	}

	rows, err := s.pool.Query(ctx,
		`SELECT `+deviceColumns+` FROM devices WHERE account_id = $1 ORDER BY created_at, id`, c.Account[:])
	if err == nil {
		devices, err = pgx.AppendRows(devices, rows, func(row pgx.CollectableRow) (Device, error) { return scanDevice(row) })
	}
	if err != nil {
		return nil, nil, dbError("list the devices", err)
	}
	rows, err = s.pool.Query(ctx,
		`SELECT kind, by_id, by_sign_pub, subject_id, issued_at, sig FROM statements
          WHERE account_id = $1 ORDER BY received_at, by_id, subject_id`, c.Account[:])
	if err == nil {
		statements, err = pgx.AppendRows(statements, rows, func(row pgx.CollectableRow) (st protocol.Statement, err error) {
			err = row.Scan(&st.Kind, idColumn{&st.By}, (*[]byte)(&st.SignPub), idColumn{&st.Subject}, &st.IssuedAt, (*[]byte)(&st.Sig))
			return st, err
		})
	}
	return devices, statements, dbError("list the statements", err)
}

// DeviceChange is what a device's settings should become; a field left out stays as it is.
type DeviceChange struct {
	Name               Optional[string]      `json:"name"`
	DefaultDestination Optional[protocol.ID] `json:"default_destination"`
}

// ChangeDevice changes the settings of any of the account's devices.
func (s *Store) ChangeDevice(ctx context.Context, c Caller, id protocol.ID, change DeviceChange) (d Device, err error) {
	if change.Name.Given {
		if change.Name.Value == nil {
			return d, Refuse(InvalidRequest, "A device needs a name.")
		}
		if err := checkName(*change.Name.Value); err != nil {
			return d, err
		}
	}
	err = s.inTx(ctx, "change the device", func(tx pgx.Tx) error {
		if err := lockAsTrusted(ctx, tx, c); err != nil {
			return err
		}
		d, err = getDevice(ctx, tx, c.Account, id)
		if errors.Is(err, pgx.ErrNoRows) {
			return Refuse(NotFound, "There's no such device.")
		}
		if err != nil {
			return err
		}
		if change.Name.Given {
			d.Name = *change.Name.Value
		}
		if change.DefaultDestination.Given {
			d.DefaultDestination = change.DefaultDestination.Value
		}
		var column []byte
		if to := d.DefaultDestination; to != nil {
			column = to[:]
			if *to == id {
				return Refuse(InvalidRequest, "A device can't be its own default destination.")
			}
			if change.DefaultDestination.Given {
				if _, err := destinationDevice(ctx, tx, c.Account, *to); err != nil {
					return err
				}
			}
		}
		d, err = scanDevice(tx.QueryRow(ctx,
			`UPDATE devices SET name = $3, default_destination = $4 WHERE account_id = $1 AND id = $2 RETURNING `+deviceColumns,
			c.Account[:], id[:], d.Name, column))
		return err
	})
	return d, err
}

// SetCapabilities records what the caller can do now.
func (s *Store) SetCapabilities(ctx context.Context, c Caller, capabilities json.RawMessage) (Device, error) {
	if err := checkCapabilities(capabilities); err != nil {
		return Device{}, err
	}
	d, err := scanDevice(s.pool.QueryRow(ctx,
		`UPDATE devices SET capabilities = $3 WHERE account_id = $1 AND id = $2 RETURNING `+deviceColumns,
		c.Account[:], c.Device.ID[:], string(capabilities)))
	return d, dbError("save the capabilities", err)
}

// SetKey replaces the caller's encryption key.
func (s *Store) SetKey(ctx context.Context, c Caller, k protocol.KeyStatement) (d Device, err error) {
	k.SignPub = c.Device.SignPub
	if err := checkKeys(k, c.Account); err != nil {
		return d, err
	}
	err = s.inTx(ctx, "replace the encryption key", func(tx pgx.Tx) error {
		if _, err := lockAccount(ctx, tx, c.Account); err != nil {
			return err
		}
		current, err := getDevice(ctx, tx, c.Account, c.Device.ID)
		if err != nil {
			return err
		}
		if err := checkNewKey(current, k); err != nil {
			return err
		}
		d, err = scanDevice(tx.QueryRow(ctx,
			`UPDATE devices SET enc_pub = $3, key_no = $4, key_sig = $5 WHERE account_id = $1 AND id = $2 RETURNING `+deviceColumns,
			c.Account[:], c.Device.ID[:], []byte(k.EncPub), int64(k.KeyNo), []byte(k.Sig)))
		return err
	})
	return d, err
}

// Removal is what went along with devices that were shut out.
type Removal struct {
	Ended          []Transfer
	AccountDefault bool // the account's default destination was one of them
}

// AddStatements records and applies what the caller signed about other devices. The devices it's the first
// to revoke are asked to keep what they received if keepReceived says so. Without it, one asked earlier no longer is.
func (s *Store) AddStatements(ctx context.Context, c Caller, statements []protocol.Statement, keepReceived bool) (out Removal, err error) {
	if len(statements) == 0 || len(statements) > maxStatementsAtOnce {
		return out, Refuse(InvalidRequest, "Send 1 to 1000 statements.")
	}
	err = s.inTx(ctx, "save the statements", func(tx pgx.Tx) error {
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
		peer, err := s.peerOf(ctx, tx, c.Account, c.Device.ID)
		if err != nil {
			return err
		}
		for _, st := range statements {
			inPairing := caller.State == Pending && st.Kind == protocol.Approval && peer != nil && st.Subject == *peer
			if caller.State != Trusted && !inPairing {
				return refuseUntrusted(ctx, tx, c.Account, caller, "A waiting device can only approve the one it's pairing with.")
			}
			more, err := s.addStatement(ctx, tx, c.Account, c.Device.ID, st, keepReceived)
			if err != nil {
				return err
			}
			out.Ended = append(out.Ended, more.Ended...)
			out.AccountDefault = out.AccountDefault || more.AccountDefault
		}
		return nil
	})
	return out, err
}

// addStatement checks, saves and applies one statement by a device. The caller holds the account's lock.
func (s *Store) addStatement(ctx context.Context, tx pgx.Tx, account, by protocol.ID, st protocol.Statement, keepReceived bool) (out Removal, err error) {
	if st.By != by {
		return out, Refuse(Forbidden, "A device can only send statements it signed itself.")
	}
	if st.IssuedAt > maxSafeInteger {
		return out, Refuse(InvalidRequest, "issued_at must be a time in seconds.")
	}
	if st.Verify(account) != nil {
		return out, Refuse(InvalidSignature, "A statement's signature is wrong.")
	}
	revoked, err := isRevoked(ctx, tx, account, st.Subject)
	if err != nil {
		return out, err
	}
	if st.Kind == protocol.Approval {
		if st.Subject == by {
			return out, Refuse(InvalidRequest, "A device can't approve itself.")
		}
		// Not device_revoked: that code tells the caller to erase its own keys.
		if revoked {
			return out, Refuse(Conflict, "A removed device can't be approved again; it has to register with new keys.")
		}
		if _, err := getDevice(ctx, tx, account, st.Subject); errors.Is(err, pgx.ErrNoRows) {
			return out, Refuse(NotFound, "There's no such device.")
		} else if err != nil {
			return out, err
		}
	}
	if _, err := tx.Exec(ctx,
		`INSERT INTO statements (account_id, kind, by_id, subject_id, by_sign_pub, issued_at, sig, received_at, keep_received)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT DO NOTHING`,
		account[:], string(st.Kind), st.By[:], st.Subject[:], []byte(st.SignPub), int64(st.IssuedAt), []byte(st.Sig), s.now(),
		keepReceived && st.Kind == protocol.Revocation && st.Subject != by && !revoked,
	); err != nil {
		return out, err
	}
	if st.Kind == protocol.Revocation {
		if !keepReceived {
			if _, err := tx.Exec(ctx,
				`UPDATE statements SET keep_received = false
                  WHERE account_id = $1 AND kind = 'revocation' AND subject_id = $2 AND keep_received`, account[:], st.Subject[:],
			); err != nil {
				return out, err
			}
		}
		return s.revoke(ctx, tx, account, st.Subject)
	}
	_, err = tx.Exec(ctx,
		`UPDATE devices d SET state = 'trusted'
          WHERE d.account_id = $1 AND d.id IN ($2, $3) AND d.state = 'pending' AND EXISTS (
                SELECT 1 FROM devices o
                  JOIN statements given ON given.account_id = $1 AND given.kind = 'approval' AND given.by_id = o.id AND given.subject_id = d.id
                  JOIN statements taken ON taken.account_id = $1 AND taken.kind = 'approval' AND taken.by_id = d.id AND taken.subject_id = o.id
                 WHERE o.account_id = $1 AND o.state = 'trusted')`,
		account[:], by[:], st.Subject[:])
	return out, err
}

// revoke shuts a device out and ends its unfinished transfers. Its sessions stay, to be told why.
func (s *Store) revoke(ctx context.Context, tx pgx.Tx, account, id protocol.ID) (out Removal, err error) {
	for _, sql := range []string{
		`UPDATE devices SET state = 'revoked' WHERE account_id = $1 AND id = $2`,
		`DELETE FROM pairings WHERE account_id = $1 AND maker_id = $2`,
		`DELETE FROM pairing_messages WHERE account_id = $1 AND (device_id = $2 OR peer_id = $2)`,
		`DELETE FROM push_subscriptions WHERE account_id = $1 AND device_id = $2`,
	} {
		if _, err := tx.Exec(ctx, sql, account[:], id[:]); err != nil {
			return out, err
		}
	}
	return s.detach(ctx, tx, account, id)
}

// detach ends the unfinished transfers of a device that's going, and clears the defaults that name it.
func (s *Store) detach(ctx context.Context, tx pgx.Tx, account, id protocol.ID) (out Removal, err error) {
	if _, err := tx.Exec(ctx,
		`UPDATE devices SET default_destination = NULL WHERE account_id = $1 AND default_destination = $2`, account[:], id[:],
	); err != nil {
		return out, err
	}
	tag, err := tx.Exec(ctx,
		`UPDATE accounts SET default_destination = NULL WHERE id = $1 AND default_destination = $2`, account[:], id[:])
	if err != nil {
		return out, err
	}
	out.AccountDefault = tag.RowsAffected() > 0
	out.Ended, err = s.failTransfersOf(ctx, tx, account, id)
	return out, err
}

func (s *Store) failTransfersOf(ctx context.Context, tx pgx.Tx, account, id protocol.ID) ([]Transfer, error) {
	sent, err := s.finish(ctx, tx, Failed, "sender_revoked", `account_id = $4 AND sender_id = $5`, account[:], id[:])
	if err != nil {
		return nil, err
	}
	received, err := s.finish(ctx, tx, Failed, "destination_revoked", `account_id = $4 AND destination_id = $5`, account[:], id[:])
	return slices.Concat(sent, received), err
}

// Leave forgets the caller; one that another device revoked stays listed.
func (s *Store) Leave(ctx context.Context, c Caller) (out Removal, err error) {
	err = s.inTx(ctx, "remove the device", func(tx pgx.Tx) error {
		if _, err := lockAccount(ctx, tx, c.Account); err != nil {
			return err
		}
		var revokedByOther bool
		if err := tx.QueryRow(ctx,
			`SELECT EXISTS (SELECT 1 FROM statements
                             WHERE account_id = $1 AND kind = 'revocation' AND subject_id = $2 AND by_id <> $2)`,
			c.Account[:], c.Device.ID[:],
		).Scan(&revokedByOther); err != nil {
			return err
		}
		if out, err = s.detach(ctx, tx, c.Account, c.Device.ID); err != nil {
			return err
		}
		query := `DELETE FROM devices WHERE account_id = $1 AND id = $2`
		if revokedByOther { // else revoking every device and leaving would open the account to whoever registers next
			query = `DELETE FROM device_sessions WHERE account_id = $1 AND device_id = $2`
		}
		_, err := tx.Exec(ctx, query, c.Account[:], c.Device.ID[:])
		return err
	})
	return out, err
}

package storage

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/lsariol/plop/internal/protocol"
	"github.com/lsariol/plop/internal/store"
)

const (
	// signInTTL is how long a sign-in has to register its device.
	signInTTL = time.Hour
	// deviceTTL signs a device out once it hasn't been seen for this long.
	deviceTTL = 90 * 24 * time.Hour
	// seenEvery limits how often a device's last use is written down.
	seenEvery    = time.Minute
	challengeTTL = 5 * time.Minute
)

// Caller is who a session token belongs to.
type Caller struct {
	Account   protocol.ID
	Username  string
	TokenHash []byte
	Cookie    bool
	SignIn    bool   // it can only register a device
	Device    Device // the device it acts as; empty for a sign-in
}

// SignIn starts a session that can only register a device, once a password matched passwordHash.
func (s *Store) SignIn(ctx context.Context, username, passwordHash string, cookie bool) (token string, err error) {
	token = newToken()
	err = s.inTx(ctx, "start a session", func(tx pgx.Tx) error {
		held, err := store.HoldPassword(ctx, tx, username, passwordHash)
		if err != nil {
			return err
		}
		if !held {
			return Refuse(Forbidden, "The password was just changed.")
		}
		id, err := accountOf(ctx, tx, username)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx,
			`INSERT INTO device_sessions (token_hash, account_id, signin, cookie, expires_at) VALUES ($1, $2, true, $3, $4)`,
			HashToken(token), id[:], cookie, s.now().Add(signInTTL))
		return err
	})
	return token, err
}

// JoinRequest is a pairing's QR code (ID and token) or its short code.
type JoinRequest struct {
	PairingID *protocol.ID
	JoinToken []byte
	Code      string
}

// Join starts a session like SignIn, for someone who holds a pairing's code.
func (s *Store) Join(ctx context.Context, j JoinRequest, cookie bool) (token, username string, err error) {
	var pairing, id protocol.ID
	var tokenHash, usedBy []byte
	query, arg := `p.code_hash = $1`, hashCode(j.Code)
	if j.PairingID != nil {
		query, arg = `p.id = $1`, j.PairingID[:]
	}
	err = s.pool.QueryRow(ctx,
		`SELECT p.id, p.account_id, p.join_token_hash, p.used_by, a.username
           FROM pairings p JOIN accounts a ON a.id = p.account_id
          WHERE `+query+` AND p.expires_at > $2`, arg, s.now(),
	).Scan(idColumn{&pairing}, idColumn{&id}, &tokenHash, &usedBy, &username)
	if errors.Is(err, pgx.ErrNoRows) ||
		err == nil && j.PairingID != nil && subtle.ConstantTimeCompare(hash(j.JoinToken), tokenHash) != 1 {
		return "", "", Refuse(InvalidCode, "This code is wrong or has expired.")
	}
	if err != nil {
		return "", "", dbError("find the pairing", err)
	}
	if usedBy != nil {
		return "", "", Refuse(Conflict, "This code was already used.")
	}
	token = newToken()
	_, err = s.pool.Exec(ctx,
		`INSERT INTO device_sessions (token_hash, account_id, signin, cookie, pairing_id, by_qr, expires_at)
         VALUES ($1, $2, true, $3, $4, $5, $6)`,
		HashToken(token), id[:], cookie, pairing[:], j.PairingID != nil, s.now().Add(signInTTL))
	return token, username, dbError("start a session", err)
}

// Authenticate returns whose session a token hash is. A device's first use of a new token ends its others.
func (s *Store) Authenticate(ctx context.Context, tokenHash []byte) (Caller, error) {
	c := Caller{TokenHash: tokenHash}
	var usedAt *time.Time
	now := s.now()
	err := s.pool.QueryRow(ctx,
		`SELECT s.account_id, a.username, s.cookie, s.signin, s.used_at
           FROM device_sessions s JOIN accounts a ON a.id = s.account_id
          WHERE s.token_hash = $1 AND s.expires_at > $2`, tokenHash, now,
	).Scan(idColumn{&c.Account}, &c.Username, &c.Cookie, &c.SignIn, &usedAt)
	if err == nil && !c.SignIn {
		c.Device, err = signedInDevice(ctx, s.pool, tokenHash)
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return Caller{}, Refuse(SignedOut, "You're signed out.")
	}
	if err != nil {
		return Caller{}, dbError("look up the session", err)
	}
	if c.SignIn || c.Device.State == Revoked || (usedAt != nil && now.Sub(c.Device.LastSeenAt) < seenEvery) {
		return c, nil
	}

	// Separate statements: together their row locks could deadlock with a revocation's.
	if usedAt == nil {
		if _, err := s.pool.Exec(ctx,
			`DELETE FROM device_sessions WHERE account_id = $1 AND device_id = $2 AND token_hash <> $3`,
			c.Account[:], c.Device.ID[:], tokenHash,
		); err != nil {
			return Caller{}, dbError("end the replaced sessions", err)
		}
	}
	if _, err := s.pool.Exec(ctx,
		`UPDATE device_sessions SET used_at = $2, expires_at = $3 WHERE token_hash = $1`, tokenHash, now, now.Add(deviceTTL),
	); err != nil {
		return Caller{}, dbError("extend the session", err)
	}
	if _, err := s.pool.Exec(ctx,
		`UPDATE devices SET last_seen_at = $3 WHERE account_id = $1 AND id = $2`, c.Account[:], c.Device.ID[:], now,
	); err != nil {
		return Caller{}, dbError("record the device's visit", err)
	}
	return c, nil
}

// signedInDevice returns the device a session belongs to, or pgx.ErrNoRows.
func signedInDevice(ctx context.Context, db store.DB, tokenHash []byte) (Device, error) {
	return scanDevice(db.QueryRow(ctx,
		`SELECT `+deviceColumns+` FROM devices
          WHERE (account_id, id) = (SELECT account_id, device_id FROM device_sessions WHERE token_hash = $1)`, tokenHash))
}

// lockAsTrusted locks the account, once sure the caller wasn't removed or signed out since its request began.
func lockAsTrusted(ctx context.Context, tx pgx.Tx, c Caller) error {
	if _, err := lockAccount(ctx, tx, c.Account); err != nil {
		return err
	}
	d, err := signedInDevice(ctx, tx, c.TokenHash)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return Refuse(SignedOut, "You're signed out.")
	case err != nil:
		return err
	case d.State != Trusted:
		return refuseUntrusted(ctx, tx, c.Account, d, "This device is waiting for approval.")
	}
	return nil
}

// NewChallenge gives the session something for its device to sign, replacing an earlier one.
func (s *Store) NewChallenge(ctx context.Context, c Caller) (protocol.Bytes, error) {
	challenge := make([]byte, 32)
	rand.Read(challenge)
	_, err := s.pool.Exec(ctx,
		`UPDATE device_sessions SET challenge = $2, challenge_expires_at = $3 WHERE token_hash = $1`,
		c.TokenHash, challenge, s.now().Add(challengeTTL))
	return challenge, dbError("save the challenge", err)
}

// useChallenge spends the session's challenge, even when what it signs is then refused.
func (s *Store) useChallenge(ctx context.Context, c Caller, challenge []byte) error {
	tag, err := s.pool.Exec(ctx,
		`UPDATE device_sessions SET challenge = NULL, challenge_expires_at = NULL
          WHERE token_hash = $1 AND challenge = $2 AND challenge_expires_at > $3`, c.TokenHash, challenge, s.now())
	if err != nil {
		return dbError("check the challenge", err)
	}
	if tag.RowsAffected() == 0 {
		return Refuse(InvalidSignature, "The challenge was used or has expired. Ask for a new one.")
	}
	return nil
}

// SignOut ends one session; its device stays registered, but isn't woken any more.
func (s *Store) SignOut(ctx context.Context, c Caller) error {
	return s.inTx(ctx, "end the session", func(tx pgx.Tx) error {
		// The lock keeps out a subscription that's just being saved.
		if _, err := lockAccount(ctx, tx, c.Account); err != nil {
			return err
		}
		if !c.SignIn {
			if _, err := tx.Exec(ctx,
				`DELETE FROM push_subscriptions WHERE account_id = $1 AND device_id = $2`, c.Account[:], c.Device.ID[:],
			); err != nil {
				return err
			}
		}
		_, err := tx.Exec(ctx, `DELETE FROM device_sessions WHERE token_hash = $1`, c.TokenHash)
		return err
	})
}

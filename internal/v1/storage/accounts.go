package storage

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/lsariol/plop/internal/protocol"
	"github.com/lsariol/plop/internal/store"
)

const (
	inviteTTL    = 7 * 24 * time.Hour
	resetCodeTTL = 24 * time.Hour
	// operatorCodeGroups makes 16 characters: long enough that its hash can't be guessed back.
	operatorCodeGroups = 4
)

// The policies an account can have.
const (
	Relay = "relay"
	Queue = "queue"
	Vault = "vault"
)

// Policy is what an account may keep on the server, and for how long.
type Policy struct {
	Name             string `json:"policy"`
	HoldSeconds      *int64 `json:"hold_seconds"` // nil: until delivered
	PendingBytes     int64  `json:"pending_bytes"`
	PendingTransfers int64  `json:"pending_transfers"`
	MaxTransferBytes int64  `json:"max_transfer_bytes"`
}

// Usage is how much of its policy an account's unfinished transfers take.
type Usage struct {
	Bytes     int64 `json:"pending_bytes"`
	Transfers int64 `json:"pending_transfers"`
}

func accountPolicy(ctx context.Context, db store.DB, id protocol.ID, lock string) (p Policy, err error) {
	err = db.QueryRow(ctx,
		`SELECT policy, hold_seconds, pending_bytes, pending_transfers, max_transfer_bytes
           FROM accounts WHERE id = $1 `+lock, id[:],
	).Scan(&p.Name, &p.HoldSeconds, &p.PendingBytes, &p.PendingTransfers, &p.MaxTransferBytes)
	if errors.Is(err, pgx.ErrNoRows) {
		return p, Refuse(SignedOut, "This account no longer exists.")
	}
	return p, err
}

// lockAccount serializes what an account's requests decide together: its devices, trust and quota.
func lockAccount(ctx context.Context, tx pgx.Tx, id protocol.ID) (Policy, error) {
	// Not FOR UPDATE, which would block every insert that refers to the account.
	return accountPolicy(ctx, tx, id, "FOR NO KEY UPDATE")
}

// usage adds up the account's unfinished transfers.
func (s *Store) usage(ctx context.Context, db store.DB, id protocol.ID) (u Usage, err error) {
	err = db.QueryRow(ctx,
		`SELECT coalesce(sum(reserved_bytes), 0)::bigint, count(*) FROM transfers
          WHERE account_id = $1 AND state IN ('open', 'ready') AND (expires_at IS NULL OR expires_at > $2)`,
		id[:], s.now(),
	).Scan(&u.Bytes, &u.Transfers)
	return u, err
}

// Account is what an account's devices may know about it.
type Account struct {
	ID                protocol.ID  `json:"id"`
	Username          string       `json:"username"`
	Policy            Policy       `json:"policy"`
	Used              Usage        `json:"used"`
	PasswordChangedAt *time.Time   `json:"password_changed_at"`
	PasswordChangedBy *protocol.ID `json:"password_changed_by"` // nil: not by a device
}

func (s *Store) Account(ctx context.Context, id protocol.ID) (a Account, err error) {
	var by protocol.ID
	a.ID = id
	if a.Policy, err = accountPolicy(ctx, s.pool, id, ""); err != nil {
		return a, dbError("read the account", err)
	}
	if err = s.pool.QueryRow(ctx,
		`SELECT username, password_changed_at, password_changed_by FROM accounts WHERE id = $1`, id[:],
	).Scan(&a.Username, &a.PasswordChangedAt, idColumn{&by}); err != nil {
		return a, dbError("read the account", err)
	}
	if by != (protocol.ID{}) {
		a.PasswordChangedBy = &by
	}
	if a.PasswordChangedAt != nil {
		at := a.PasswordChangedAt.UTC().Truncate(time.Second)
		a.PasswordChangedAt = &at
	}
	a.Used, err = s.usage(ctx, s.pool, id)
	return a, dbError("read the account", err)
}

// accountOf returns a user's account, making it the first time.
func accountOf(ctx context.Context, db store.DB, username string) (protocol.ID, error) {
	id := protocol.NewID()
	if _, err := db.Exec(ctx,
		`INSERT INTO accounts (id, username) VALUES ($1, $2) ON CONFLICT (username) DO NOTHING`, id[:], username,
	); err != nil {
		return id, err
	}
	err := db.QueryRow(ctx, `SELECT id FROM accounts WHERE username = $1`, username).Scan(idColumn{&id})
	return id, err
}

// Limits returns what a user's account may keep on the server and how much it does. With change, it first
// applies that.
func (s *Store) Limits(ctx context.Context, username string, change func(*Policy)) (p Policy, used Usage, err error) {
	err = s.inTx(ctx, "read the limits", func(tx pgx.Tx) error {
		var exists bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM users WHERE username = $1)`, username).Scan(&exists); err != nil {
			return err
		}
		if !exists {
			return Refuse(NotFound, "No user has this name.")
		}
		id, err := accountOf(ctx, tx, username)
		if err != nil {
			return err
		}
		if p, err = lockAccount(ctx, tx, id); err != nil {
			return err
		}
		if change != nil {
			change(&p)
			if _, err := tx.Exec(ctx,
				`UPDATE accounts SET policy = $2, hold_seconds = $3, pending_bytes = $4, pending_transfers = $5,
                                     max_transfer_bytes = $6 WHERE id = $1`,
				id[:], p.Name, p.HoldSeconds, p.PendingBytes, p.PendingTransfers, p.MaxTransferBytes); err != nil {
				return err
			}
		}
		used, err = s.usage(ctx, tx, id)
		return err
	})
	return p, used, err
}

// CreateInvite returns a code that lets one person make an account.
func (s *Store) CreateInvite(ctx context.Context) (code string, expires time.Time, err error) {
	code, expires = newCode(operatorCodeGroups), s.now().Add(inviteTTL)
	_, err = s.pool.Exec(ctx,
		`INSERT INTO invites (code_hash, created_at, expires_at) VALUES ($1, $2, $3)`, hashCode(code), s.now(), expires)
	return code, expires, dbError("create an invite", err)
}

// CreateUser spends an invite on a new user; a refused name leaves the invite usable.
func (s *Store) CreateUser(ctx context.Context, invite, username, passwordHash string) error {
	return s.inTx(ctx, "create the user", func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `DELETE FROM invites WHERE code_hash = $1 AND expires_at > $2`, hashCode(invite), s.now())
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return Refuse(InvalidCode, "This invite code is wrong, used or expired.")
		}
		err = store.InsertUser(ctx, tx, username, passwordHash)
		if errors.Is(err, store.ErrUserExists) {
			return Refuse(Conflict, "This username is taken.")
		}
		return err
	})
}

// ResetAccount removes a user's password, sessions and devices, the older API's too, and returns the code
// that sets a new password. The account and its records stay.
func (s *Store) ResetAccount(ctx context.Context, username string) (code string, expires time.Time, err error) {
	code, expires = newCode(operatorCodeGroups), s.now().Add(resetCodeTTL)
	err = s.inTx(ctx, "reset the account", func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `UPDATE users SET password_hash = '' WHERE username = $1`, username)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return Refuse(NotFound, "No user has this name.")
		}
		id, err := accountOf(ctx, tx, username)
		if err != nil {
			return err
		}
		if _, err := lockAccount(ctx, tx, id); err != nil {
			return err
		}
		if err := s.removeAllDevices(ctx, tx, id); err != nil {
			return err
		}
		if err := store.RemoveSignInsAndDesktops(ctx, tx, username); err != nil {
			return err
		}
		_, err = tx.Exec(ctx,
			`UPDATE accounts SET reset_at = $2, reset_code_hash = $3, reset_code_expires_at = $4 WHERE id = $1`,
			id[:], s.now(), hashCode(code), expires)
		return err
	})
	return code, expires, err
}

// removeAllDevices leaves the account as if no device had ever joined it.
func (s *Store) removeAllDevices(ctx context.Context, tx pgx.Tx, account protocol.ID) error {
	if _, err := s.finish(ctx, tx, Failed, "destination_revoked", `account_id = $4`, account[:]); err != nil {
		return err
	}
	// Pairings and their messages go with the devices.
	for _, sql := range []string{
		`DELETE FROM device_sessions WHERE account_id = $1`,
		`DELETE FROM devices WHERE account_id = $1`,
		`DELETE FROM statements WHERE account_id = $1`,
	} {
		if _, err := tx.Exec(ctx, sql, account[:]); err != nil {
			return err
		}
	}
	return nil
}

// SignOutEverywhere follows a password change in the older API. The old password alone could have added
// the account's first device here, which that API doesn't show, so every device has to join again.
func (s *Store) SignOutEverywhere(ctx context.Context, username string) error {
	return s.inTx(ctx, "sign the user out everywhere", func(tx pgx.Tx) error {
		id, err := accountOf(ctx, tx, username)
		if err != nil {
			return err
		}
		if _, err := lockAccount(ctx, tx, id); err != nil {
			return err
		}
		if err := s.removeAllDevices(ctx, tx, id); err != nil {
			return err
		}
		return store.EndSignIns(ctx, tx, username)
	})
}

// ResetPassword spends an operator's code on a new password. A wrong code, an expired one and an unknown
// name take the same steps to the same answer.
func (s *Store) ResetPassword(ctx context.Context, username, code, passwordHash string) error {
	refused := Refuse(InvalidCode, "The username or the code is wrong, or the code has expired.")
	if strings.ContainsRune(username, 0) { // Postgres can't take one
		return refused
	}
	return s.inTx(ctx, "set the password", func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT 1 FROM users WHERE username = $1 FOR NO KEY UPDATE`, username); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx,
			`UPDATE accounts SET reset_code_hash = NULL, reset_code_expires_at = NULL
              WHERE username = $1 AND reset_code_hash = $2 AND reset_code_expires_at > $3`, username, hashCode(code), s.now())
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return refused
		}
		if err := store.SetPassword(ctx, tx, username, passwordHash, nil, s.now()); err != nil {
			return err
		}
		return store.EndSignIns(ctx, tx, username)
	})
}

// ChangePassword saves the password a trusted device chose, and ends what the old one could have started.
func (s *Store) ChangePassword(ctx context.Context, c Caller, passwordHash string) error {
	return s.inTx(ctx, "change the password", func(tx pgx.Tx) error {
		if err := store.SetPassword(ctx, tx, c.Username, passwordHash, c.Device.ID[:], s.now()); err != nil {
			return err
		}
		if _, err := lockAccount(ctx, tx, c.Account); err != nil {
			return err
		}
		// It may have been removed while the password was being hashed.
		d, err := getDevice(ctx, tx, c.Account, c.Device.ID)
		switch {
		case errors.Is(err, pgx.ErrNoRows):
			return Refuse(SignedOut, "You're signed out.")
		case err != nil:
			return err
		case d.State != Trusted:
			return Refuse(DeviceRevoked, "This device was removed from the account.")
		}
		return store.EndSignIns(ctx, tx, c.Username)
	})
}

// ChangedAccount is one that the operator's command or the older API changed.
type ChangedAccount struct {
	ID       protocol.ID
	Username string
	Reset    bool
}

// ChangedElsewhere returns the accounts changed since then without this API, so that open connections can
// be told or ended.
func (s *Store) ChangedElsewhere(ctx context.Context, since time.Time) ([]ChangedAccount, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT id, username, reset_at IS NOT NULL AND reset_at > $1 FROM accounts
          WHERE reset_at > $1 OR (password_changed_at > $1 AND password_changed_by IS NULL)`, since)
	if err != nil {
		return nil, dbError("list the changed accounts", err)
	}
	changed, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (a ChangedAccount, err error) {
		return a, row.Scan(idColumn{&a.ID}, &a.Username, &a.Reset)
	})
	return changed, dbError("list the changed accounts", err)
}

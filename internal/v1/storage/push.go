package storage

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/lsariol/plop/internal/protocol"
	"github.com/lsariol/plop/internal/webpush"
)

// SetSubscription saves where to wake the caller, replacing what it said before.
func (s *Store) SetSubscription(ctx context.Context, c Caller, sub webpush.Subscription, serverKey []byte) (d Device, err error) {
	err = s.inTx(ctx, "save the push subscription", func(tx pgx.Tx) error {
		if err := lockAsTrusted(ctx, tx, c); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx,
			`INSERT INTO push_subscriptions (account_id, device_id, endpoint, p256dh, auth, server_key, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (account_id, device_id) DO UPDATE
                SET endpoint = excluded.endpoint, p256dh = excluded.p256dh, auth = excluded.auth,
                    server_key = excluded.server_key, created_at = excluded.created_at`,
			c.Account[:], c.Device.ID[:], sub.Endpoint, sub.P256DH, sub.Auth, serverKey, s.now(),
		); err != nil {
			return err
		}
		d, err = getDevice(ctx, tx, c.Account, c.Device.ID)
		return err
	})
	return d, err
}

// RemoveSubscription stops waking the caller.
func (s *Store) RemoveSubscription(ctx context.Context, c Caller) error {
	_, err := s.pool.Exec(ctx,
		`DELETE FROM push_subscriptions WHERE account_id = $1 AND device_id = $2`, c.Account[:], c.Device.ID[:])
	return dbError("remove the push subscription", err)
}

// DropSubscription forgets one its push service no longer knows, unless the device has replaced it meanwhile.
func (s *Store) DropSubscription(ctx context.Context, w WaitingPush, endpoint string) error {
	_, err := s.pool.Exec(ctx,
		`DELETE FROM push_subscriptions WHERE account_id = $1 AND device_id = $2 AND endpoint = $3`,
		w.Account[:], w.Destination[:], endpoint)
	return dbError("remove a forgotten push subscription", err)
}

// WaitingPush is a transfer that's ready for a device that can be woken, and hasn't been pushed.
type WaitingPush struct {
	Account, Transfer, Destination protocol.ID
	ReadyAt                        time.Time
	Host                           string // the push service's
}

// waitingToPush holds what a push needs: $1 is the server's key, $2 the time.
const waitingToPush = `(p.account_id, p.device_id) = (t.account_id, t.destination_id) AND p.server_key = $1
	AND t.state = 'ready' AND NOT t.pushed
	AND (t.push_after IS NULL OR t.push_after <= $2) AND (t.expires_at IS NULL OR t.expires_at > $2)`

// WaitingPushes lists the transfers to push once their destination needs waking, the oldest first.
func (s *Store) WaitingPushes(ctx context.Context, serverKey []byte) ([]WaitingPush, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT t.account_id, t.id, t.destination_id, t.ready_at, split_part(p.endpoint, '/', 3)
           FROM push_subscriptions p JOIN transfers t ON `+waitingToPush+`
          ORDER BY t.ready_at LIMIT $3`, serverKey, s.now(), cleanupBatch)
	if err != nil {
		return nil, dbError("list the waiting pushes", err)
	}
	waiting, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (w WaitingPush, err error) {
		return w, row.Scan(idColumn{&w.Account}, idColumn{&w.Transfer}, idColumn{&w.Destination}, &w.ReadyAt, &w.Host)
	})
	return waiting, dbError("list the waiting pushes", err)
}

// ClaimedPush is a push that's this caller's to send.
type ClaimedPush struct {
	To        webpush.Subscription
	Tries     int // this one included
	ExpiresAt *time.Time
}

// ClaimPush counts a transfer as pushed before it is, so nothing can push it twice; nil if there's nothing to push any more.
func (s *Store) ClaimPush(ctx context.Context, w WaitingPush, serverKey []byte) (*ClaimedPush, error) {
	var c ClaimedPush
	// In a transaction, so an update that times out here can't take effect later.
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx,
			`UPDATE transfers t SET pushed = true, push_tries = push_tries + 1
               FROM push_subscriptions p
              WHERE `+waitingToPush+` AND t.account_id = $3 AND t.id = $4
             RETURNING p.endpoint, p.p256dh, p.auth, t.push_tries, t.expires_at`, serverKey, s.now(), w.Account[:], w.Transfer[:],
		).Scan(&c.To.Endpoint, &c.To.P256DH, &c.To.Auth, &c.Tries, &c.ExpiresAt)
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbError("claim a push", err)
	}
	return &c, nil
}

// PushAgain takes a claim back after a push that surely failed.
func (s *Store) PushAgain(ctx context.Context, w WaitingPush, after time.Duration) error {
	_, err := s.pool.Exec(ctx,
		`UPDATE transfers SET pushed = false, push_after = $3 WHERE account_id = $1 AND id = $2 AND state = 'ready'`,
		w.Account[:], w.Transfer[:], s.now().Add(after))
	return dbError("put a push off", err)
}

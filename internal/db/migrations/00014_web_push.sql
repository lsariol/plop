-- Where to wake a web app that isn't open, one subscription for each device. server_key
-- is the server's public key it was made with: with another one it doesn't work.

-- +goose Up
CREATE TABLE plop.push_subscriptions (
    account_id BYTEA       NOT NULL,
    device_id  BYTEA       NOT NULL,
    endpoint   TEXT        NOT NULL,
    p256dh     BYTEA       NOT NULL CHECK (octet_length(p256dh) = 65),
    auth       BYTEA       NOT NULL CHECK (octet_length(auth) = 16),
    server_key BYTEA       NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (account_id, device_id),
    FOREIGN KEY (account_id, device_id) REFERENCES plop.devices(account_id, id) ON DELETE CASCADE
);

-- pushed is set before a push goes out, so a crash can't send it twice, and taken back
-- when it surely failed; push_after is then the earliest time for the next try.
ALTER TABLE plop.transfers
    ADD COLUMN pushed     BOOLEAN     NOT NULL DEFAULT false,
    ADD COLUMN push_tries INTEGER     NOT NULL DEFAULT 0,
    ADD COLUMN push_after TIMESTAMPTZ;
CREATE INDEX idx_transfers_unpushed ON plop.transfers (account_id, destination_id) WHERE state = 'ready' AND NOT pushed;

GRANT SELECT, INSERT, UPDATE, DELETE ON plop.push_subscriptions TO plop_app;
GRANT SELECT ON plop.push_subscriptions TO plop_reader;

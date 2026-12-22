-- Accounts and devices of protocol v1. They share users with the older clients and
-- nothing else, so an older release runs on without noticing them. IDs, keys and
-- hashes are raw bytes; tokens and codes are kept only as their SHA-256.

-- +goose Up

-- An account appears when its user first signs in with v1. The defaults are every
-- new account's policy; hold_seconds is NULL when transfers wait until delivered.
CREATE TABLE plop.accounts (
    id                    BYTEA       PRIMARY KEY CHECK (octet_length(id) = 16),
    username              TEXT        NOT NULL UNIQUE REFERENCES plop.users(username) ON DELETE CASCADE,
    policy                TEXT        NOT NULL DEFAULT 'queue' CHECK (policy IN ('relay', 'queue', 'vault')),
    hold_seconds          INTEGER     DEFAULT 86400 CHECK (hold_seconds > 0),
    pending_bytes         BIGINT      NOT NULL DEFAULT 1048576000 CHECK (pending_bytes >= 0),
    pending_transfers     INTEGER     NOT NULL DEFAULT 50 CHECK (pending_transfers >= 0),
    max_transfer_bytes    BIGINT      NOT NULL DEFAULT 10737418240 CHECK (max_transfer_bytes >= 0),
    -- An operator's reset empties users.password_hash, which no password matches,
    -- until the code sets a new one.
    reset_at              TIMESTAMPTZ,
    reset_code_hash       BYTEA,
    reset_code_expires_at TIMESTAMPTZ,
    password_changed_at   TIMESTAMPTZ,
    password_changed_by   BYTEA, -- a device, or NULL for the reset code and the older API
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK ((policy = 'vault') = (hold_seconds IS NULL))
);

CREATE TABLE plop.invites (
    code_hash  BYTEA       PRIMARY KEY,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE plop.devices (
    account_id   BYTEA       NOT NULL REFERENCES plop.accounts(id) ON DELETE CASCADE,
    id           BYTEA       NOT NULL CHECK (octet_length(id) = 16),
    kind         TEXT        NOT NULL CHECK (kind IN ('desktop', 'web', 'extension')),
    platform     TEXT        NOT NULL,
    name         TEXT        NOT NULL,
    state        TEXT        NOT NULL CHECK (state IN ('pending', 'trusted', 'revoked')),
    sign_pub     BYTEA       NOT NULL,
    enc_pub      BYTEA       NOT NULL,
    key_no       BIGINT      NOT NULL,
    key_sig      BYTEA       NOT NULL,
    capabilities JSON        NOT NULL, -- as the device sent it
    created_at   TIMESTAMPTZ NOT NULL,
    last_seen_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (account_id, id)
);
CREATE INDEX idx_devices_pending ON plop.devices (created_at) WHERE state = 'pending';

-- Signed approvals and revocations. They outlive the devices they name.
CREATE TABLE plop.statements (
    account_id  BYTEA       NOT NULL REFERENCES plop.accounts(id) ON DELETE CASCADE,
    kind        TEXT        NOT NULL CHECK (kind IN ('approval', 'revocation')),
    by_id       BYTEA       NOT NULL,
    subject_id  BYTEA       NOT NULL,
    by_sign_pub BYTEA       NOT NULL,
    issued_at   BIGINT      NOT NULL, -- Unix seconds, as signed
    sig         BYTEA       NOT NULL,
    received_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (account_id, kind, by_id, subject_id)
);

-- A pairing is a QR code and a short code for one new device. used_by is that
-- device; it isn't a foreign key, so a used code stays used once the device is gone.
CREATE TABLE plop.pairings (
    id              BYTEA       PRIMARY KEY CHECK (octet_length(id) = 16),
    account_id      BYTEA       NOT NULL,
    maker_id        BYTEA       NOT NULL,
    join_token_hash BYTEA       NOT NULL,
    code_hash       BYTEA       NOT NULL UNIQUE,
    used_by         BYTEA,
    expires_at      TIMESTAMPTZ NOT NULL,
    FOREIGN KEY (account_id, maker_id) REFERENCES plop.devices(account_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_pairings_maker ON plop.pairings (account_id, maker_id);
CREATE INDEX idx_pairings_used_by ON plop.pairings (account_id, used_by);

-- The steps of introducing two devices: device_id is the one that asked to join
-- (or to be approved again), peer_id the one it's being introduced to.
CREATE TABLE plop.pairing_messages (
    seq        BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    account_id BYTEA       NOT NULL,
    device_id  BYTEA       NOT NULL,
    peer_id    BYTEA       NOT NULL,
    from_id    BYTEA       NOT NULL,
    step       TEXT        NOT NULL,
    body       JSON        NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    FOREIGN KEY (account_id, device_id) REFERENCES plop.devices(account_id, id) ON DELETE CASCADE,
    FOREIGN KEY (account_id, peer_id)   REFERENCES plop.devices(account_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_pairing_messages_device ON plop.pairing_messages (account_id, device_id, seq);
CREATE INDEX idx_pairing_messages_peer ON plop.pairing_messages (account_id, peer_id);

-- A sign-in session (signin) can only register a device; device_id is then the one
-- it registered. Registering makes a device session, which acts as that device and
-- ends the others once it's first used (used_at).
CREATE TABLE plop.device_sessions (
    token_hash           BYTEA       PRIMARY KEY,
    account_id           BYTEA       NOT NULL REFERENCES plop.accounts(id) ON DELETE CASCADE,
    signin               BOOLEAN     NOT NULL,
    device_id            BYTEA,
    cookie               BOOLEAN     NOT NULL, -- held in a browser's cookie, not a bearer token
    pairing_id           BYTEA       REFERENCES plop.pairings(id) ON DELETE CASCADE,
    by_qr                BOOLEAN     NOT NULL DEFAULT false,
    challenge            BYTEA,
    challenge_expires_at TIMESTAMPTZ,
    used_at              TIMESTAMPTZ,
    expires_at           TIMESTAMPTZ NOT NULL,
    CHECK (signin OR device_id IS NOT NULL),
    FOREIGN KEY (account_id, device_id) REFERENCES plop.devices(account_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_device_sessions_device ON plop.device_sessions (account_id, device_id);
CREATE INDEX idx_device_sessions_pairing ON plop.device_sessions (pairing_id);
CREATE INDEX idx_device_sessions_expires_at ON plop.device_sessions (expires_at);

GRANT SELECT, INSERT, UPDATE, DELETE ON
    plop.accounts, plop.invites, plop.devices, plop.statements, plop.pairings,
    plop.pairing_messages, plop.device_sessions
    TO plop_app;
GRANT SELECT ON
    plop.accounts, plop.invites, plop.devices, plop.statements, plop.pairings,
    plop.pairing_messages, plop.device_sessions
    TO plop_reader;

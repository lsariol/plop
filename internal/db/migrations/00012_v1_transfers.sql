-- Transfers of protocol v1 and the sealed chunks on disk. Devices aren't foreign
-- keys: a transfer's record outlives them. Entering a final state clears the sealed
-- parts; manifest_hash and content_hash stay to check a late receipt or a repeated
-- create.

-- +goose Up
CREATE TABLE plop.transfers (
    account_id         BYTEA          NOT NULL REFERENCES plop.accounts(id) ON DELETE CASCADE,
    id                 BYTEA          NOT NULL CHECK (octet_length(id) = 16),
    sender_id          BYTEA          NOT NULL,
    destination_id     BYTEA          NOT NULL,
    key_no             BIGINT         NOT NULL,
    sealed_key         BYTEA,
    sealed_manifest    BYTEA,
    sealed_trailer     BYTEA,
    signature          BYTEA          NOT NULL,
    manifest_hash      BYTEA          NOT NULL,
    content_hash       BYTEA          NOT NULL,
    chunks             BIGINT         NOT NULL,
    bytes              BIGINT         NOT NULL, -- the most its sealed chunks can come to
    direct             BOOLEAN        NOT NULL,
    route              JSON,
    -- The account's policy when it was created, so a change never strands it.
    policy             TEXT           NOT NULL CHECK (policy IN ('relay', 'queue', 'vault')),
    hold_seconds       INTEGER,
    state              TEXT           NOT NULL DEFAULT 'open'
        CHECK (state IN ('open', 'ready', 'delivered', 'canceled', 'expired', 'failed')),
    reason             TEXT,
    result             TEXT CHECK (result IN ('delivered', 'declined', 'failed')),
    receipt            BYTEA,
    received           INT8MULTIRANGE NOT NULL DEFAULT '{}', -- chunks the destination holds
    received_chunks    BIGINT         NOT NULL DEFAULT 0,
    stored_chunks      BIGINT         NOT NULL DEFAULT 0,
    stored_bytes       BIGINT         NOT NULL DEFAULT 0,
    uploaded_bytes     BIGINT         NOT NULL DEFAULT 0, -- every chunk ever stored
    reserved_bytes     BIGINT         NOT NULL DEFAULT 0, -- its share of the account's quota
    created_at         TIMESTAMPTZ    NOT NULL,
    ready_at           TIMESTAMPTZ,
    expires_at         TIMESTAMPTZ,
    finished_at        TIMESTAMPTZ,
    content_removed_at TIMESTAMPTZ,
    PRIMARY KEY (account_id, id)
);
CREATE INDEX idx_transfers_newest ON plop.transfers (account_id, created_at DESC, id DESC);
CREATE INDEX idx_transfers_unfinished ON plop.transfers (account_id) WHERE state IN ('open', 'ready');
CREATE INDEX idx_transfers_expiring ON plop.transfers (expires_at) WHERE state IN ('open', 'ready');
CREATE INDEX idx_transfers_finished_at ON plop.transfers (finished_at) WHERE finished_at IS NOT NULL;

-- Chunks on disk; one that was deleted or came by the direct route has no row.
CREATE TABLE plop.transfer_chunks (
    account_id  BYTEA  NOT NULL,
    transfer_id BYTEA  NOT NULL,
    n           BIGINT NOT NULL,
    size        BIGINT NOT NULL,
    sha256      BYTEA  NOT NULL,
    PRIMARY KEY (account_id, transfer_id, n),
    FOREIGN KEY (account_id, transfer_id) REFERENCES plop.transfers(account_id, id) ON DELETE CASCADE
);

GRANT SELECT, INSERT, UPDATE, DELETE ON plop.transfers, plop.transfer_chunks TO plop_app;
GRANT SELECT ON plop.transfers, plop.transfer_chunks TO plop_reader;

-- The account's list of tags. Every tag that changes takes the account's next revision,
-- so a device can ask for what changed since the last one it saw. Deleted and merged
-- tags stay a while, so devices that were away learn what became of them.

-- +goose Up
ALTER TABLE plop.accounts
    ADD COLUMN tags_revision  BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN tags_forgotten BIGINT NOT NULL DEFAULT 0; -- the last revision of any tag that was forgotten

CREATE TABLE plop.tags (
    account_id  BYTEA       NOT NULL REFERENCES plop.accounts(id) ON DELETE CASCADE,
    id          BYTEA       NOT NULL CHECK (octet_length(id) = 16),
    name        TEXT        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 50),
    lower_name  TEXT        NOT NULL, -- what names are compared by, lowercased by the server
    color       TEXT        CHECK (color ~ '^[a-z]{1,20}$'),
    pinned      BOOLEAN     NOT NULL,
    state       TEXT        NOT NULL CHECK (state IN ('live', 'deleted', 'merged')),
    merged_into BYTEA       CHECK (merged_into <> id),
    revision    BIGINT      NOT NULL,
    changed_at  TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (account_id, id),
    UNIQUE (account_id, revision),
    CHECK ((state = 'merged') = (merged_into IS NOT NULL)),
    -- A tag is only ever forgotten together with those merged into it, which are older.
    FOREIGN KEY (account_id, merged_into) REFERENCES plop.tags(account_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX idx_tags_live_name ON plop.tags (account_id, lower_name) WHERE state = 'live';
CREATE INDEX idx_tags_merged_into ON plop.tags (account_id, merged_into) WHERE state = 'merged';
CREATE INDEX idx_tags_gone ON plop.tags (changed_at) WHERE state <> 'live';

GRANT SELECT, INSERT, UPDATE, DELETE ON plop.tags TO plop_app;
GRANT SELECT ON plop.tags TO plop_reader;

-- A browser retrying a send it isn't sure arrived passes the same key, and gets
-- the payload it already made instead of a second one.

-- +goose Up
ALTER TABLE plop.payloads ADD COLUMN idempotency_key TEXT;
CREATE UNIQUE INDEX idx_payloads_idempotency ON plop.payloads (user_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

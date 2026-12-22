-- Raw session and desktop tokens go: since v0.2.0 every release looks them up by
-- token_hash. The token columns are NOT NULL and still written by the previous
-- release, so they stay and hold the hash instead; a later release can drop them.

-- +goose Up
UPDATE plop.sessions
   SET token_hash = encode(sha256(convert_to(token, 'UTF8')), 'hex') WHERE token_hash IS NULL;
UPDATE plop.sessions SET token = token_hash WHERE token <> token_hash;

UPDATE plop.desktops
   SET token_hash = encode(sha256(convert_to(token, 'UTF8')), 'hex') WHERE token_hash IS NULL;
UPDATE plop.desktops SET token = token_hash WHERE token <> token_hash;

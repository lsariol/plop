-- Session and desktop tokens are looked up by their SHA-256 (hex), so a later
-- release can clear the raw tokens without logging anyone out. The raw columns
-- stay filled for now because an older release reads them after a rollback.

-- +goose Up
ALTER TABLE plop.sessions ADD COLUMN token_hash TEXT;
UPDATE plop.sessions SET token_hash = encode(sha256(convert_to(token, 'UTF8')), 'hex');
CREATE UNIQUE INDEX idx_sessions_token_hash ON plop.sessions (token_hash);

ALTER TABLE plop.desktops ADD COLUMN token_hash TEXT;
UPDATE plop.desktops SET token_hash = encode(sha256(convert_to(token, 'UTF8')), 'hex');
CREATE UNIQUE INDEX idx_desktops_token_hash ON plop.desktops (token_hash);

-- A payload goes to one desktop. desktop_id is NULL for payloads sent before this
-- (any of the user's desktops may take them) and for receipts whose desktop was
-- revoked. Each user has at most one default desktop, used when a send names none;
-- existing users get their oldest.

-- +goose Up
ALTER TABLE plop.payloads
    ADD COLUMN desktop_id TEXT REFERENCES plop.desktops(id) ON DELETE SET NULL;
CREATE INDEX idx_payloads_desktop_queued ON plop.payloads (desktop_id) WHERE status = 'queued';

ALTER TABLE plop.desktops
    ADD COLUMN is_default   BOOLEAN     NOT NULL DEFAULT false,
    ADD COLUMN last_seen_at TIMESTAMPTZ;
CREATE UNIQUE INDEX idx_desktops_one_default ON plop.desktops (user_id) WHERE is_default;

UPDATE plop.desktops d SET is_default = true
 WHERE d.id = (SELECT id FROM plop.desktops o WHERE o.user_id = d.user_id ORDER BY created_at, id LIMIT 1);

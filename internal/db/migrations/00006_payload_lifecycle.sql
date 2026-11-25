-- A payload keeps its row after delivery, as a receipt: status says where it
-- stands, finished_at when it stopped being queued, and files_removed_at when its
-- files left the disk. acked stays in step (true once no longer queued) because an
-- older release reads it. Deleting a user deletes their payloads; the files are
-- removed by the orphan sweep.

-- +goose Up
ALTER TABLE plop.payloads
    ADD COLUMN status           TEXT        NOT NULL DEFAULT 'queued'
        CHECK (status IN ('queued', 'delivered', 'failed', 'expired', 'canceled')),
    ADD COLUMN finished_at      TIMESTAMPTZ,
    ADD COLUMN files_removed_at TIMESTAMPTZ,
    ADD COLUMN attempts         INTEGER     NOT NULL DEFAULT 0,
    ADD COLUMN last_error       TEXT;

ALTER TABLE plop.payloads DROP CONSTRAINT payloads_user_id_fkey;
ALTER TABLE plop.payloads ADD CONSTRAINT payloads_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES plop.users(username) ON DELETE CASCADE;

CREATE INDEX idx_payloads_queued ON plop.payloads (user_id, created_at) WHERE status = 'queued';
CREATE INDEX idx_payloads_files_present ON plop.payloads (status) WHERE files_removed_at IS NULL;
CREATE INDEX idx_payloads_finished_at ON plop.payloads (finished_at) WHERE finished_at IS NOT NULL;

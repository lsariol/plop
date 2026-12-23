-- Where a new send goes unless the person picks another device: a device's own
-- choice, or the account's. NULL means none. A device that's deleted takes the
-- defaults that name it along; one that's revoked stays, so the server clears them.

-- +goose Up
ALTER TABLE plop.devices
    ADD COLUMN default_destination BYTEA,
    ADD CONSTRAINT devices_default_destination_fkey
        FOREIGN KEY (account_id, default_destination) REFERENCES plop.devices(account_id, id)
        ON DELETE SET NULL (default_destination),
    ADD CONSTRAINT devices_default_destination_other CHECK (default_destination <> id);

ALTER TABLE plop.accounts
    ADD COLUMN default_destination BYTEA,
    ADD CONSTRAINT accounts_default_destination_fkey
        FOREIGN KEY (id, default_destination) REFERENCES plop.devices(account_id, id)
        ON DELETE SET NULL (default_destination);

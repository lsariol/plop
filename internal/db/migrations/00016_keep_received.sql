-- Whether a removed device was asked to keep what it had received. It belongs to the
-- first revocation of a device, which outlives the device itself.

-- +goose Up
ALTER TABLE plop.statements ADD COLUMN keep_received BOOLEAN NOT NULL DEFAULT false;

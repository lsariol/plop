-- How many of a transfer's chunks were ever stored on the server. The rest of a delivered one took
-- the direct route.

-- +goose Up
ALTER TABLE plop.transfers ADD COLUMN uploaded_chunks BIGINT NOT NULL DEFAULT 0;

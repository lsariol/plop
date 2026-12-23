-- What the API before protocol v1 kept: its sessions, sends, paired computers and
-- pairing codes. v0.5.0 removed that API, so nothing reads or writes them any more.
-- Users stay: accounts belong to them.

-- +goose Up
DROP TABLE plop.payloads, plop.pairing_codes, plop.desktops, plop.sessions;

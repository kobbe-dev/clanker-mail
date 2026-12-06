-- Per-device tokens (cfmail login) and the pending email pairings that create them.
-- Additive only: the previous Worker version keeps working against this schema.

-- One row per paired machine. Only the SHA-256 of its token is stored; revoking deletes the row.
CREATE TABLE devices (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  token_hash    TEXT NOT NULL UNIQUE,     -- hex SHA-256 of the bearer token
  created_at    TEXT NOT NULL,
  last_used_at  TEXT,                     -- updated at most hourly
  approved_by   TEXT NOT NULL             -- the trusted address that emailed the code, or 'admin-token'
);

-- A `cfmail login` waiting for its code to arrive by email from a trusted sender.
CREATE TABLE pairings (
  id            TEXT PRIMARY KEY,
  code          TEXT NOT NULL UNIQUE,     -- 8 chars, no dash, uppercase
  poll_hash     TEXT NOT NULL UNIQUE,     -- hex SHA-256 of the secret the CLI polls with
  device_name   TEXT NOT NULL,
  ip            TEXT,
  created_at    TEXT NOT NULL,
  expires_at    TEXT NOT NULL,
  approved_at   TEXT,
  approved_by   TEXT
);

CREATE INDEX idx_pairings_expires ON pairings (expires_at);

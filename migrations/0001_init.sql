-- One row per message, inbound or outbound.
CREATE TABLE messages (
  id            TEXT PRIMARY KEY,          -- our id (short, url-safe)
  direction     TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  message_id    TEXT,                      -- RFC 5322 Message-ID, no angle brackets
  in_reply_to   TEXT,                      -- no angle brackets
  refs          TEXT,                      -- space separated, no angle brackets
  thread_id     TEXT NOT NULL,
  from_addr     TEXT NOT NULL,
  from_name     TEXT,
  to_addrs      TEXT NOT NULL DEFAULT '[]', -- JSON array of addresses
  cc_addrs      TEXT NOT NULL DEFAULT '[]',
  reply_to      TEXT,                      -- Reply-To address, if any
  subject       TEXT NOT NULL DEFAULT '',
  text_body     TEXT NOT NULL DEFAULT '',
  has_html      INTEGER NOT NULL DEFAULT 0,
  snippet       TEXT NOT NULL DEFAULT '',
  date          TEXT NOT NULL,             -- ISO 8601, header Date or receive time
  created_at    TEXT NOT NULL,             -- ISO 8601, when we stored it
  is_read       INTEGER NOT NULL DEFAULT 0,
  archived      INTEGER NOT NULL DEFAULT 0,
  trusted       INTEGER NOT NULL DEFAULT 0, -- 1 = allowlisted sender AND DMARC pass
  auth          TEXT,                      -- JSON {spf, dkim, dmarc}
  envelope_to   TEXT,                      -- RCPT TO for inbound
  attachments   TEXT NOT NULL DEFAULT '[]', -- JSON [{filename, mime, size}]
  size          INTEGER NOT NULL DEFAULT 0,
  recipient_count INTEGER NOT NULL DEFAULT 0 -- outbound: to + cc, counted against DAILY_SEND_LIMIT
);

CREATE INDEX idx_messages_date ON messages (date DESC);
CREATE INDEX idx_messages_thread ON messages (thread_id, date);
CREATE INDEX idx_messages_msgid ON messages (message_id);
-- Email Routing may redeliver: dedupe inbound by Message-ID + envelope recipient.
CREATE UNIQUE INDEX idx_messages_dedupe ON messages (message_id, envelope_to) WHERE direction = 'in' AND message_id IS NOT NULL;

-- Trash (soft delete), forward provenance, and indexes for list ordering / sender filters.
-- Additive only: the previous Worker version keeps working against this schema.
ALTER TABLE messages ADD COLUMN deleted_at TEXT;          -- NULL = not in trash
ALTER TABLE messages ADD COLUMN forwarded_from TEXT;      -- our id of the forwarded message
CREATE INDEX idx_messages_created ON messages (created_at DESC, id DESC);
CREATE INDEX idx_messages_from ON messages (from_addr, created_at DESC);
CREATE INDEX idx_messages_deleted ON messages (deleted_at) WHERE deleted_at IS NOT NULL;

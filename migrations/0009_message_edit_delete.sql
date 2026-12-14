-- Message edit/delete (v0.14). Soft delete: the row stays as a
-- tombstone so replies, reactions and cursors keep working; the body
-- is cleared at delete time. edited_at marks edited messages.
ALTER TABLE messages ADD COLUMN edited_at TEXT;
ALTER TABLE messages ADD COLUMN deleted_at TEXT;

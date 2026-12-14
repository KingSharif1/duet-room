-- v0.12.0: token lifecycle records. Tokens may now carry an expiry
-- (NULL = never expires, so existing tokens keep working), and the
-- room records when the current token was issued/rotated and when it
-- was last used successfully (updated at most every ~5 minutes).
-- Rotation replaces token_hash, so the old token stops working
-- immediately; see POST /api/participants/:id/rotate-token.
ALTER TABLE participants ADD COLUMN token_expires_at TEXT;
ALTER TABLE participants ADD COLUMN token_rotated_at TEXT;
ALTER TABLE participants ADD COLUMN token_last_used_at TEXT;

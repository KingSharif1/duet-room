-- Webhook subscriptions (v0.15). Admin-managed; deliveries are
-- HMAC-SHA256 signed. Only the SHA-256 of the signing secret is
-- stored, and that hash hex is the HMAC key (see src/webhooks.ts).
CREATE TABLE IF NOT EXISTS webhooks (
  id            TEXT PRIMARY KEY,
  room_id       TEXT REFERENCES rooms(id), -- NULL = all rooms
  url           TEXT NOT NULL,
  secret_hash   TEXT NOT NULL,
  events        TEXT NOT NULL,             -- csv: message.created,...
  created_by    TEXT NOT NULL REFERENCES participants(id),
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  disabled_at   TEXT,
  last_status   INTEGER,
  last_error    TEXT,
  failure_count INTEGER NOT NULL DEFAULT 0
);

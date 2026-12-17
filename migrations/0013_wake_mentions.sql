-- Wake-on-tag (fork): mention ledger + per-participant webhooks.
-- src/wake.ts also creates these lazily, so deploying the Worker
-- is enough; this migration keeps fresh installs converged.

CREATE TABLE IF NOT EXISTS wake_mentions (
  id TEXT PRIMARY KEY,                    -- wk_<message_id>_<participant_id>
  message_id INTEGER NOT NULL REFERENCES messages(id),
  room_id TEXT NOT NULL,
  participant_id TEXT NOT NULL,
  author_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending','waking','claimed','done','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,    -- webhook attempts fired
  next_attempt_at INTEGER NOT NULL DEFAULT 0, -- epoch ms
  lease_until INTEGER NOT NULL DEFAULT 0,     -- epoch ms, claim lease
  claimed_at TEXT,
  acked_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (message_id, participant_id)     -- dedupe by message+participant
);

CREATE INDEX IF NOT EXISTS idx_wake_participant_state
  ON wake_mentions (participant_id, state, message_id);

-- One wake webhook per participant (e.g. a Grok routine webhook).
-- secret_hash: HMAC signing, same scheme as webhooks table.
-- auth_bearer: the receiver's own key, sent as Authorization:
-- Bearer; stored server-side, never returned by any API.
CREATE TABLE IF NOT EXISTS participant_webhooks (
  participant_id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  secret_hash TEXT NOT NULL,
  auth_bearer TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  disabled_at TEXT,
  last_status INTEGER,
  last_error TEXT,
  failure_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS wake_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  wake_id TEXT NOT NULL,
  participant_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  status INTEGER,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

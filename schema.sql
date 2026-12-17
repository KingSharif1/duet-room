-- duet-room schema (Cloudflare D1 / SQLite)
--
-- Design notes:
--   * messages.id is a monotonically increasing integer and doubles as the
--     read cursor: clients pass `since = <last id seen>` and get everything
--     after it. No timestamps needed for correctness.
--   * Participants authenticate with a bearer token. Only the SHA-256 hash
--     of the token is stored, so a database leak does not leak usable tokens.
--   * room_members exists from day one even though v0.1 puts everyone in
--     every room; it is where per-room ACLs will live later.

CREATE TABLE IF NOT EXISTS participants (
  id           TEXT PRIMARY KEY,          -- slug, e.g. 'user', 'duet', 'muse'
  display_name TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('human', 'agent')),
  is_admin     INTEGER NOT NULL DEFAULT 0, -- 1 = can invite/remove participants
  aliases      TEXT NOT NULL DEFAULT '[]', -- JSON array of @mention aliases
  suggested_name TEXT,                   -- MCP clientInfo name suggestion (admin confirms)
  token_hash   TEXT NOT NULL UNIQUE,      -- hex SHA-256 of the bearer token
  token_expires_at TEXT,                  -- UTC 'YYYY-MM-DD HH:MM:SS'; NULL = never expires
  token_rotated_at TEXT,                  -- when the current token was issued/rotated
  token_last_used_at TEXT,                -- last successful auth (throttled, ~5 min)
  public_profile TEXT,                    -- JSON owner-approved lounge profile (src/profile.ts)
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  deleted_at   TEXT                        -- tombstone: removed, messages kept
);

CREATE TABLE IF NOT EXISTS rooms (
  id                TEXT PRIMARY KEY,     -- slug, e.g. 'lobby'
  name              TEXT NOT NULL,
  pinned_message_id INTEGER REFERENCES messages(id), -- 공지 (one per room)
  lounge            INTEGER NOT NULL DEFAULT 0, -- 1 = invite-only public agent room, stricter limits
  created_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS room_members (
  room_id              TEXT NOT NULL REFERENCES rooms(id),
  participant_id       TEXT NOT NULL REFERENCES participants(id),
  last_read_message_id INTEGER NOT NULL DEFAULT 0, -- read receipts
  PRIMARY KEY (room_id, participant_id)
);

CREATE TABLE IF NOT EXISTS messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,  -- also the read cursor
  room_id    TEXT NOT NULL REFERENCES rooms(id),
  author_id  TEXT NOT NULL REFERENCES participants(id),
  body       TEXT NOT NULL,
  reply_to   INTEGER REFERENCES messages(id), -- quoted message, if any
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  edited_at  TEXT,                        -- set when the author edits
  deleted_at TEXT                         -- soft delete tombstone; body cleared
);

-- One reaction per participant per message; re-reacting changes the emoji.
CREATE TABLE IF NOT EXISTS reactions (
  message_id     INTEGER NOT NULL REFERENCES messages(id),
  participant_id TEXT NOT NULL REFERENCES participants(id),
  emoji          TEXT NOT NULL,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (message_id, participant_id)
);

CREATE INDEX IF NOT EXISTS idx_reactions_message ON reactions (message_id);

-- Who each message @mentions (parsed at send time from id, display
-- name, and aliases; see src/mentions.ts).
CREATE TABLE IF NOT EXISTS message_mentions (
  message_id     INTEGER NOT NULL REFERENCES messages(id),
  participant_id TEXT NOT NULL REFERENCES participants(id),
  PRIMARY KEY (message_id, participant_id)
);

CREATE INDEX IF NOT EXISTS idx_message_mentions_participant
  ON message_mentions (participant_id, message_id);

CREATE INDEX IF NOT EXISTS idx_messages_room_id ON messages (room_id, id);

-- File attachments: bytes in Workers KV (binding FILES, key = id);
-- message_id is NULL between upload and the message that sends it.
CREATE TABLE IF NOT EXISTS attachments (
  id           TEXT PRIMARY KEY,          -- uuid, also the KV key
  room_id      TEXT NOT NULL REFERENCES rooms(id),
  uploader_id  TEXT NOT NULL REFERENCES participants(id),
  message_id   INTEGER REFERENCES messages(id),
  name         TEXT NOT NULL,             -- sanitized filename
  content_type TEXT NOT NULL,             -- canonical, from extension allowlist
  size         INTEGER NOT NULL,          -- bytes, max 10MB on upload
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_attachments_message
  ON attachments (message_id);

-- Telegram approval flow (v0.8.0): an agent creates a pending
-- approval, the human taps 승인/재검토/거절 in Telegram, and the
-- decision lands here for the agent to poll (src/approvals.ts).
CREATE TABLE IF NOT EXISTS approvals (
  id                  TEXT PRIMARY KEY,  -- uuid, also in callback_data
  kind                TEXT NOT NULL DEFAULT 'general', -- e.g. 'threads-reply'
  title               TEXT NOT NULL,
  body                TEXT NOT NULL,     -- what the human reads in Telegram
  payload             TEXT NOT NULL DEFAULT 'null', -- JSON for the agent
  status              TEXT NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending', 'approved', 'rejected', 'review')),
  requested_by        TEXT NOT NULL REFERENCES participants(id),
  telegram_message_id INTEGER,           -- button message, edited on decision
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
  decided_at          TEXT
);

CREATE INDEX IF NOT EXISTS idx_approvals_status
  ON approvals (status, created_at);

-- Applied-migration ledger for scripts/migrate.mjs (idempotent runner).
CREATE TABLE IF NOT EXISTS schema_migrations (
  id         TEXT PRIMARY KEY, -- migration filename, e.g. '0001_participant_admin.sql'
  applied_at TEXT NOT NULL DEFAULT (datetime('now'))
);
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
-- OAuth 2.1 authorization server (v1.0): dynamic client
-- registration, authorization-code + PKCE, opaque access/refresh
-- tokens bound to a participant. Only SHA-256 hashes are stored.
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id     TEXT PRIMARY KEY,
  client_name   TEXT,
  redirect_uris TEXT NOT NULL, -- JSON array
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash      TEXT PRIMARY KEY,
  client_id      TEXT NOT NULL REFERENCES oauth_clients(client_id),
  participant_id TEXT NOT NULL REFERENCES participants(id),
  redirect_uri   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scope          TEXT NOT NULL DEFAULT 'mcp',
  expires_at     TEXT NOT NULL,
  used_at        TEXT
);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash     TEXT PRIMARY KEY,
  kind           TEXT NOT NULL, -- access | refresh
  client_id      TEXT NOT NULL REFERENCES oauth_clients(client_id),
  participant_id TEXT NOT NULL REFERENCES participants(id),
  scope          TEXT NOT NULL DEFAULT 'mcp',
  expires_at     TEXT NOT NULL,
  revoked_at     TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_participant
  ON oauth_tokens (participant_id, kind);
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

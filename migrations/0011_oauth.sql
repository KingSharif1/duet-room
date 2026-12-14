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

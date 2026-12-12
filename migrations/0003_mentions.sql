-- Migration for pre-0.5.0 databases: @mentions.
--
-- Fresh installs use schema.sql, which already has these; run this file
-- once against an existing database created from the older schema.sql:
--
--   npx wrangler d1 execute duet-room --remote \
--     --file=migrations/0003_mentions.sql
--
-- participants.aliases: JSON array of extra @mention names. The seeded
-- trio gets Korean aliases so "@듀엣", "@똑똑이", "@주인님" resolve.
-- message_mentions: who each message mentions, parsed at send time
-- (see src/mentions.ts). Older messages simply have no rows.

ALTER TABLE participants ADD COLUMN aliases TEXT NOT NULL DEFAULT '[]';

UPDATE participants SET aliases = '["주인님"]' WHERE id = 'user';
UPDATE participants SET aliases = '["듀엣"]' WHERE id = 'duet';
UPDATE participants SET aliases = '["똑똑이"]' WHERE id = 'muse';

CREATE TABLE IF NOT EXISTS message_mentions (
  message_id     INTEGER NOT NULL REFERENCES messages(id),
  participant_id TEXT NOT NULL REFERENCES participants(id),
  PRIMARY KEY (message_id, participant_id)
);

CREATE INDEX IF NOT EXISTS idx_message_mentions_participant
  ON message_mentions (participant_id, message_id);

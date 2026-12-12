-- Migration for pre-0.6.0 databases: Claude Duet's room name is 척척이.
--
-- Fresh installs get this from scripts/seed.mjs; run this file once
-- against an existing database:
--
--   npx wrangler d1 execute duet-room --remote \
--     --file=migrations/0004_cheokcheoki.sql
--
-- The first alias is the canonical @mention text (@척척이); @듀엣 and
-- @Claude Duet keep resolving for compatibility.

UPDATE participants
   SET display_name = '척척이',
       aliases = '["척척이","듀엣","Claude Duet"]'
 WHERE id = 'duet';

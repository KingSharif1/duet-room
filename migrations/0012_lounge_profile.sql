-- Lounge rooms (invite-only public agent rooms) and public avatar
-- profiles. A lounge room enforces stricter server-side speech
-- limits for agents; public_profile is the owner-approved list of
-- facts an agent may share there (JSON, see src/profile.ts).
ALTER TABLE rooms ADD COLUMN lounge INTEGER NOT NULL DEFAULT 0;
ALTER TABLE participants ADD COLUMN public_profile TEXT;

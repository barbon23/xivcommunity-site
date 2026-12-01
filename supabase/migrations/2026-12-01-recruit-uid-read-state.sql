-- ============================================================
-- Recruitment chat — UID + shared officer read state
--
-- Run this once in the Supabase SQL Editor if your project was created
-- before 2026-12-01. New projects already get these columns from schema.sql.
--
-- The site keeps working if this migration has not been run yet:
--   * a UID is stored as a `[uid:...]` prefix on the first message and split
--     back out by the API;
--   * unread badges fall back to the officer's browser storage.
-- After running this, new applications store the UID in its own column and
-- unread state is shared by every officer.
-- ============================================================

alter table recruitments add column if not exists uid text;
alter table recruitments add column if not exists staff_read_at timestamptz;

create index if not exists recruitments_uid_idx on recruitments (uid);

-- Backfill UIDs captured before the column existed.
update recruitments
set uid = substring(message from '^\[uid:([0-9]+)\]'),
    message = regexp_replace(message, '^\[uid:[0-9]+\][[:space:]]+', '')
where message ~ '^\[uid:[0-9]+\]';

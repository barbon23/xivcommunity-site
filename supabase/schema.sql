-- ============================================================
-- Recruitment chat — Supabase schema (Phase 1 + Phase 2)
-- Run this once in the Supabase SQL Editor.
--
-- RLS is enabled with NO public policies: the anon key can read and
-- write nothing. All access goes through the Vercel API routes in
-- /api, which use the service role key kept in Vercel env vars.
-- ============================================================

create table if not exists recruitments (
  id         uuid primary key default gen_random_uuid(),
  reference  text unique not null,                 -- e.g. 'K7Q2-9XFD', shown to the applicant
  name       text not null,
  ign        text not null,                        -- in-game name
  uid        text,                                 -- CODM player UID
  discord    text not null,                        -- Discord tag
  message    text not null,
  status     text not null default 'new'
             check (status in ('new', 'replied', 'closed')),
  staff_read_at timestamptz,                       -- last time an officer opened the thread
  ip_hash    text,                                 -- SHA-256(ip + salt), raw IPs are never stored
  created_at timestamptz not null default now()
);

create table if not exists replies (
  id              uuid primary key default gen_random_uuid(),
  recruitment_id  uuid not null references recruitments(id) on delete cascade,
  body            text not null,
  author          text not null default 'staff'
                  check (author in ('staff', 'applicant')),
  created_at      timestamptz not null default now()
);

create index if not exists recruitments_created_at_idx on recruitments (created_at desc);
create index if not exists recruitments_uid_idx        on recruitments (uid);
create index if not exists recruitments_ip_hash_idx     on recruitments (ip_hash, created_at);
create index if not exists replies_recruitment_idx      on replies (recruitment_id, created_at);

alter table recruitments enable row level security;
alter table replies        enable row level security;

-- No policies on purpose: only the service role (used server-side) can touch these tables.

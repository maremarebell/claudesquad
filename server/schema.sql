-- Run by the server on every start, so it only ever creates what is missing.

create table if not exists members (
  id uuid primary key default gen_random_uuid(),
  login text not null,
  name text,
  avatar_url text,
  github_id bigint unique,
  -- true once GitHub itself confirmed the login (Sign in with GitHub)
  verified boolean not null default false,
  created_at timestamptz not null default now()
);
create unique index if not exists members_login on members (lower(login));

create table if not exists sessions (
  token_hash text primary key,
  member_id uuid not null references members on delete cascade,
  created_at timestamptz not null default now()
);

create table if not exists checkins (
  member_id uuid not null references members on delete cascade,
  event_date date not null,
  created_at timestamptz not null default now(),
  primary key (member_id, event_date)
);

-- What people are working on: a line and an optional link, posted from the site.
create table if not exists posts (
  id bigint generated always as identity primary key,
  member_id uuid not null references members on delete cascade,
  body text not null check (length(body) between 1 and 280),
  link text check (link ~ '^https?://'),
  created_at timestamptz not null default now()
);
create index if not exists posts_created on posts (created_at desc);

-- Locations live an hour, only to match bumps, and are never sent to anyone.
create table if not exists bumps (
  id bigint generated always as identity primary key,
  member_id uuid not null references members on delete cascade,
  lat double precision not null,
  lng double precision not null,
  at timestamptz not null default now()
);
create index if not exists bumps_at on bumps (at);

create or replace function metres_between(lat1 double precision, lng1 double precision, lat2 double precision, lng2 double precision)
returns double precision
language sql
immutable
as $$
  select 2 * 6371000 * asin(sqrt(
    sin(radians(lat2 - lat1) / 2) ^ 2
    + cos(radians(lat1)) * cos(radians(lat2)) * sin(radians(lng2 - lng1) / 2) ^ 2
  ))
$$;

-- One-time sign-in handoffs, ten minutes each: a code typed into another
-- phone, or the home-screen app collecting a GitHub sign-in that finished in
-- the browser (on iPhone the two keep separate storage). Only hashes are kept.
create table if not exists handoffs (
  code_hash text primary key,
  member_id uuid not null references members on delete cascade,
  at timestamptz not null default now()
);

-- Photos added to a session's page, uploaded through Cloudinary; this table
-- only keeps who posted it, which meetup it's for, and the resulting URL.
create table if not exists photos (
  id bigint generated always as identity primary key,
  member_id uuid not null references members on delete cascade,
  event_date date not null,
  url text not null,
  created_at timestamptz not null default now()
);
create index if not exists photos_event on photos (event_date);

-- Plank points: given out at a meetup by an admin (POST /api/planks), one row
-- per point. Counted on their own, apart from the leaderboard's points.
create table if not exists planks (
  id bigint generated always as identity primary key,
  member_id uuid not null references members on delete cascade,
  given_by uuid references members on delete set null,
  event_date date not null default (now() at time zone 'America/New_York')::date,
  created_at timestamptz not null default now()
);
create index if not exists planks_member on planks (member_id);

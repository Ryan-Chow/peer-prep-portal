-- Peer Prep Academy — migration 015: people choose their own PIN.
--
-- Run once in the SQL editor, after 014_session_invites_and_confirmations.sql.
-- Safe to re-run.
--
--   * profiles.pin_set: false until the person has chosen a PIN through a
--     setup link. A tutor or tutee who signs in with it false is sent to the
--     PIN screen before anything else.
--   * profiles.setup_token / setup_token_expires: the current setup link.
--     setup_token holds the SHA-256 of the token, never the token: a tutor can
--     read their tutees' profiles rows and the other way round, and the hash
--     is no use for building a link. A new link replaces the old one.
--   * profiles.setup_sent_at: when a link was last emailed, to throttle
--     "Forgot PIN" and to show "Invite sent" on the Users tab.

do $$
begin
  -- Everyone who exists when the column first appears already has a PIN an
  -- admin gave them, so they start true. Inside the "column is new" branch,
  -- so re-running this file cannot mark a newer, unfinished account as done.
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'profiles' and column_name = 'pin_set'
  ) then
    alter table public.profiles add column pin_set boolean not null default false;
    update public.profiles set pin_set = true;
  end if;
end;
$$;

alter table public.profiles add column if not exists setup_token         text;
alter table public.profiles add column if not exists setup_token_expires timestamptz;
alter table public.profiles add column if not exists setup_sent_at       timestamptz;

create unique index if not exists profiles_setup_token_uniq on public.profiles (setup_token) where setup_token is not null;

-- None of the three is the browser's to write: the column grant from 014
-- (display_name, default_meeting_link) is still the whole of self-service.
-- complete-setup and create-user write them with the secret key.

-- Peer Prep Academy — migration 014: calendar invites, tutor confirmations,
-- RSVPs, and the tutor reminder schedule.
--
-- Run once in the SQL editor, after 013_session_reminders.sql. Safe to re-run.
-- Uses the same two Vault secrets as 013 (project_url, service_role_key).
--
--   * sessions: meeting_link, the confirmation fields, ics_uid, and the status
--     'needs_reschedule'.
--   * profiles.default_meeting_link: a tutor's own Zoom / Meet room, copied
--     onto a session created without a link.
--   * session_invites: one row per (calendar UID, recipient), the SEQUENCE and
--     a fingerprint of what was last sent, so an invite goes out only when
--     something the recipient would see has changed.
--   * session_rsvps: Accept / Decline / Maybe replies, from inbound-rsvp.
--   * session_reminders.kind / lead_min: the tutor's 24-hour confirmation
--     request and their plain reminders are separate rows.
--   * reminder_settings: confirm_lead_hours, escalate_after_hours,
--     tutor_reminder_hours.
--   * Statement triggers that post changed sessions to send-session-invite.

-- ---------------------------------------------------------------------------
-- Meeting links
-- ---------------------------------------------------------------------------

-- The same rule as is_image_url() (010): a plain https link and nothing that
-- could break out of an href. Login details in the host are refused as well.
create or replace function public.is_meeting_link(p_url text)
returns boolean
language sql
immutable
as $$
  select p_url ~ '^https://[^\s"''<>\\]+$'
     and split_part(split_part(split_part(substr(p_url, 9), '/', 1), '?', 1), '#', 1) !~ '@'
     and char_length(p_url) <= 500
$$;

alter table public.profiles add column if not exists default_meeting_link text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'profiles_default_meeting_link_ok') then
    alter table public.profiles add constraint profiles_default_meeting_link_ok
      check (default_meeting_link is null or public.is_meeting_link(default_meeting_link));
  end if;
end;
$$;

-- A tutor keeps their own room up to date; 010 limited self-service to the
-- display name, and this is the one column added to it.
grant update (display_name, default_meeting_link) on public.profiles to authenticated;

-- ---------------------------------------------------------------------------
-- sessions
-- ---------------------------------------------------------------------------

alter table public.sessions add column if not exists meeting_link          text;
alter table public.sessions add column if not exists confirmed_at          timestamptz;
alter table public.sessions add column if not exists confirmed_by          uuid references public.profiles (id) on delete set null;
-- A random nonce carried inside the signed Confirm / Reschedule link. The
-- link is an HMAC token (verifyToken), so a tutee who can read their own row
-- still cannot build one; the nonce is what lets a new request, or a moved
-- session, retire the links already sent.
alter table public.sessions add column if not exists confirmation_token    text;
alter table public.sessions add column if not exists confirm_requested_at  timestamptz;
alter table public.sessions add column if not exists escalated_at          timestamptz;
alter table public.sessions add column if not exists confirmed_notified_at timestamptz;
alter table public.sessions add column if not exists invite_sent_at        timestamptz;
alter table public.sessions add column if not exists ics_uid               text;

update public.sessions set ics_uid = id::text || '@peerprepacademy.com' where ics_uid is null;

create unique index if not exists sessions_ics_uid_uniq on public.sessions (ics_uid);
create index if not exists sessions_confirm_pending_idx on public.sessions (confirm_requested_at)
  where confirmed_at is null and escalated_at is null;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'sessions_meeting_link_ok') then
    alter table public.sessions add constraint sessions_meeting_link_ok
      check (meeting_link is null or public.is_meeting_link(meeting_link));
  end if;
  -- 009 wrote the status check inline, so Postgres named it.
  if not exists (
    select 1 from pg_constraint
    where conname = 'sessions_status_check' and pg_get_constraintdef(oid) like '%needs_reschedule%'
  ) then
    alter table public.sessions drop constraint if exists sessions_status_check;
    alter table public.sessions add constraint sessions_status_check
      check (status in ('scheduled', 'completed', 'cancelled', 'no_show', 'needs_reschedule'));
  end if;
end;
$$;

-- The server owns the invite and confirmation bookkeeping. A browser can set
-- confirmed_at (a tutor's Confirm button), and then it is stamped now() and
-- confirmed_by is the caller, whatever was sent. auth.uid() is null for the
-- Edge Functions' secret key, which may write all of it.
--
-- A session that moves, or changes tutor, is a different appointment: the
-- confirmation, the links already mailed and the RSVPs no longer apply. A
-- session that was waiting to be rescheduled and has now been moved is
-- scheduled again.
create or replace function public.sessions_invite_fields()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  client boolean := auth.uid() is not null;
begin
  if tg_op = 'INSERT' then
    new.ics_uid := coalesce(nullif(btrim(new.ics_uid), ''), new.id::text || '@peerprepacademy.com');
    if new.meeting_link is null and coalesce(btrim(new.location), '') = '' then
      select default_meeting_link into new.meeting_link from public.profiles where id = new.tutor_id;
    end if;
    if client then
      new.confirmation_token := null; new.confirm_requested_at := null; new.escalated_at := null;
      new.confirmed_notified_at := null; new.invite_sent_at := null;
      new.confirmed_at := null; new.confirmed_by := null;
    end if;
    return new;
  end if;

  new.ics_uid := old.ics_uid;
  if client then
    new.confirmation_token := old.confirmation_token;
    new.confirm_requested_at := old.confirm_requested_at;
    new.escalated_at := old.escalated_at;
    new.confirmed_notified_at := old.confirmed_notified_at;
    new.invite_sent_at := old.invite_sent_at;
    if new.confirmed_at is distinct from old.confirmed_at then
      if new.confirmed_at is null then
        new.confirmed_by := null;
      else
        new.confirmed_at := now();
        new.confirmed_by := auth.uid();
      end if;
    else
      new.confirmed_by := old.confirmed_by;
    end if;
  end if;

  if new.starts_at is distinct from old.starts_at or new.ends_at is distinct from old.ends_at
     or new.tutor_id is distinct from old.tutor_id then
    new.confirmed_at := null; new.confirmed_by := null; new.confirmation_token := null;
    new.confirm_requested_at := null; new.escalated_at := null; new.confirmed_notified_at := null;
    if old.status = 'needs_reschedule' and new.status = 'needs_reschedule' then
      new.status := 'scheduled';
    end if;
    delete from public.session_rsvps where session_id = new.id;
  end if;
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- session_invites
-- ---------------------------------------------------------------------------

-- ics_uid is the calendar event's UID. A tutee's invite and a solo session's
-- tutor invite use the row's sessions.ics_uid; a group's tutor gets one event
-- for the whole occurrence, 'grp-<group_id>@peerprepacademy.com', rather than
-- one per tutee. session_id has no foreign key on purpose: a deleted session
-- still needs its CANCEL sent, and the record of having sent it.
create table if not exists public.session_invites (
  id           uuid primary key default gen_random_uuid(),
  ics_uid      text not null,
  recipient_id uuid not null references public.profiles (id) on delete cascade,
  session_id   uuid,
  sequence     integer not null default 0,
  method       text check (method in ('REQUEST', 'CANCEL')),
  content_hash text,
  status       text not null default 'pending' check (status in ('pending', 'sent', 'failed', 'skipped')),
  error        text,
  attempts     integer not null default 0,
  sent_at      timestamptz,
  sent_to      text,
  provider_id  text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (ics_uid, recipient_id)
);

create index if not exists session_invites_session_idx on public.session_invites (session_id);
create index if not exists session_invites_retry_idx on public.session_invites (updated_at) where status = 'failed';

drop trigger if exists session_invites_touch on public.session_invites;
create trigger session_invites_touch
  before update on public.session_invites
  for each row execute function public.touch_updated_at();

alter table public.session_invites enable row level security;
revoke all on public.session_invites from anon;

drop policy if exists session_invites_admin_select on public.session_invites;
create policy session_invites_admin_select on public.session_invites for select to authenticated
using (public.get_my_role() = 'admin');

drop policy if exists session_invites_active_only on public.session_invites;
create policy session_invites_active_only on public.session_invites as restrictive for all to authenticated
using ((select public.am_active())) with check ((select public.am_active()));

revoke insert, update, delete on public.session_invites from authenticated;
grant select on public.session_invites to authenticated;

-- ---------------------------------------------------------------------------
-- session_rsvps
-- ---------------------------------------------------------------------------

create table if not exists public.session_rsvps (
  session_id   uuid not null references public.sessions (id) on delete cascade,
  profile_id   uuid not null references public.profiles (id) on delete cascade,
  status       text not null check (status in ('ACCEPTED', 'DECLINED', 'TENTATIVE')),
  responded_at timestamptz not null default now(),
  primary key (session_id, profile_id)
);

create index if not exists session_rsvps_profile_idx on public.session_rsvps (profile_id);

-- Whether the caller teaches this session. SECURITY DEFINER so the policy
-- below does not run sessions' own policies from inside another table's.
create or replace function public.is_my_session_as_tutor(p_session uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.sessions where id = p_session and tutor_id = auth.uid());
$$;

revoke execute on function public.is_my_session_as_tutor(uuid) from public, anon;
grant execute on function public.is_my_session_as_tutor(uuid) to authenticated;

alter table public.session_rsvps enable row level security;
revoke all on public.session_rsvps from anon;

-- A tutee sees their own reply; a tutor sees every reply to sessions they
-- teach; admins see all. Only inbound-rsvp writes.
drop policy if exists session_rsvps_select on public.session_rsvps;
create policy session_rsvps_select on public.session_rsvps for select to authenticated
using (
  public.get_my_role() = 'admin'
  or profile_id = auth.uid()
  or (public.get_my_role() = 'tutor' and public.is_my_session_as_tutor(session_id))
);

drop policy if exists session_rsvps_active_only on public.session_rsvps;
create policy session_rsvps_active_only on public.session_rsvps as restrictive for all to authenticated
using ((select public.am_active())) with check ((select public.am_active()));

revoke insert, update, delete on public.session_rsvps from authenticated;
grant select on public.session_rsvps to authenticated;

-- Created after session_rsvps, which it clears.
drop trigger if exists sessions_invite_fields on public.sessions;
create trigger sessions_invite_fields
  before insert or update on public.sessions
  for each row execute function public.sessions_invite_fields();

-- ---------------------------------------------------------------------------
-- Settings
-- ---------------------------------------------------------------------------

-- invites_since: sessions created before this migration never had an invite,
-- and the retry sweep in send-reminders leaves them alone rather than mailing
-- every booked session at once. "Resend invite" on the Reliability tab sends
-- one for an older session.
insert into public.reminder_settings (key, value) values
  ('confirm_lead_hours', '24'::jsonb),
  ('escalate_after_hours', '20'::jsonb),
  ('tutor_reminder_hours', '[24, 3]'::jsonb),
  ('invites_since', to_jsonb(now()))
on conflict (key) do nothing;

-- Tutors read the schedule (the "needs confirmation" list uses the lead time);
-- admins change it. last_run and invites_since stay the server's.
drop policy if exists reminder_settings_read_schedule on public.reminder_settings;
create policy reminder_settings_read_schedule on public.reminder_settings for select to authenticated
using (key in ('confirm_lead_hours', 'escalate_after_hours', 'tutor_reminder_hours'));

drop policy if exists reminder_settings_admin_write on public.reminder_settings;
create policy reminder_settings_admin_write on public.reminder_settings for update to authenticated
using (public.get_my_role() = 'admin' and key in ('confirm_lead_hours', 'escalate_after_hours', 'tutor_reminder_hours'))
with check (public.get_my_role() = 'admin' and key in ('confirm_lead_hours', 'escalate_after_hours', 'tutor_reminder_hours'));

grant update (value, updated_at) on public.reminder_settings to authenticated;

create or replace function public.valid_reminder_setting()
returns trigger
language plpgsql
as $$
begin
  if new.key in ('confirm_lead_hours', 'escalate_after_hours') then
    if jsonb_typeof(new.value) <> 'number' or (new.value #>> '{}')::numeric not between 1 and 168 then
      raise exception '% must be a number of hours from 1 to 168', new.key using errcode = '22023';
    end if;
  elsif new.key = 'tutor_reminder_hours' then
    if jsonb_typeof(new.value) <> 'array' or jsonb_array_length(new.value) not between 1 and 4
       or exists (select 1 from jsonb_array_elements(new.value) e
                   where jsonb_typeof(e) <> 'number' or (e #>> '{}')::numeric not between 0.25 and 168) then
      raise exception 'tutor_reminder_hours must be one to four numbers of hours from 0.25 to 168' using errcode = '22023';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists reminder_settings_valid on public.reminder_settings;
create trigger reminder_settings_valid
  before insert or update on public.reminder_settings
  for each row execute function public.valid_reminder_setting();

-- ---------------------------------------------------------------------------
-- session_reminders: kinds
-- ---------------------------------------------------------------------------

-- kind 'reminder'        a tutee's reminder at their own reminder_lead_min
--                        (lead_min 0: the lead lives in scheduled_for)
--      'tutor_reminder'  a tutor's plain reminder, lead_min hours * 60
--      'confirm'         the tutor's "please confirm" request, lead_min the
--                        confirm lead in minutes
alter table public.session_reminders add column if not exists kind text not null default 'reminder';
alter table public.session_reminders add column if not exists lead_min integer not null default 0;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'session_reminders_kind_ok') then
    alter table public.session_reminders add constraint session_reminders_kind_ok
      check (kind in ('reminder', 'tutor_reminder', 'confirm'));
  end if;
end;
$$;

alter table public.session_reminders drop constraint if exists session_reminders_session_id_recipient_id_channel_key;
create unique index if not exists session_reminders_slot_uniq
  on public.session_reminders (session_id, recipient_id, channel, kind, lead_min);

-- A tutor's reminders used to follow their own reminder_lead_min. The ones
-- still queued would arrive on top of the new schedule.
update public.session_reminders r
   set status = 'skipped', error = 'Replaced by the tutor reminder schedule', claimed_at = null
  from public.sessions s
 where s.id = r.session_id and r.recipient_id = s.tutor_id
   and r.kind = 'reminder' and r.status in ('pending', 'failed');

-- ---------------------------------------------------------------------------
-- Keeping queued reminders in step with their session (013, revised)
-- ---------------------------------------------------------------------------

create or replace function public.sessions_reminders_sync()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  other uuid;
begin
  if new.status <> 'scheduled' and old.status = 'scheduled' then
    if new.group_id is not null then
      select id into other
        from public.sessions
       where group_id = new.group_id and id <> new.id and status = 'scheduled'
       order by id
       limit 1;
      if other is not null then
        update public.session_reminders
           set session_id = other
         where session_id = new.id and recipient_id = new.tutor_id;
      end if;
    end if;
    update public.session_reminders
       set status = 'skipped',
           error = case new.status when 'cancelled' then 'Session cancelled'
                                   when 'completed' then 'Session marked completed'
                                   when 'needs_reschedule' then 'Session waiting to be rescheduled'
                                   else 'Session marked no-show' end,
           claimed_at = null
     where session_id = new.id and status in ('pending', 'failed');
  elsif new.status = 'scheduled' and old.status <> 'scheduled' and new.starts_at > now() then
    update public.session_reminders
       set status = 'pending', error = null, attempts = 0, claimed_at = null
     where session_id = new.id and status = 'skipped' and error like 'Session %';
  end if;

  if new.starts_at is distinct from old.starts_at and new.status = 'scheduled' and new.starts_at > now() then
    update public.session_reminders r
       set scheduled_for = new.starts_at - (r.session_starts_at - r.scheduled_for),
           session_starts_at = new.starts_at,
           status = 'pending', sent_at = null, error = null, attempts = 0, claimed_at = null, provider_id = null
     where r.session_id = new.id;
  end if;
  return null;
end;
$$;

-- ---------------------------------------------------------------------------
-- reminders_sync (013, revised): the tutor schedule
-- ---------------------------------------------------------------------------

-- Tutees: one reminder at their own lead, as before. Tutors, once per
-- occurrence: the confirmation request at confirm_lead_hours while the
-- session is unconfirmed, and a plain reminder at every other entry of
-- tutor_reminder_hours, confirmed or not. With the defaults that is 24 hours
-- (confirm) and 3 hours (reminder).
create or replace function public.reminders_sync(p_now timestamptz default now())
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  queued integer;
  confirm_min integer;
  tutor_mins integer[];
  horizon interval;
begin
  select coalesce(round((select (value #>> '{}')::numeric from public.reminder_settings where key = 'confirm_lead_hours') * 60), 1440)
    into confirm_min;
  select coalesce(array_agg(distinct round((e #>> '{}')::numeric * 60)::integer), array[1440, 180])
    into tutor_mins
    from jsonb_array_elements(coalesce((select value from public.reminder_settings where key = 'tutor_reminder_hours'), '[24, 3]'::jsonb)) e;
  tutor_mins := array(select m from unnest(tutor_mins) m where m <> confirm_min);
  horizon := make_interval(mins => greatest(2880, confirm_min, coalesce((select max(m) from unnest(tutor_mins) m), 0)) + 60);

  update public.session_reminders
     set status = 'skipped', error = 'Session started before the reminder went out', claimed_at = null
   where status in ('pending', 'failed') and session_starts_at <= p_now;

  -- A schedule an admin has since changed leaves no stray rows behind.
  update public.session_reminders
     set status = 'skipped', error = 'Reminder schedule changed', claimed_at = null
   where status = 'pending' and claimed_at is null
     and ((kind = 'confirm' and lead_min <> confirm_min)
       or (kind = 'tutor_reminder' and not (lead_min = any (tutor_mins))));

  with upcoming as (
    select s.*
      from public.sessions s
     where s.status = 'scheduled'
       and s.starts_at > p_now
       and s.starts_at <= p_now + horizon
  ), occ as (
    select distinct on (u.tutor_id, coalesce(u.group_id, u.id))
           u.id as session_id, u.tutor_id as recipient_id, u.starts_at, coalesce(u.group_id, u.id) as occ_key,
           bool_or(u.confirmed_at is not null) over (partition by coalesce(u.group_id, u.id)) as confirmed
      from upcoming u
     order by u.tutor_id, coalesce(u.group_id, u.id), u.id
  ), wanted as (
    select u.id as session_id, u.tutee_id as recipient_id, u.starts_at, coalesce(u.group_id, u.id) as occ_key,
           'reminder'::text as kind, 0 as lead_min,
           u.starts_at - make_interval(mins => coalesce(np.reminder_lead_min, 60)) as scheduled_for,
           coalesce(np.reminder_sms, false) as sms_on
      from upcoming u
      left join public.notification_prefs np on np.profile_id = u.tutee_id
    union all
    select o.session_id, o.recipient_id, o.starts_at, o.occ_key, 'tutor_reminder', m,
           o.starts_at - make_interval(mins => m), coalesce(np.reminder_sms, false)
      from occ o
     cross join unnest(tutor_mins) m
      left join public.notification_prefs np on np.profile_id = o.recipient_id
    union all
    select o.session_id, o.recipient_id, o.starts_at, o.occ_key, 'confirm', confirm_min,
           o.starts_at - make_interval(mins => confirm_min), false
      from occ o
     where not o.confirmed
  ), rows_in as (
    select w.*, c.channel
      from wanted w
      join public.profiles p on p.id = w.recipient_id and p.active
     cross join lateral (
       select 'email'::text as channel
       union all
       select 'sms' where w.sms_on and w.kind <> 'confirm'
     ) c
  )
  insert into public.session_reminders (session_id, recipient_id, channel, kind, lead_min, scheduled_for, session_starts_at, status)
  select r.session_id, r.recipient_id, r.channel, r.kind, r.lead_min, r.scheduled_for, r.starts_at, 'pending'
    from rows_in r
   where not exists (
     select 1
       from public.session_reminders x
       join public.sessions s2 on s2.id = x.session_id
      where x.recipient_id = r.recipient_id
        and x.channel = r.channel
        and x.kind = r.kind
        and x.lead_min = r.lead_min
        and x.session_id <> r.session_id
        and coalesce(s2.group_id, s2.id) = r.occ_key
   )
  on conflict (session_id, recipient_id, channel, kind, lead_min) do update
     set scheduled_for = excluded.scheduled_for
   where public.session_reminders.status = 'pending'
     and public.session_reminders.claimed_at is null
     and public.session_reminders.scheduled_for is distinct from excluded.scheduled_for;
  get diagnostics queued = row_count;
  return queued;
end;
$$;

revoke execute on function public.reminders_sync(timestamptz) from public, anon, authenticated;
grant execute on function public.reminders_sync(timestamptz) to service_role;

-- ---------------------------------------------------------------------------
-- The webhook: changed sessions → send-session-invite
-- ---------------------------------------------------------------------------

-- Statement triggers rather than a dashboard Database Webhook (which is one
-- request per row): a 26-week series is one insert, and one request lets the
-- function pace its mail under Resend's rate limit. The body lists each row
-- with what it was before, which is what a moved tutor or a dissolved group
-- needs to cancel the old event.
--
-- Never fails the write: a missing secret or pg_net error is a warning, and
-- the send-reminders sweep retries anything left unsent.
create or replace function public.post_session_changes(p_op text, p_rows jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  base text;
  key text;
begin
  if p_rows is null or jsonb_array_length(p_rows) = 0 then return; end if;
  begin
    select decrypted_secret into base from vault.decrypted_secrets where name = 'project_url';
    select decrypted_secret into key from vault.decrypted_secrets where name = 'service_role_key';
    if base is null or key is null then
      raise warning 'send-session-invite not called: project_url / service_role_key missing from Vault';
      return;
    end if;
    perform net.http_post(
      url := base || '/functions/v1/send-session-invite',
      headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || key),
      body := jsonb_build_object('source', 'webhook', 'op', p_op, 'rows', p_rows),
      timeout_milliseconds := 120000
    );
  exception when others then
    raise warning 'send-session-invite not called: %', sqlerrm;
  end;
end;
$$;

revoke execute on function public.post_session_changes(text, jsonb) from public, anon, authenticated;

create or replace function public.sessions_webhook_insert()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.post_session_changes('insert',
    (select jsonb_agg(jsonb_build_object('id', n.id)) from new_rows n));
  return null;
end;
$$;

create or replace function public.sessions_webhook_update()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.post_session_changes('update', (
    select jsonb_agg(jsonb_build_object(
             'id', n.id,
             'old_tutor_id', o.tutor_id,
             'old_group_id', o.group_id,
             'confirmed', o.confirmed_at is null and n.confirmed_at is not null,
             'reschedule', n.status = 'needs_reschedule' and o.status is distinct from 'needs_reschedule'))
      from new_rows n
      join old_rows o on o.id = n.id
     where n.starts_at is distinct from o.starts_at
        or n.ends_at is distinct from o.ends_at
        or n.meeting_link is distinct from o.meeting_link
        or n.location is distinct from o.location
        or n.status is distinct from o.status
        or n.tutor_id is distinct from o.tutor_id
        or n.group_id is distinct from o.group_id
        or (o.confirmed_at is null and n.confirmed_at is not null)));
  return null;
end;
$$;

create or replace function public.sessions_webhook_delete()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.post_session_changes('delete', (
    select jsonb_agg(jsonb_build_object(
             'id', o.id, 'deleted', true, 'ics_uid', o.ics_uid,
             'old_tutor_id', o.tutor_id, 'old_group_id', o.group_id, 'tutee_id', o.tutee_id))
      from old_rows o));
  return null;
end;
$$;

-- Transition tables allow one event per trigger, hence three.
drop trigger if exists sessions_webhook_insert on public.sessions;
create trigger sessions_webhook_insert
  after insert on public.sessions
  referencing new table as new_rows
  for each statement execute function public.sessions_webhook_insert();

drop trigger if exists sessions_webhook_update on public.sessions;
create trigger sessions_webhook_update
  after update on public.sessions
  referencing old table as old_rows new table as new_rows
  for each statement execute function public.sessions_webhook_update();

drop trigger if exists sessions_webhook_delete on public.sessions;
create trigger sessions_webhook_delete
  after delete on public.sessions
  referencing old table as old_rows
  for each statement execute function public.sessions_webhook_delete();

-- ---------------------------------------------------------------------------
-- The retry sweep (send-reminders, every run)
-- ---------------------------------------------------------------------------

-- Upcoming sessions booked since this migration that have no invite record at
-- all: the webhook call was lost (pg_net down, function not yet deployed).
-- Ten minutes' grace so the sweep never races the webhook it is backing up.
create or replace function public.sessions_missing_invites(p_limit integer default 25)
returns setof uuid
language sql
stable
security definer
set search_path = public
as $$
  select s.id
    from public.sessions s
   where s.status = 'scheduled'
     and s.starts_at > now()
     and s.created_at >= coalesce((select (value #>> '{}')::timestamptz from public.reminder_settings where key = 'invites_since'), now())
     and s.created_at < now() - interval '10 minutes'
     and not exists (select 1 from public.session_invites i where i.ics_uid = s.ics_uid)
   order by s.starts_at
   limit p_limit;
$$;

revoke execute on function public.sessions_missing_invites(integer) from public, anon, authenticated;
grant execute on function public.sessions_missing_invites(integer) to service_role;

-- Peer Prep Academy — migration 020: record-only tutees.
--
-- Run once in the SQL editor, after 019_guest_bookings.sql and before
-- deploying the functions that go with it. Safe to re-run.
--
--   * profiles.record_only: a student kept for scheduling and billing only.
--     They have an auth user and a profile like any tutee, so sessions, logs,
--     links, rates and finance need nothing special, but the sign-in address
--     is synthetic (<slug>@tutees.peerprepacademy.com) and nothing is ever
--     sent to them. create-user sets it, update-user changes it.
--   * handle_new_user / profiles_make_prefs: a record-only account starts with
--     no contact email, in the same transaction that creates it.
--   * reminders_sync: never queues a reminder for one. The tutor's and the
--     parents' are queued as before.
--   * sessions_missing_invites: a session whose only missing invite is a
--     record-only tutee's is not missing one.

alter table public.profiles add column if not exists record_only boolean not null default false;

alter table public.profiles drop constraint if exists profiles_record_only_tutee;
alter table public.profiles add constraint profiles_record_only_tutee check (not record_only or role = 'tutee');

-- No grant: the column grant from 014 (display_name, default_meeting_link) is
-- still all a browser may write on profiles.

-- ---- new accounts ---------------------------------------------------------

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  meta_role text;
begin
  meta_role := nullif(new.raw_user_meta_data ->> 'role', '');
  if meta_role is null or meta_role not in ('admin', 'tutor', 'tutee', 'parent') then
    meta_role := 'tutee';
  end if;

  insert into public.profiles (id, username, display_name, email, role, record_only)
  values (
    new.id,
    nullif(new.raw_user_meta_data ->> 'username', ''),
    coalesce(
      nullif(new.raw_user_meta_data ->> 'display_name', ''),
      split_part(coalesce(new.email, ''), '@', 1)
    ),
    new.email,
    meta_role,
    meta_role = 'tutee' and coalesce(new.raw_user_meta_data ->> 'record_only', '') = 'true'
  )
  on conflict (id) do nothing;

  return new;
end;
$$;

-- A tutee's or parent's sign-in address is a real inbox the admin typed in, so
-- it is their verified contact email from the start. A record-only tutee's is
-- made up, so they have none.
create or replace function public.profiles_make_prefs()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.notification_prefs (profile_id, contact_email, contact_email_verified_at)
  values (
    new.id,
    case when new.role in ('tutee', 'parent') and not new.record_only then nullif(lower(btrim(new.email)), '') end,
    case when new.role in ('tutee', 'parent') and not new.record_only and nullif(btrim(new.email), '') is not null then now() end
  )
  on conflict (profile_id) do nothing;
  return new;
end;
$$;

-- ---- reminders ------------------------------------------------------------

-- As in 017, except that a record-only recipient is never queued.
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
    -- Each parent of the tutee, at the parent's own lead.
    select u.id, pt.parent_id, u.starts_at, coalesce(u.group_id, u.id),
           'reminder', 0,
           u.starts_at - make_interval(mins => coalesce(np.reminder_lead_min, 60)),
           coalesce(np.reminder_sms, false)
      from upcoming u
      join public.parent_tutees pt on pt.tutee_id = u.tutee_id
      left join public.notification_prefs np on np.profile_id = pt.parent_id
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
    -- One per person per occurrence: a parent of two tutees in one group
    -- session gets one reminder.
    select distinct on (w.recipient_id, w.occ_key, c.channel, w.kind, w.lead_min)
           w.*, c.channel
      from wanted w
      join public.profiles p on p.id = w.recipient_id and p.active and not p.record_only
     cross join lateral (
       select 'email'::text as channel
       union all
       select 'sms' where w.sms_on and w.kind <> 'confirm'
     ) c
     order by w.recipient_id, w.occ_key, c.channel, w.kind, w.lead_min, w.session_id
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

-- ---- the invite sweep -----------------------------------------------------

-- A row's own UID covers its tutee, their parents and (when solo) its tutor. In
-- a group the tutor's copy is under the grp- UID instead, so a record-only
-- tutee with no parents leaves the row's UID with nobody to invite: without the
-- case below the sweep would find that row again on every run, for ever, and
-- crowd out the sessions that do need one.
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
     and not exists (
       select 1 from public.session_invites i
        where i.ics_uid = case
          when s.group_id is not null
           and exists (select 1 from public.profiles p where p.id = s.tutee_id and p.record_only)
           and not exists (select 1 from public.parent_tutees pt where pt.tutee_id = s.tutee_id)
          then 'grp-' || s.group_id || '@peerprepacademy.com'
          else s.ics_uid end)
   order by s.starts_at
   limit p_limit;
$$;

revoke execute on function public.sessions_missing_invites(integer) from public, anon, authenticated;
grant execute on function public.sessions_missing_invites(integer) to service_role;

-- 017: the parent role.
--
-- A parent signs in like a tutee (email + PIN, a setup link from the admin)
-- and sees their children: sessions, RSVPs, assignment progress, the error
-- log count, and the parent-facing part of each session log. They write
-- nothing but their own name and notification preferences.
--
--   * parent_tutees links parents and tutees, many to many.
--   * session_logs.parent_visible: true from 2026-09-23 on. Older sheets were
--     written before tutors knew parents would read them, so they stay hidden
--     for good.
--   * parent_session_log_view, parent_people and parent_assignment_progress
--     are the only way a parent reads logs, names and scores. They run as
--     their owner, the same way problems_public and error_log_view do, and
--     filter to the caller's own children themselves. A parent has no policy
--     on session_logs, profiles (beyond their own row), student_profiles,
--     tutor_tutees, problems or any finance table.
--
-- Re-runnable.

-- ---- role ----------------------------------------------------------------

alter table public.profiles drop constraint if exists profiles_role_check;
alter table public.profiles add constraint profiles_role_check check (role in ('admin', 'tutor', 'tutee', 'parent'));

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

  insert into public.profiles (id, username, display_name, email, role)
  values (
    new.id,
    nullif(new.raw_user_meta_data ->> 'username', ''),
    coalesce(
      nullif(new.raw_user_meta_data ->> 'display_name', ''),
      split_part(coalesce(new.email, ''), '@', 1)
    ),
    new.email,
    meta_role
  )
  on conflict (id) do nothing;

  return new;
end;
$$;

-- A parent's sign-in address is a real inbox the admin typed in, so it is
-- their verified contact email from the start, as a tutee's is.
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
    case when new.role in ('tutee', 'parent') then nullif(lower(btrim(new.email)), '') end,
    case when new.role in ('tutee', 'parent') and nullif(btrim(new.email), '') is not null then now() end
  )
  on conflict (profile_id) do nothing;
  return new;
end;
$$;

-- ---- links ---------------------------------------------------------------

create table if not exists public.parent_tutees (
  parent_id  uuid not null references public.profiles (id) on delete cascade,
  tutee_id   uuid not null references public.profiles (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (parent_id, tutee_id)
);

create index if not exists parent_tutees_tutee_idx on public.parent_tutees (tutee_id);

-- Only a parent and a tutee can be linked.
create or replace function public.parent_tutees_check()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from public.profiles where id = new.parent_id and role = 'parent') then
    raise exception 'parent_id must be a parent account' using errcode = '23514';
  end if;
  if not exists (select 1 from public.profiles where id = new.tutee_id and role = 'tutee') then
    raise exception 'tutee_id must be a tutee account' using errcode = '23514';
  end if;
  return new;
end;
$$;

drop trigger if exists parent_tutees_check on public.parent_tutees;
create trigger parent_tutees_check before insert or update on public.parent_tutees
  for each row execute function public.parent_tutees_check();

alter table public.parent_tutees enable row level security;

drop policy if exists parent_tutees_select on public.parent_tutees;
create policy parent_tutees_select on public.parent_tutees
  for select to authenticated
  using (parent_id = auth.uid() or public.get_my_role() = 'admin');

drop policy if exists parent_tutees_admin_write on public.parent_tutees;
create policy parent_tutees_admin_write on public.parent_tutees
  for all to authenticated
  using (public.get_my_role() = 'admin')
  with check (public.get_my_role() = 'admin');

drop policy if exists parent_tutees_active_only on public.parent_tutees;
create policy parent_tutees_active_only on public.parent_tutees
  as restrictive for all to authenticated
  using (public.am_active())
  with check (public.am_active());

-- ---- helpers (SECURITY DEFINER, so policies that use them do not recurse) --

create or replace function public.is_my_kid(p_tutee uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.parent_tutees where parent_id = auth.uid() and tutee_id = p_tutee);
$$;

create or replace function public.is_my_kid_session(p_session uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
      from public.sessions s
      join public.parent_tutees pt on pt.tutee_id = s.tutee_id
     where s.id = p_session and pt.parent_id = auth.uid()
  );
$$;

create or replace function public.is_kid_module(p_module uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
      from public.assignments a
      join public.parent_tutees pt on pt.tutee_id = a.tutee_id
     where a.module_id = p_module and pt.parent_id = auth.uid()
  );
$$;

revoke execute on function public.is_my_kid(uuid) from public, anon;
revoke execute on function public.is_my_kid_session(uuid) from public, anon;
revoke execute on function public.is_kid_module(uuid) from public, anon;
grant execute on function public.is_my_kid(uuid) to authenticated;
grant execute on function public.is_my_kid_session(uuid) to authenticated;
grant execute on function public.is_kid_module(uuid) to authenticated;

-- ---- what a parent reads -----------------------------------------------

drop policy if exists assignments_parent_select on public.assignments;
create policy assignments_parent_select on public.assignments
  for select to authenticated
  using (public.get_my_role() = 'parent' and public.is_my_kid(tutee_id));

drop policy if exists submissions_parent_select on public.submissions;
create policy submissions_parent_select on public.submissions
  for select to authenticated
  using (public.get_my_role() = 'parent' and public.is_my_kid(tutee_id));

drop policy if exists error_log_parent_select on public.error_log_entries;
create policy error_log_parent_select on public.error_log_entries
  for select to authenticated
  using (public.get_my_role() = 'parent' and public.is_my_kid(tutee_id));

drop policy if exists sessions_parent_select on public.sessions;
create policy sessions_parent_select on public.sessions
  for select to authenticated
  using (public.get_my_role() = 'parent' and public.is_my_kid(tutee_id));

drop policy if exists session_rsvps_parent_select on public.session_rsvps;
create policy session_rsvps_parent_select on public.session_rsvps
  for select to authenticated
  using (public.get_my_role() = 'parent' and public.is_my_kid_session(session_id));

-- Titles only in practice: the progress screen reads modules for the names
-- of what was assigned. Problems stay closed; counts come from the view.
drop policy if exists modules_parent_select on public.modules;
create policy modules_parent_select on public.modules
  for select to authenticated
  using (public.get_my_role() = 'parent' and public.is_kid_module(id));

-- ---- what a parent writes ------------------------------------------------

-- Their own display_name (the column grant already limits authenticated to
-- display_name and default_meeting_link); the guard below keeps a parent off
-- the meeting link. notification_prefs already lets every owner write phone
-- and the reminder settings, and contact_email goes through
-- notification-prefs.
drop policy if exists profiles_update_own on public.profiles;
create policy profiles_update_own on public.profiles
  for update to authenticated
  using (id = auth.uid() and public.get_my_role() in ('tutor', 'parent'))
  with check (id = auth.uid() and role = public.get_my_role());

create or replace function public.profiles_parent_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if auth.uid() is not null and public.get_my_role() = 'parent'
     and new.default_meeting_link is distinct from old.default_meeting_link then
    raise exception 'Parents have no meeting link.' using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists profiles_parent_guard on public.profiles;
create trigger profiles_parent_guard before update on public.profiles
  for each row execute function public.profiles_parent_guard();

-- ---- session logs: the parent-visible part --------------------------------

alter table public.session_logs add column if not exists parent_visible boolean not null default false;

-- From 2026-09-23 a sheet is visible to parents; before it, never. Only an
-- admin may hide a later one by hand.
create or replace function public.session_logs_parent_visible()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  eligible boolean := new.session_date >= date '2026-09-23';
begin
  if not eligible then
    new.parent_visible := false;
  elsif tg_op = 'INSERT' then
    new.parent_visible := true;
  elsif old.session_date < date '2026-09-23' then
    -- Redated into the visible range.
    new.parent_visible := true;
  elsif auth.uid() is not null and public.get_my_role() <> 'admin' then
    new.parent_visible := old.parent_visible;
  end if;
  return new;
end;
$$;

drop trigger if exists session_logs_parent_visible on public.session_logs;
create trigger session_logs_parent_visible before insert or update on public.session_logs
  for each row execute function public.session_logs_parent_visible();

update public.session_logs
   set parent_visible = (session_date >= date '2026-09-23')
 where parent_visible is distinct from (session_date >= date '2026-09-23');

-- Owner view: parents have no policy on session_logs, so a security_invoker
-- view would return nothing. These six columns are all a parent ever sees.
drop view if exists public.parent_session_log_view;
create view public.parent_session_log_view as
  select l.id, l.tutee_id, l.tutor_name, l.session_date, l.parent_communication, l.progress_rating
    from public.session_logs l
   where (select public.am_active())
     and l.status = 'submitted'
     and l.parent_visible
     and l.session_date >= date '2026-09-23'
     and public.get_my_role() = 'parent'
     and public.is_my_kid(l.tutee_id);

revoke all on public.parent_session_log_view from anon;
grant select on public.parent_session_log_view to authenticated;

-- Names, and a kid's current tutor, for the people a parent's screens
-- mention. No address, username or link.
drop view if exists public.parent_people;
create view public.parent_people as
  select p.id, p.display_name, p.role, p.active,
         (select tt.tutor_id from public.tutor_tutees tt where tt.tutee_id = p.id) as tutor_id
    from public.profiles p
   where (select public.am_active())
     and public.get_my_role() = 'parent'
     and (
       public.is_my_kid(p.id)
       or exists (
         select 1 from public.parent_tutees pt
           join public.tutor_tutees tt on tt.tutee_id = pt.tutee_id
          where pt.parent_id = auth.uid() and tt.tutor_id = p.id)
       or exists (
         select 1 from public.parent_tutees pt
           join public.sessions s on s.tutee_id = pt.tutee_id
          where pt.parent_id = auth.uid() and s.tutor_id = p.id)
     );

revoke all on public.parent_people from anon;
grant select on public.parent_people to authenticated;

-- Per assignment: how many problems, how many answered and right, and when
-- the last answer came in. No problem text, answer or key.
drop view if exists public.parent_assignment_progress;
create view public.parent_assignment_progress as
  select a.id, a.tutee_id, a.module_id,
         coalesce(nullif(btrim(a.label), ''), m.title) as title,
         m.subject, a.due_date, a.created_at,
         pr.total, pr.answered, pr.correct, pr.last_activity
    from public.assignments a
    join public.modules m on m.id = a.module_id
   cross join lateral (
     select count(p.id)::integer as total,
            count(s.id)::integer as answered,
            (count(s.id) filter (where s.is_correct))::integer as correct,
            max(s.created_at) as last_activity
       from public.problems p
       left join public.submissions s on s.problem_id = p.id and s.tutee_id = a.tutee_id
      where p.module_id = a.module_id
        and (a.problem_ids is null or p.id = any (a.problem_ids))
   ) pr
   where (select public.am_active())
     and public.get_my_role() = 'parent'
     and public.is_my_kid(a.tutee_id);

revoke all on public.parent_assignment_progress from anon;
grant select on public.parent_assignment_progress to authenticated;

-- ---- reminders: parents get the tutee's -----------------------------------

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
      join public.profiles p on p.id = w.recipient_id and p.active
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

-- ---- delete dialog: a parent's links --------------------------------------

-- links now counts parent links too, so removing a parent or a tutee says
-- what goes with them.
create or replace function public.user_delete_counts(p_user uuid)
returns table (
  assignments bigint, assignments_made bigint, submissions bigint, error_log_entries bigint,
  session_logs_deleted bigint, session_logs_kept bigint, sessions bigint, links bigint,
  availability bigint, student_profile bigint
)
language sql
stable
security definer
set search_path = public
as $$
  select
    (select count(*) from public.assignments where tutee_id = p_user),
    (select count(*) from public.assignments where assigned_by = p_user and tutee_id <> p_user),
    (select count(*) from public.submissions where tutee_id = p_user),
    (select count(*) from public.error_log_entries where tutee_id = p_user),
    (select count(*) from public.session_logs where tutee_id = p_user),
    (select count(*) from public.session_logs where tutor_id = p_user and tutee_id <> p_user),
    (select count(*) from public.sessions where tutor_id = p_user or tutee_id = p_user),
    (select count(*) from public.tutor_tutees where tutor_id = p_user or tutee_id = p_user)
      + (select count(*) from public.parent_tutees where parent_id = p_user or tutee_id = p_user),
    (select count(*) from public.tutor_availability where tutor_id = p_user),
    (select count(*) from public.student_profiles where tutee_id = p_user)
  where public.get_my_role() = 'admin' and public.am_active();
$$;

-- ---- View as (016) on the new table ---------------------------------------

do $$
begin
  execute 'drop policy if exists parent_tutees_view_as_ro_i on public.parent_tutees';
  execute 'create policy parent_tutees_view_as_ro_i on public.parent_tutees as restrictive for insert to authenticated with check (not public.is_viewing_as())';
  execute 'drop policy if exists parent_tutees_view_as_ro_u on public.parent_tutees';
  execute 'create policy parent_tutees_view_as_ro_u on public.parent_tutees as restrictive for update to authenticated using (not public.is_viewing_as()) with check (not public.is_viewing_as())';
  execute 'drop policy if exists parent_tutees_view_as_ro_d on public.parent_tutees';
  execute 'create policy parent_tutees_view_as_ro_d on public.parent_tutees as restrictive for delete to authenticated using (not public.is_viewing_as())';
  execute 'drop trigger if exists zz_view_as_readonly on public.parent_tutees';
  execute 'create trigger zz_view_as_readonly before insert or update or delete on public.parent_tutees for each statement execute function public.view_as_readonly()';
end;
$$;

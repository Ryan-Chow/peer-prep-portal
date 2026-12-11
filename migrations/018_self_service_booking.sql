-- 018: self-service booking.
--
-- A tutee, or a parent for their child, asks for a session with the tutee's
-- tutor. The row goes in as status 'requested' and holds the slot (the
-- overlap constraint counts it). The tutor accepts (→ scheduled), proposes
-- another time (→ change_requested, which the booker accepts or declines), or
-- declines (→ cancelled). A request nobody answers within 48 hours, or one
-- whose time has passed, is cancelled with change_note 'expired' by
-- booking_expire(), which send-reminders runs every pass.
--
-- Nothing is sent while a session is requested: invites, reminders and
-- confirmations all key on 'scheduled'. The webhook posts status changes, and
-- send-session-invite emails the tutor (new request, proposal declined) and
-- the booker (proposal, declined, expired).
--
--   * sessions: statuses 'requested' and 'change_requested'; requested_by,
--     requested_at, awaiting_since, change_note, proposed_starts_at,
--     proposed_ends_at, mode, estimated_cents
--   * tutor_booking_settings, one row per tutor (defaults when missing)
--   * sessions_booking_guard: the only transitions a non-admin may make
--   * booking_options(): what the booking screen needs, without names
--   * booking_expire(): the expiry pass, server only
--
-- Re-runnable.

-- ---- sessions: statuses and columns ----------------------------------------

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'sessions_status_check' and pg_get_constraintdef(oid) like '%change_requested%'
  ) then
    alter table public.sessions drop constraint if exists sessions_status_check;
    alter table public.sessions add constraint sessions_status_check
      check (status in ('scheduled', 'completed', 'cancelled', 'no_show', 'needs_reschedule', 'requested', 'change_requested'));
  end if;
end;
$$;

alter table public.sessions add column if not exists requested_by       uuid references public.profiles(id) on delete set null;
alter table public.sessions add column if not exists requested_at       timestamptz;
alter table public.sessions add column if not exists awaiting_since     timestamptz;
alter table public.sessions add column if not exists change_note        text;
alter table public.sessions add column if not exists proposed_starts_at timestamptz;
alter table public.sessions add column if not exists proposed_ends_at   timestamptz;
alter table public.sessions add column if not exists mode               text not null default 'zoom';
alter table public.sessions add column if not exists estimated_cents    integer;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'sessions_mode_check') then
    alter table public.sessions add constraint sessions_mode_check check (mode in ('zoom', 'in_person'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'sessions_proposed_order') then
    alter table public.sessions add constraint sessions_proposed_order check (
      (proposed_starts_at is null and proposed_ends_at is null)
      or (proposed_ends_at > proposed_starts_at and proposed_ends_at - proposed_starts_at <= interval '12 hours'));
  end if;
end;
$$;

-- Sessions made before booking existed: in person when they have a place and
-- no link.
update public.sessions set mode = 'in_person'
 where mode = 'zoom' and meeting_link is null and coalesce(btrim(location), '') <> '';

create index if not exists sessions_requests_idx on public.sessions (tutor_id, status)
  where status in ('requested', 'change_requested');

-- ---- tutor_booking_settings ------------------------------------------------

create table if not exists public.tutor_booking_settings (
  tutor_id          uuid primary key references public.profiles(id) on delete cascade,
  bookable          boolean not null default true,
  min_notice_hours  integer not null default 24 check (min_notice_hours between 0 and 336),
  max_days_ahead    integer not null default 30 check (max_days_ahead between 1 and 180),
  allowed_durations integer[] not null default '{60,90}'
    check (cardinality(allowed_durations) between 1 and 8 and 15 <= all (allowed_durations) and 240 >= all (allowed_durations)),
  updated_at        timestamptz not null default now()
);

alter table public.tutor_booking_settings enable row level security;

drop policy if exists tutor_booking_settings_select on public.tutor_booking_settings;
create policy tutor_booking_settings_select on public.tutor_booking_settings for select to authenticated
  using (public.get_my_role() = 'admin' or tutor_id = auth.uid());
drop policy if exists tutor_booking_settings_admin_all on public.tutor_booking_settings;
create policy tutor_booking_settings_admin_all on public.tutor_booking_settings for all to authenticated
  using (public.get_my_role() = 'admin') with check (public.get_my_role() = 'admin');
drop policy if exists tutor_booking_settings_active_only on public.tutor_booking_settings;
create policy tutor_booking_settings_active_only on public.tutor_booking_settings as restrictive to authenticated
  using ((select public.am_active())) with check ((select public.am_active()));

drop trigger if exists tutor_booking_settings_touch on public.tutor_booking_settings;
create trigger tutor_booking_settings_touch before update on public.tutor_booking_settings
  for each row execute function public.touch_updated_at();

-- The settings in force for a tutor: their row, or the defaults.
create or replace function public.booking_settings(p_tutor uuid)
returns table (bookable boolean, min_notice_hours integer, max_days_ahead integer, allowed_durations integer[])
language sql stable security definer set search_path = public
as $$
  select coalesce(s.bookable, true), coalesce(s.min_notice_hours, 24), coalesce(s.max_days_ahead, 30),
         coalesce(s.allowed_durations, '{60,90}'::integer[])
    from (select 1) one
    left join public.tutor_booking_settings s on s.tutor_id = p_tutor;
$$;
revoke all on function public.booking_settings(uuid) from public, anon, authenticated;

-- ---- who may book for whom -------------------------------------------------

-- The caller is the tutee, or a parent of the tutee; the tutor is the tutee's
-- tutor; both accounts are active.
create or replace function public.can_book(p_tutor uuid, p_tutee uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select public.am_active()
     and ((public.get_my_role() = 'tutee' and p_tutee = auth.uid())
          or (public.get_my_role() = 'parent' and public.is_my_kid(p_tutee)))
     and exists (select 1 from public.tutor_tutees where tutor_id = p_tutor and tutee_id = p_tutee)
     and exists (select 1 from public.profiles where id = p_tutor and role = 'tutor' and active)
     and exists (select 1 from public.profiles where id = p_tutee and role = 'tutee' and active);
$$;
revoke all on function public.can_book(uuid, uuid) from public, anon;
grant execute on function public.can_book(uuid, uuid) to authenticated;

-- The tutee themselves, or one of their parents.
create or replace function public.is_my_family(p_tutee uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select (public.get_my_role() = 'tutee' and p_tutee = auth.uid())
      or (public.get_my_role() = 'parent' and public.is_my_kid(p_tutee));
$$;
revoke all on function public.is_my_family(uuid) from public, anon;
grant execute on function public.is_my_family(uuid) to authenticated;

drop policy if exists sessions_booker_insert on public.sessions;
create policy sessions_booker_insert on public.sessions for insert to authenticated
  with check (status = 'requested' and public.can_book(tutor_id, tutee_id));

drop policy if exists sessions_booker_update on public.sessions;
create policy sessions_booker_update on public.sessions for update to authenticated
  using (status in ('requested', 'change_requested') and public.is_my_family(tutee_id))
  with check (status in ('requested', 'change_requested', 'scheduled', 'cancelled') and public.is_my_family(tutee_id));

-- ---- price estimate --------------------------------------------------------

create or replace function public.booking_estimate(p_tutee uuid, p_starts timestamptz, p_ends timestamptz)
returns integer
language sql stable security definer set search_path = public
as $$
  select round(r * extract(epoch from (p_ends - p_starts)) / 3600.0)::integer
    from (select public.finance_rate('tutee', p_tutee, public.finance_local_date(p_starts)) r) x
   where r is not null;
$$;
revoke all on function public.booking_estimate(uuid, timestamptz, timestamptz) from public, anon, authenticated;

-- ---- the guard -------------------------------------------------------------

-- Runs before sessions_invite_fields (trigger names sort that way), so a
-- meeting link it fills in is the one the invite carries.
create or replace function public.sessions_booking_guard()
returns trigger
language plpgsql security definer set search_path = public
as $$
declare
  me      uuid := auth.uid();
  role    text := case when auth.uid() is null then null else public.get_my_role() end;
  free    boolean := auth.uid() is null or public.get_my_role() = 'admin';
  pending constant text[] := array['requested', 'change_requested'];
  cfg     record;
  mins    integer;
  target  text;
  note    text;
  p_start timestamptz;
  p_end   timestamptz;
  -- Milliseconds: the signed links carry this value as JSON, and a
  -- client library may drop the microseconds.
  stamp   timestamptz := date_trunc('milliseconds', now());
begin
  if tg_op = 'INSERT' then
    if new.status = any (pending) then
      if not free and role not in ('tutee', 'parent') then
        raise exception 'Only a tutee or a parent can request a session.' using errcode = '42501';
      end if;
      if not free then
        select * into cfg from public.booking_settings(new.tutor_id);
        mins := round(extract(epoch from (new.ends_at - new.starts_at)) / 60);
        if new.status <> 'requested' then
          raise exception 'A new booking starts as a request.' using errcode = '42501';
        end if;
        if not cfg.bookable then
          raise exception 'This tutor is not taking bookings right now.' using errcode = '22023';
        end if;
        if not (mins = any (cfg.allowed_durations)) then
          raise exception 'Sessions with this tutor are % minutes long.', array_to_string(cfg.allowed_durations, ' or ') using errcode = '22023';
        end if;
        if new.starts_at < now() + make_interval(hours => cfg.min_notice_hours) then
          raise exception 'Book at least % hours ahead.', cfg.min_notice_hours using errcode = '22023';
        end if;
        if new.starts_at > now() + make_interval(days => cfg.max_days_ahead) then
          raise exception 'Book no more than % days ahead.', cfg.max_days_ahead using errcode = '22023';
        end if;
        new.group_id := null; new.recurrence_id := null; new.repeat_weeks := null;
        new.proposed_starts_at := null; new.proposed_ends_at := null; new.change_note := null;
        new.notes := nullif(left(btrim(coalesce(new.notes, '')), 1000), '');
      end if;
      new.requested_by := coalesce(me, new.requested_by);
      new.requested_at := now();
      new.awaiting_since := stamp;
      if new.mode = 'in_person' then
        new.location := left(btrim(coalesce(new.location, '')), 200);
        if new.location = '' then
          raise exception 'Say where you would like to meet.' using errcode = '22023';
        end if;
      else
        new.mode := 'zoom';
        new.location := null;
      end if;
      -- The link goes on when the tutor accepts.
      new.meeting_link := null;
      new.estimated_cents := public.booking_estimate(new.tutee_id, new.starts_at, new.ends_at);
    else
      new.mode := case when new.meeting_link is null and coalesce(btrim(new.location), '') <> '' then 'in_person' else 'zoom' end;
      if not free then
        new.requested_by := null; new.requested_at := null; new.awaiting_since := null;
        new.proposed_starts_at := null; new.proposed_ends_at := null; new.estimated_cents := null;
      end if;
    end if;
    return new;
  end if;

  -- UPDATE
  if not (old.status = any (pending)) then
    if new.status = any (pending) and not free then
      raise exception 'A scheduled session cannot go back to being a request.' using errcode = '42501';
    end if;
    if not free then
      new.requested_by := old.requested_by; new.requested_at := old.requested_at;
      new.awaiting_since := old.awaiting_since; new.estimated_cents := old.estimated_cents;
      new.proposed_starts_at := old.proposed_starts_at; new.proposed_ends_at := old.proposed_ends_at;
    end if;
    if new.meeting_link is distinct from old.meeting_link or new.location is distinct from old.location then
      new.mode := case when new.meeting_link is null and coalesce(btrim(new.location), '') <> '' then 'in_person' else 'zoom' end;
    end if;
    return new;
  end if;

  -- old is requested or change_requested.
  target := new.status;
  note := nullif(left(btrim(coalesce(new.change_note, '')), 500), '');
  p_start := new.proposed_starts_at;
  p_end := new.proposed_ends_at;

  if not free then
    if role = 'tutor' then
      if not ((old.status = 'requested' and target in ('requested', 'scheduled', 'change_requested', 'cancelled'))
           or (old.status = 'change_requested' and target in ('change_requested', 'cancelled'))) then
        raise exception 'A tutor can accept, propose another time, or decline a request.' using errcode = '42501';
      end if;
    elsif role in ('tutee', 'parent') then
      if not ((old.status = 'requested' and target in ('requested', 'cancelled'))
           or (old.status = 'change_requested' and target in ('change_requested', 'scheduled', 'requested', 'cancelled'))) then
        raise exception 'You can cancel a request, or accept or decline a new time the tutor proposed.' using errcode = '42501';
      end if;
    else
      raise exception 'Not allowed.' using errcode = '42501';
    end if;
    -- Nothing else on the row moves.
    new := old;
    new.status := target;
  end if;

  if target = 'change_requested' then
    if p_start is null or p_end is null or p_end <= p_start or p_end - p_start > interval '12 hours' then
      raise exception 'Pick the new time to propose.' using errcode = '22023';
    end if;
    if p_start <= now() then
      raise exception 'The proposed time has already passed.' using errcode = '22023';
    end if;
    if p_start is distinct from old.proposed_starts_at or p_end is distinct from old.proposed_ends_at or old.status <> 'change_requested' then
      new.awaiting_since := stamp;
    end if;
    new.proposed_starts_at := p_start;
    new.proposed_ends_at := p_end;
    new.change_note := note;
  elsif target = 'requested' then
    -- Proposal turned down: back to the tutor, with a fresh 48 hours.
    if old.status = 'change_requested' then
      new.awaiting_since := stamp;
      new.change_note := note;
    end if;
    new.proposed_starts_at := null; new.proposed_ends_at := null;
  elsif target = 'scheduled' then
    if old.status = 'change_requested' and old.proposed_starts_at is not null
       and (not free or new.starts_at = old.starts_at) then
      new.starts_at := old.proposed_starts_at;
      new.ends_at := old.proposed_ends_at;
    end if;
    if not free and new.starts_at <= now() then
      raise exception 'That time has already passed.' using errcode = '22023';
    end if;
    new.proposed_starts_at := null; new.proposed_ends_at := null;
    new.awaiting_since := null;
    if not free then new.change_note := null; end if;
    if new.mode = 'zoom' and new.meeting_link is null then
      select default_meeting_link into new.meeting_link from public.profiles where id = new.tutor_id;
    end if;
    new.estimated_cents := coalesce(public.booking_estimate(new.tutee_id, new.starts_at, new.ends_at), old.estimated_cents);
  elsif target = 'cancelled' then
    new.awaiting_since := null;
    if not free or note is not null then new.change_note := note; end if;
  end if;
  return new;
end;
$$;

drop trigger if exists sessions_booking_guard on public.sessions;
create trigger sessions_booking_guard before insert or update on public.sessions
  for each row execute function public.sessions_booking_guard();

-- 014's trigger copies the tutor's default link onto a session saved with
-- neither a link nor a place. A request gets its link when accepted instead.
create or replace function public.sessions_invite_fields()
returns trigger
language plpgsql security definer set search_path = public
as $$
declare
  client boolean := auth.uid() is not null;
begin
  if tg_op = 'INSERT' then
    new.ics_uid := coalesce(nullif(btrim(new.ics_uid), ''), new.id::text || '@peerprepacademy.com');
    if new.meeting_link is null and coalesce(btrim(new.location), '') = ''
       and new.status not in ('requested', 'change_requested') then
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

-- 009's trigger kept created_by from changing on update, which also undid
-- its ON DELETE SET NULL. Deleting a parent who booked a session for their
-- child failed on that. A null is now let through.
create or replace function public.sessions_pin_author()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'INSERT' then
    new.created_by := coalesce(auth.uid(), new.created_by);
  else
    new.created_by := case when new.created_by is null then null else old.created_by end;
    new.created_at := old.created_at;
  end if;
  return new;
end;
$$;

-- ---- webhook payloads carry the status change ------------------------------

create or replace function public.sessions_webhook_insert()
returns trigger
language plpgsql security definer set search_path = public
as $$
begin
  perform public.post_session_changes('insert',
    (select jsonb_agg(jsonb_build_object('id', n.id, 'status', n.status)) from new_rows n));
  return null;
end;
$$;

create or replace function public.sessions_webhook_update()
returns trigger
language plpgsql security definer set search_path = public
as $$
begin
  perform public.post_session_changes('update', (
    select jsonb_agg(jsonb_build_object(
             'id', n.id,
             'old_tutor_id', o.tutor_id,
             'old_group_id', o.group_id,
             'old_status', o.status,
             'status', n.status,
             'by', auth.uid(),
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
        or n.proposed_starts_at is distinct from o.proposed_starts_at
        or (o.confirmed_at is null and n.confirmed_at is not null)));
  return null;
end;
$$;

-- ---- what the booking screen reads -----------------------------------------

-- For one tutee: their tutor's settings, weekly availability and busy times
-- (the tutor's sessions and the tutee's own, as bare ranges), and the hourly
-- rate in force today. Null when the caller may not book for that tutee.
create or replace function public.booking_options(p_tutee uuid)
returns jsonb
language plpgsql stable security definer set search_path = public
as $$
declare
  t uuid;
  cfg record;
  out jsonb := '[]'::jsonb;
begin
  for t in select tutor_id from public.tutor_tutees where tutee_id = p_tutee loop
    if not public.can_book(t, p_tutee) then continue; end if;
    select * into cfg from public.booking_settings(t);
    out := out || jsonb_build_array(jsonb_build_object(
      'tutor_id', t,
      'name', (select coalesce(display_name, username) from public.profiles where id = t),
      'bookable', cfg.bookable,
      'min_notice_hours', cfg.min_notice_hours,
      'max_days_ahead', cfg.max_days_ahead,
      'allowed_durations', to_jsonb(cfg.allowed_durations),
      'availability', coalesce((select jsonb_agg(jsonb_build_object('weekday', weekday, 'start', to_char(start_time, 'HH24:MI'), 'end', to_char(end_time, 'HH24:MI'))
                                   order by weekday, start_time)
                                  from public.tutor_availability where tutor_id = t), '[]'::jsonb),
      'busy', coalesce((select jsonb_agg(jsonb_build_object('s', starts_at, 'e', ends_at) order by starts_at)
                          from public.sessions
                         where (tutor_id = t or tutee_id = p_tutee)
                           and status not in ('cancelled')
                           and ends_at > now()
                           and starts_at < now() + make_interval(days => cfg.max_days_ahead + 1)), '[]'::jsonb)));
  end loop;
  if jsonb_array_length(out) = 0 then return null; end if;
  return jsonb_build_object(
    'tutors', out,
    'hourly_cents', public.finance_rate('tutee', p_tutee, public.finance_local_date(now())));
end;
$$;
revoke all on function public.booking_options(uuid) from public, anon;
grant execute on function public.booking_options(uuid) to authenticated;

-- ---- expiry ----------------------------------------------------------------

-- send-reminders calls this every pass. The status change reaches
-- send-session-invite through the webhook, which emails the booker.
create or replace function public.booking_expire(p_now timestamptz default now())
returns integer
language plpgsql security definer set search_path = public
as $$
declare
  n integer;
begin
  update public.sessions
     set status = 'cancelled', change_note = 'expired'
   where (status = 'requested'
          and (coalesce(awaiting_since, requested_at, created_at) <= p_now - interval '48 hours' or starts_at <= p_now))
      or (status = 'change_requested'
          and (coalesce(awaiting_since, requested_at, created_at) <= p_now - interval '48 hours'
               or coalesce(proposed_starts_at, starts_at) <= p_now));
  get diagnostics n = row_count;
  return n;
end;
$$;
revoke all on function public.booking_expire(timestamptz) from public, anon, authenticated;

-- ---- View as (016) on the new table ---------------------------------------

do $$
begin
  execute 'drop policy if exists tutor_booking_settings_view_as_ro_i on public.tutor_booking_settings';
  execute 'create policy tutor_booking_settings_view_as_ro_i on public.tutor_booking_settings as restrictive for insert to authenticated with check (not public.is_viewing_as())';
  execute 'drop policy if exists tutor_booking_settings_view_as_ro_u on public.tutor_booking_settings';
  execute 'create policy tutor_booking_settings_view_as_ro_u on public.tutor_booking_settings as restrictive for update to authenticated using (not public.is_viewing_as()) with check (not public.is_viewing_as())';
  execute 'drop policy if exists tutor_booking_settings_view_as_ro_d on public.tutor_booking_settings';
  execute 'create policy tutor_booking_settings_view_as_ro_d on public.tutor_booking_settings as restrictive for delete to authenticated using (not public.is_viewing_as())';
  execute 'drop trigger if exists zz_view_as_readonly on public.tutor_booking_settings';
  execute 'create trigger zz_view_as_readonly before insert or update or delete on public.tutor_booking_settings for each statement execute function public.view_as_readonly()';
end;
$$;

-- 019: public drop-in booking (guest sessions).
--
-- A guest with no account asks for a session from the public Book page. The
-- guest-book Edge Function checks the slot and inserts a guest_bookings row
-- (status 'requested'), emails the guest and every tutor who could take it.
-- The first tutor to claim it wins (guest_claim(), 'matched'), and the guest
-- gets a payment link valid for 24 hours. Stripe's webhook calls
-- guest_mark_paid(), which creates a real session with no tutee
-- (tutee_id null, guest_booking_id set), prices it in session_finance and
-- records the income in the ledger. A refund goes through
-- guest_mark_refunded(). guest_expire(), run by every send-reminders pass,
-- expires requests nobody claimed and releases claims nobody paid for.
--
-- Guests never touch the database: no anon grant, no anon policy. Their links
-- carry guest_bookings.token and every action goes through a function.
--
--   * dropin_settings (one row): price per 30 minutes, hours, lead, windows
--   * profiles.bio, for the "You're matched" email
--   * guest_bookings, booking_claims, stripe_events
--   * sessions.tutee_id nullable; guest_booking_id, guest_label
--   * session_logs.tutee_id nullable, for a guest session's sheet
--   * session_finance.guest_label
--   * dropin_requests: what a tutor may see (no guest contact details)
--
-- Re-runnable.

-- ---- settings --------------------------------------------------------------

create table if not exists public.dropin_settings (
  id boolean primary key default true check (id),
  price_cents integer not null default 2999 check (price_cents between 100 and 100000),
  open_min integer not null default 540 check (open_min between 0 and 1410 and open_min % 30 = 0),
  close_min integer not null default 1260 check (close_min between 30 and 1440 and close_min % 30 = 0),
  min_lead_hours integer not null default 2 check (min_lead_hours between 0 and 168),
  max_days_ahead integer not null default 60 check (max_days_ahead between 1 and 365),
  payment_window_hours integer not null default 24 check (payment_window_hours between 1 and 168),
  refund_cutoff_hours integer not null default 2 check (refund_cutoff_hours between 0 and 168),
  max_open_per_email integer not null default 3 check (max_open_per_email between 1 and 20),
  timezone text not null default 'America/Los_Angeles',
  updated_at timestamptz not null default now(),
  check (close_min > open_min)
);
insert into public.dropin_settings (id) values (true) on conflict do nothing;

alter table public.dropin_settings enable row level security;
drop policy if exists dropin_settings_admin_all on public.dropin_settings;
create policy dropin_settings_admin_all on public.dropin_settings for all to authenticated
  using (public.get_my_role() = 'admin') with check (public.get_my_role() = 'admin');
drop policy if exists dropin_settings_active_only on public.dropin_settings;
create policy dropin_settings_active_only on public.dropin_settings as restrictive to authenticated
  using ((select public.am_active())) with check ((select public.am_active()));
drop trigger if exists dropin_settings_touch on public.dropin_settings;
create trigger dropin_settings_touch before update on public.dropin_settings
  for each row execute function public.touch_updated_at();

-- ---- tutor bio -------------------------------------------------------------

alter table public.profiles add column if not exists bio text;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'profiles_bio_len') then
    alter table public.profiles add constraint profiles_bio_len check (bio is null or length(bio) <= 600);
  end if;
end;
$$;

-- ---- bookings ----------------------------------------------------------------

create table if not exists public.guest_bookings (
  id uuid primary key default gen_random_uuid(),
  token text not null unique default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
  guest_email text not null check (guest_email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' and length(guest_email) <= 254),
  guest_name text not null check (length(btrim(guest_name)) between 1 and 100),
  student_name text check (student_name is null or length(student_name) <= 60),
  subject text not null check (subject in ('SAT Math', 'SAT Reading & Writing', 'Algebra 1', 'Geometry', 'Algebra 2', 'Precalc', 'Calculus', 'Physics', 'Other')),
  notes text check (notes is null or length(notes) <= 2000),
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  slots integer not null check (slots between 1 and 4),
  price_cents integer not null check (price_cents >= 0),
  status text not null default 'requested'
    check (status in ('requested', 'matched', 'paid', 'scheduled', 'completed', 'cancelled', 'expired')),
  tutor_id uuid references public.profiles(id) on delete set null,
  session_id uuid,
  stripe_checkout_id text,
  stripe_payment_intent text,
  paid_at timestamptz,
  matched_at timestamptz,
  claim_expires_at timestamptz,
  created_at timestamptz not null default now(),
  -- Not in the brief, kept for the flows around it.
  updated_at timestamptz not null default now(),
  ip_hash text,
  cancelled_at timestamptz,
  cancel_reason text,
  refunded_at timestamptz,
  refund_cents integer,
  stripe_refund_id text,
  guest_reminded_at timestamptz,
  released_count integer not null default 0,
  check (ends_at - starts_at = make_interval(mins => slots * 30))
);
create index if not exists guest_bookings_status_starts_idx on public.guest_bookings (status, starts_at);
create index if not exists guest_bookings_email_idx on public.guest_bookings (lower(guest_email));
create index if not exists guest_bookings_pi_idx on public.guest_bookings (stripe_payment_intent) where stripe_payment_intent is not null;

alter table public.guest_bookings enable row level security;
revoke all on public.guest_bookings from anon;
drop policy if exists guest_bookings_admin_all on public.guest_bookings;
create policy guest_bookings_admin_all on public.guest_bookings for all to authenticated
  using (public.get_my_role() = 'admin') with check (public.get_my_role() = 'admin');
drop policy if exists guest_bookings_active_only on public.guest_bookings;
create policy guest_bookings_active_only on public.guest_bookings as restrictive to authenticated
  using ((select public.am_active())) with check ((select public.am_active()));
drop trigger if exists guest_bookings_touch on public.guest_bookings;
create trigger guest_bookings_touch before update on public.guest_bookings
  for each row execute function public.touch_updated_at();

create table if not exists public.booking_claims (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references public.guest_bookings(id) on delete cascade,
  tutor_id uuid references public.profiles(id) on delete set null,
  action text not null check (action in ('claimed', 'declined', 'assigned', 'released')),
  created_at timestamptz not null default now()
);
create index if not exists booking_claims_booking_idx on public.booking_claims (booking_id, created_at);

alter table public.booking_claims enable row level security;
revoke all on public.booking_claims from anon;
drop policy if exists booking_claims_admin_all on public.booking_claims;
create policy booking_claims_admin_all on public.booking_claims for all to authenticated
  using (public.get_my_role() = 'admin') with check (public.get_my_role() = 'admin');
drop policy if exists booking_claims_active_only on public.booking_claims;
create policy booking_claims_active_only on public.booking_claims as restrictive to authenticated
  using ((select public.am_active())) with check ((select public.am_active()));

-- Stripe retries a webhook until it gets a 2xx; the event id makes a retry a
-- no-op.
create table if not exists public.stripe_events (
  id text primary key,
  type text not null,
  booking_id uuid,
  created_at timestamptz not null default now()
);
alter table public.stripe_events enable row level security;
revoke all on public.stripe_events from anon;
drop policy if exists stripe_events_admin_read on public.stripe_events;
create policy stripe_events_admin_read on public.stripe_events for select to authenticated
  using (public.get_my_role() = 'admin');
drop policy if exists stripe_events_active_only on public.stripe_events;
create policy stripe_events_active_only on public.stripe_events as restrictive to authenticated
  using ((select public.am_active())) with check ((select public.am_active()));

-- ---- sessions without a tutee ------------------------------------------------

alter table public.sessions alter column tutee_id drop not null;
alter table public.sessions add column if not exists guest_booking_id uuid;
alter table public.sessions add column if not exists guest_label text;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'sessions_guest_booking_id_fkey') then
    alter table public.sessions add constraint sessions_guest_booking_id_fkey
      foreign key (guest_booking_id) references public.guest_bookings(id);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'sessions_who') then
    alter table public.sessions add constraint sessions_who check (tutee_id is not null or guest_booking_id is not null);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'guest_bookings_session_id_fkey') then
    alter table public.guest_bookings add constraint guest_bookings_session_id_fkey
      foreign key (session_id) references public.sessions(id) on delete set null;
  end if;
end;
$$;
create unique index if not exists sessions_guest_booking_uniq on public.sessions (guest_booking_id) where guest_booking_id is not null;

create or replace function public.is_my_guest_session(p_session uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1 from public.sessions s
     where s.id = p_session and s.tutor_id = auth.uid() and s.guest_booking_id is not null
  );
$$;
revoke all on function public.is_my_guest_session(uuid) from public, anon;
grant execute on function public.is_my_guest_session(uuid) to authenticated;

-- A tutor marks their drop-in completed or no-show, confirms it, fixes the
-- link, and writes notes, as with any session. Nothing else.
drop policy if exists sessions_tutor_guest_update on public.sessions;
create policy sessions_tutor_guest_update on public.sessions for update to authenticated
  using (public.get_my_role() = 'tutor' and tutor_id = auth.uid() and guest_booking_id is not null)
  with check (public.get_my_role() = 'tutor' and tutor_id = auth.uid() and guest_booking_id is not null);

-- Only the server (guest_mark_paid) makes a guest session, and no client,
-- admin included, moves one or cancels it: the guest would not be told, and a
-- cancellation may owe a refund. Those go through the Drop-ins tab.
create or replace function public.sessions_guest_guard()
returns trigger
language plpgsql security definer set search_path = public
as $$
begin
  if auth.uid() is null then return new; end if;
  if tg_op = 'INSERT' then
    if new.guest_booking_id is not null or new.guest_label is not null then
      raise exception 'Drop-in sessions are created when the guest pays.' using errcode = '42501';
    end if;
    return new;
  end if;
  if old.guest_booking_id is null then
    if new.guest_booking_id is not null or new.guest_label is distinct from old.guest_label then
      raise exception 'Drop-in sessions are created when the guest pays.' using errcode = '42501';
    end if;
    return new;
  end if;
  if new.status = 'cancelled' and old.status <> 'cancelled' then
    raise exception 'Cancel a drop-in from Calendar → Drop-ins, so the guest is told (and refunded if it is early enough).' using errcode = '22023';
  end if;
  if new.status not in ('scheduled', 'completed', 'no_show', 'needs_reschedule') then
    raise exception 'A drop-in can only be scheduled, completed, a no-show or flagged for rescheduling.' using errcode = '22023';
  end if;
  if new.starts_at is distinct from old.starts_at or new.ends_at is distinct from old.ends_at
     or new.tutor_id is distinct from old.tutor_id then
    raise exception 'A drop-in''s time and tutor are fixed. Cancel it from Calendar → Drop-ins and the guest can book again.' using errcode = '22023';
  end if;
  new.guest_booking_id := old.guest_booking_id;
  new.guest_label := old.guest_label;
  new.tutee_id := old.tutee_id;
  new.group_id := old.group_id;
  new.recurrence_id := old.recurrence_id;
  new.repeat_weeks := old.repeat_weeks;
  return new;
end;
$$;
drop trigger if exists sessions_guest_guard on public.sessions;
create trigger sessions_guest_guard before insert or update on public.sessions
  for each row execute function public.sessions_guest_guard();

-- ---- logs for a guest session ------------------------------------------------

alter table public.session_logs alter column tutee_id drop not null;

drop policy if exists session_logs_tutor_guest_insert on public.session_logs;
create policy session_logs_tutor_guest_insert on public.session_logs for insert to authenticated
  with check (public.get_my_role() = 'tutor' and tutee_id is null and tutor_id = auth.uid()
              and public.is_my_guest_session(session_id));
drop policy if exists session_logs_tutor_guest_update on public.session_logs;
create policy session_logs_tutor_guest_update on public.session_logs for update to authenticated
  using (public.get_my_role() = 'tutor' and tutee_id is null and status = 'draft' and public.is_my_guest_session(session_id))
  with check (public.get_my_role() = 'tutor' and tutee_id is null and tutor_id = auth.uid()
              and status in ('draft', 'submitted') and public.is_my_guest_session(session_id));
drop policy if exists session_logs_tutor_guest_delete on public.session_logs;
create policy session_logs_tutor_guest_delete on public.session_logs for delete to authenticated
  using (public.get_my_role() = 'tutor' and tutee_id is null and status = 'draft' and public.is_my_guest_session(session_id));

-- ---- finance -------------------------------------------------------------------

alter table public.session_finance add column if not exists guest_label text;

-- A drop-in is priced when it is paid for (guest_mark_paid), not when it is
-- completed, so completing or reopening one leaves its record alone.
create or replace function public.sessions_finance_sync()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  d date;
  minutes integer;
  bill_rate integer;
  pay integer;
begin
  if tg_op <> 'DELETE' and new.guest_booking_id is null and new.status = 'completed'
     and (tg_op = 'INSERT' or old.status is distinct from 'completed') then
    d := public.finance_local_date(new.starts_at);
    minutes := round(extract(epoch from (new.ends_at - new.starts_at)) / 60);
    bill_rate := public.finance_rate('tutee', new.tutee_id, d);
    pay := public.finance_tutor_share(new.id);
    insert into public.session_finance
      (session_id, tutee_id, tutor_id, session_date, duration_min, billed_cents, paid_to_tutor_cents, rate_missing)
    values
      (new.id, new.tutee_id, new.tutor_id, d, minutes,
       coalesce(round(bill_rate * minutes / 60.0), 0), coalesce(pay, 0),
       bill_rate is null or pay is null)
    on conflict (session_id) do nothing;
  end if;

  if tg_op = 'UPDATE' and new.guest_booking_id is null and old.status = 'completed' and new.status <> 'completed' then
    delete from public.session_finance
    where session_id = new.id and payment_status = 'unpaid' and payout_status = 'owed';
  end if;

  if tg_op = 'DELETE' then
    perform public.finance_resplit_group(old.group_id);
  elsif tg_op = 'INSERT' then
    perform public.finance_resplit_group(new.group_id);
  elsif old.status is distinct from new.status or old.group_id is distinct from new.group_id then
    perform public.finance_resplit_group(new.group_id);
    if old.group_id is distinct from new.group_id then
      perform public.finance_resplit_group(old.group_id);
    end if;
  end if;
  return null;
end;
$$;

-- ---- what a tutor sees -------------------------------------------------------

-- Open requests (not ones this tutor passed on) and their own claims. Never
-- the guest's email or the price; the guest's name only once it is theirs.
create or replace view public.dropin_requests as
select b.id, b.status, b.subject, b.notes, b.student_name,
       case when b.tutor_id = auth.uid() or public.get_my_role() = 'admin' then b.guest_name end as guest_name,
       b.starts_at, b.ends_at, b.slots, b.tutor_id, b.matched_at, b.claim_expires_at, b.session_id, b.created_at
  from public.guest_bookings b
 where (select public.am_active())
   and (public.get_my_role() = 'admin'
     or (public.get_my_role() = 'tutor'
         and (b.tutor_id = auth.uid()
           or (b.status = 'requested' and b.starts_at > now()
               and not exists (select 1 from public.booking_claims c
                                where c.booking_id = b.id and c.tutor_id = auth.uid() and c.action = 'declined')))));
revoke all on public.dropin_requests from anon;
grant select on public.dropin_requests to authenticated;

-- ---- server-side steps -------------------------------------------------------
-- All revoked from clients: the Edge Functions call them with the secret key.

-- The checks guest-book makes, in one place, and the insert.
create or replace function public.guest_book(
  p_email text, p_name text, p_student text, p_subject text, p_notes text,
  p_starts timestamptz, p_slots integer, p_ip_hash text, p_token text, p_now timestamptz default now()
) returns public.guest_bookings
language plpgsql security definer set search_path = public
as $$
declare
  cfg public.dropin_settings;
  local_start timestamp;
  start_min integer;
  open_n integer;
  ip_n integer;
  row public.guest_bookings;
  email text := lower(btrim(coalesce(p_email, '')));
begin
  select * into cfg from public.dropin_settings where id;
  if not found then cfg := row(true, 2999, 540, 1260, 2, 60, 24, 2, 3, 'America/Los_Angeles', now())::public.dropin_settings; end if;
  if email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' or length(email) > 254 then
    raise exception 'Enter a valid email address.' using errcode = '22023';
  end if;
  if length(btrim(coalesce(p_name, ''))) = 0 then raise exception 'Enter your name.' using errcode = '22023'; end if;
  if p_slots is null or p_slots < 1 or p_slots > 4 then
    raise exception 'A session is 30, 60, 90 or 120 minutes.' using errcode = '22023';
  end if;
  if p_starts is null or extract(second from p_starts) <> 0 or extract(minute from p_starts)::int % 30 <> 0 then
    raise exception 'Sessions start on the hour or half hour.' using errcode = '22023';
  end if;
  if p_starts < p_now + make_interval(hours => cfg.min_lead_hours) then
    raise exception 'Book at least % hours ahead.', cfg.min_lead_hours using errcode = '22023';
  end if;
  local_start := p_starts at time zone cfg.timezone;
  start_min := extract(hour from local_start)::int * 60 + extract(minute from local_start)::int;
  if start_min < cfg.open_min or start_min + p_slots * 30 > cfg.close_min then
    raise exception 'Drop-in sessions run % to % Pacific.',
      to_char(make_time(cfg.open_min / 60, cfg.open_min % 60, 0), 'FMHH12:MI AM'),
      to_char(make_time((cfg.close_min / 60) % 24, cfg.close_min % 60, 0), 'FMHH12:MI AM') using errcode = '22023';
  end if;
  if p_starts > p_now + make_interval(days => cfg.max_days_ahead) then
    raise exception 'Book no more than % days ahead.', cfg.max_days_ahead using errcode = '22023';
  end if;

  -- Two requests from one address at once must not both slip under the cap.
  perform pg_advisory_xact_lock(hashtext('guest_book:' || email));
  select count(*) into open_n from public.guest_bookings
   where lower(guest_email) = email and status in ('requested', 'matched', 'paid', 'scheduled') and ends_at > p_now;
  if open_n >= cfg.max_open_per_email then
    raise exception 'You already have % open requests. Cancel one from its email, or wait until it is done.', open_n using errcode = 'P0001';
  end if;
  if p_ip_hash is not null then
    select count(*) into ip_n from public.guest_bookings where ip_hash = p_ip_hash and created_at > p_now - interval '1 hour';
    if ip_n >= 6 then
      raise exception 'Too many requests from this network. Try again in an hour.' using errcode = 'P0001';
    end if;
  end if;

  insert into public.guest_bookings
    (token, guest_email, guest_name, student_name, subject, notes, starts_at, ends_at, slots, price_cents, ip_hash)
  values
    (coalesce(p_token, replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '')),
     email, left(btrim(p_name), 100), nullif(left(btrim(coalesce(p_student, '')), 60), ''),
     p_subject, nullif(left(btrim(coalesce(p_notes, '')), 2000), ''),
     p_starts, p_starts + make_interval(mins => p_slots * 30), p_slots, p_slots * cfg.price_cents, p_ip_hash)
  returning * into row;
  return row;
end;
$$;
revoke all on function public.guest_book(text, text, text, text, text, timestamptz, integer, text, text, timestamptz) from public, anon, authenticated;

-- Whether a tutor already has something at that time: a session, or another
-- drop-in they claimed and that is not on the calendar yet.
create or replace function public.guest_tutor_busy(p_tutor uuid, p_starts timestamptz, p_ends timestamptz, p_except uuid default null)
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1 from public.sessions s
     where s.tutor_id = p_tutor and s.status <> 'cancelled'
       and tstzrange(s.starts_at, s.ends_at, '[)') && tstzrange(p_starts, p_ends, '[)')
  ) or exists (
    select 1 from public.guest_bookings b
     where b.tutor_id = p_tutor and b.status in ('matched', 'paid') and b.id is distinct from p_except
       and tstzrange(b.starts_at, b.ends_at, '[)') && tstzrange(p_starts, p_ends, '[)')
  );
$$;
revoke all on function public.guest_tutor_busy(uuid, timestamptz, timestamptz, uuid) from public, anon, authenticated;

-- Who to tell about a request: active tutors with a verified contact email,
-- free then, who have not passed on it, and whose weekly hours cover it if
-- they set any.
create or replace function public.guest_tutor_candidates(p_booking uuid)
returns table (tutor_id uuid, contact_email text, name text)
language sql stable security definer set search_path = public
as $$
  with b as (
    select g.*, (select timezone from public.dropin_settings where id) as tz from public.guest_bookings g where g.id = p_booking
  ), w as (
    select b.*, (b.starts_at at time zone coalesce(b.tz, 'America/Los_Angeles')) as ls,
                (b.ends_at at time zone coalesce(b.tz, 'America/Los_Angeles')) as le
      from b
  )
  select p.id, lower(np.contact_email), coalesce(p.display_name, p.username)
    from public.profiles p
    join public.notification_prefs np on np.profile_id = p.id
    cross join w
   where p.role = 'tutor' and p.active
     and np.contact_email is not null and np.contact_email_verified_at is not null
     and not public.guest_tutor_busy(p.id, w.starts_at, w.ends_at, w.id)
     and not exists (select 1 from public.booking_claims c where c.booking_id = w.id and c.tutor_id = p.id and c.action = 'declined')
     and (not exists (select 1 from public.tutor_availability a where a.tutor_id = p.id)
          or exists (select 1 from public.tutor_availability a
                      where a.tutor_id = p.id and a.weekday = extract(dow from w.ls)::int
                        and a.start_time <= w.ls::time and (a.end_time >= w.le::time or a.end_time = '00:00'::time)
                        and w.ls::date = w.le::date - case when w.le::time = '00:00'::time then 1 else 0 end));
$$;
revoke all on function public.guest_tutor_candidates(uuid) from public, anon, authenticated;

-- Claim, pass or (admin) assign. A claim only succeeds while the request is
-- still open, so two tutors clicking at once get one winner.
create or replace function public.guest_claim(p_booking uuid, p_tutor uuid, p_action text, p_now timestamptz default now())
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  cfg public.dropin_settings;
  b public.guest_bookings;
  t public.profiles;
  until_ts timestamptz;
begin
  select * into cfg from public.dropin_settings where id;
  select * into t from public.profiles where id = p_tutor;
  if not found or t.role <> 'tutor' or not t.active then
    return jsonb_build_object('state', 'refused', 'message', 'That tutor account is not active.');
  end if;
  select * into b from public.guest_bookings where id = p_booking;
  if not found then return jsonb_build_object('state', 'gone', 'message', 'That request no longer exists.'); end if;

  if p_action = 'pass' then
    if b.tutor_id is not distinct from p_tutor and b.status = 'matched' then
      return jsonb_build_object('state', 'refused', 'message', 'You claimed this one. Ask an admin to release it.');
    end if;
    insert into public.booking_claims (booking_id, tutor_id, action)
    select p_booking, p_tutor, 'declined'
     where not exists (select 1 from public.booking_claims where booking_id = p_booking and tutor_id = p_tutor and action = 'declined');
    return jsonb_build_object('state', 'passed', 'message', 'Passed. You won''t be asked about this one again.');
  end if;

  if p_action not in ('claim', 'assign') then raise exception 'unknown action %', p_action; end if;
  if b.starts_at <= p_now then
    return jsonb_build_object('state', 'gone', 'message', 'That session time has passed.');
  end if;
  if p_action = 'claim' and b.status <> 'requested' then
    return jsonb_build_object('state', 'taken',
      'message', case when b.tutor_id = p_tutor then 'You already claimed this one.'
                      when b.status in ('cancelled', 'expired') then 'This request was ' || b.status || '.'
                      else 'Already claimed.' end);
  end if;
  if p_action = 'assign' and b.status not in ('requested', 'matched', 'paid') then
    return jsonb_build_object('state', 'refused', 'message', 'Only an open, matched or paid booking can be assigned.');
  end if;
  if public.guest_tutor_busy(p_tutor, b.starts_at, b.ends_at, b.id) then
    return jsonb_build_object('state', 'busy', 'message', 'You already have a session then.');
  end if;

  until_ts := least(p_now + make_interval(hours => coalesce(cfg.payment_window_hours, 24)), b.starts_at - interval '30 minutes');
  if p_action = 'claim' then
    update public.guest_bookings
       set status = 'matched', tutor_id = p_tutor, matched_at = p_now, claim_expires_at = greatest(until_ts, p_now + interval '15 minutes')
     where id = p_booking and status = 'requested'
    returning * into b;
    if not found then return jsonb_build_object('state', 'taken', 'message', 'Already claimed.'); end if;
  else
    update public.guest_bookings
       set tutor_id = p_tutor, matched_at = p_now,
           status = case when status = 'paid' then 'paid' else 'matched' end,
           claim_expires_at = case when status = 'paid' then claim_expires_at else greatest(until_ts, p_now + interval '15 minutes') end
     where id = p_booking
    returning * into b;
  end if;
  insert into public.booking_claims (booking_id, tutor_id, action)
  values (p_booking, p_tutor, case when p_action = 'claim' then 'claimed' else 'assigned' end);
  return jsonb_build_object('state', case when b.status = 'paid' then 'assigned_paid' else 'matched' end,
                            'message', 'Claimed. The guest has been sent a payment link.',
                            'claim_expires_at', b.claim_expires_at);
end;
$$;
revoke all on function public.guest_claim(uuid, uuid, text, timestamptz) from public, anon, authenticated;

-- Payment arrived. Puts the session on the tutor's calendar and records the
-- money: the session priced and marked paid, the Stripe income in the ledger
-- (as a 'Drop-in payment', which, like a package prepayment, is not counted
-- twice). If the booking is no longer the tutor's to take, or the slot is now
-- taken, the booking stays 'paid' with no session and the caller alerts an
-- admin.
create or replace function public.guest_mark_paid(p_booking uuid, p_payment_intent text, p_checkout text, p_amount integer, p_now timestamptz default now())
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  b public.guest_bookings;
begin
  select * into b from public.guest_bookings where id = p_booking for update;
  if not found then return jsonb_build_object('state', 'unknown'); end if;
  if b.paid_at is not null then
    if b.stripe_payment_intent is distinct from p_payment_intent then
      return jsonb_build_object('state', 'duplicate', 'booking_id', b.id);
    end if;
    return jsonb_build_object('state', 'already', 'booking_id', b.id, 'session_id', b.session_id);
  end if;
  if b.status in ('cancelled', 'expired') then
    update public.guest_bookings set stripe_payment_intent = p_payment_intent, stripe_checkout_id = coalesce(p_checkout, stripe_checkout_id)
     where id = b.id;
    return jsonb_build_object('state', 'closed', 'booking_id', b.id, 'status', b.status);
  end if;

  update public.guest_bookings
     set status = 'paid', paid_at = p_now, stripe_payment_intent = p_payment_intent,
         stripe_checkout_id = coalesce(p_checkout, stripe_checkout_id)
   where id = b.id
  returning * into b;

  insert into public.ledger (date, kind, category, amount_cents, counterparty, tutor_id, note)
  values (public.finance_local_date(p_now), 'income', 'Drop-in payment', greatest(coalesce(p_amount, b.price_cents), 1),
          b.guest_name, b.tutor_id, 'Stripe ' || coalesce(p_payment_intent, '') || ' · drop-in ' || to_char(b.starts_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI') || ' UTC');

  return public.guest_place_session(b.id, p_now);
end;
$$;
revoke all on function public.guest_mark_paid(uuid, text, text, integer, timestamptz) from public, anon, authenticated;

-- A paid booking with a tutor onto the calendar. Used by guest_mark_paid and
-- when an admin assigns a tutor to a booking that was paid but not placed.
create or replace function public.guest_place_session(p_booking uuid, p_now timestamptz default now())
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  b public.guest_bookings;
  sid uuid;
  link text;
  pay integer;
begin
  select * into b from public.guest_bookings where id = p_booking for update;
  if not found or b.status <> 'paid' then return jsonb_build_object('state', 'not_paid'); end if;
  if b.session_id is not null then return jsonb_build_object('state', 'scheduled', 'booking_id', b.id, 'session_id', b.session_id); end if;
  if b.tutor_id is null or not exists (select 1 from public.profiles where id = b.tutor_id and role = 'tutor' and active) then
    return jsonb_build_object('state', 'unplaced', 'booking_id', b.id, 'reason', 'no tutor');
  end if;
  select default_meeting_link into link from public.profiles where id = b.tutor_id;
  if link is not null and not public.is_meeting_link(link) then link := null; end if;
  begin
    insert into public.sessions (tutor_id, tutee_id, guest_booking_id, guest_label, starts_at, ends_at, status, mode,
                                 meeting_link, confirmed_at, confirmed_by, notes)
    values (b.tutor_id, null, b.id, 'Drop-in · ' || coalesce(b.student_name, b.guest_name), b.starts_at, b.ends_at,
            'scheduled', 'zoom', link, p_now, b.tutor_id,
            left(b.subject || coalesce(E'\n' || b.notes, ''), 4000))
    returning id into sid;
  exception when exclusion_violation then
    return jsonb_build_object('state', 'unplaced', 'booking_id', b.id, 'reason', 'tutor busy');
  end;
  update public.guest_bookings set status = 'scheduled', session_id = sid where id = b.id;

  pay := public.finance_tutor_share(sid);
  insert into public.session_finance
    (session_id, tutee_id, tutor_id, session_date, duration_min, billed_cents, paid_to_tutor_cents, rate_missing,
     payment_status, paid_on, guest_label, notes)
  values
    (sid, null, b.tutor_id, public.finance_local_date(b.starts_at), b.slots * 30, b.price_cents, coalesce(pay, 0), pay is null,
     'paid', public.finance_local_date(coalesce(b.paid_at, p_now)), 'Drop-in · ' || coalesce(b.student_name, b.guest_name),
     'Paid by card (Stripe)')
  on conflict (session_id) do nothing;
  return jsonb_build_object('state', 'scheduled', 'booking_id', b.id, 'session_id', sid);
end;
$$;
revoke all on function public.guest_place_session(uuid, timestamptz) from public, anon, authenticated;

-- Cancel a booking, with or without a refund already made. Cancels its
-- session; a refund is a ledger 'Refund' expense, and the tutor is not paid
-- for a refunded session they have not been paid for yet.
create or replace function public.guest_cancel(p_booking uuid, p_reason text, p_refund_cents integer, p_refund_id text, p_now timestamptz default now())
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  b public.guest_bookings;
  prior integer;
  add_cents integer;
begin
  select * into b from public.guest_bookings where id = p_booking for update;
  if not found then return jsonb_build_object('state', 'unknown'); end if;
  prior := coalesce(b.refund_cents, 0);
  add_cents := greatest(coalesce(p_refund_cents, 0) - prior, 0);
  update public.guest_bookings
     set status = case when status in ('completed') and add_cents = 0 then status else 'cancelled' end,
         cancelled_at = coalesce(cancelled_at, p_now),
         cancel_reason = coalesce(cancel_reason, p_reason),
         refund_cents = case when add_cents > 0 then prior + add_cents else refund_cents end,
         refunded_at = case when add_cents > 0 then p_now else refunded_at end,
         stripe_refund_id = coalesce(p_refund_id, stripe_refund_id)
   where id = b.id
  returning * into b;
  if b.session_id is not null then
    update public.sessions set status = 'cancelled', change_note = coalesce(p_reason, 'Drop-in cancelled')
     where id = b.session_id and status not in ('cancelled');
  end if;
  if add_cents > 0 then
    insert into public.ledger (date, kind, category, amount_cents, counterparty, tutor_id, note)
    values (public.finance_local_date(p_now), 'expense', 'Refund', add_cents, b.guest_name, b.tutor_id,
            'Stripe refund ' || coalesce(p_refund_id, '') || ' · drop-in');
    update public.session_finance
       set paid_to_tutor_cents = 0, tutor_pay_locked = true, notes = 'Refunded (Stripe)'
     where session_id = b.session_id and payout_status = 'owed';
  end if;
  return jsonb_build_object('state', 'cancelled', 'booking_id', b.id, 'refunded_cents', add_cents, 'status', b.status);
end;
$$;
revoke all on function public.guest_cancel(uuid, text, integer, text, timestamptz) from public, anon, authenticated;

-- The cron pass: requests nobody claimed by the lead time expire; claims
-- nobody paid for go back to the queue. A finished guest session's booking
-- follows it to 'completed'.
create or replace function public.guest_expire(p_now timestamptz default now())
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  cfg public.dropin_settings;
  lead interval;
  expired jsonb;
  released jsonb;
begin
  select * into cfg from public.dropin_settings where id;
  lead := make_interval(hours => coalesce(cfg.min_lead_hours, 2));

  with x as (
    update public.guest_bookings
       set status = 'expired', cancel_reason = 'No tutor in time',
           tutor_id = null, claim_expires_at = null
     where (status = 'requested' and starts_at - lead <= p_now)
        or (status = 'matched' and claim_expires_at <= p_now and starts_at - lead <= p_now)
    returning id, tutor_id
  ) select coalesce(jsonb_agg(id), '[]'::jsonb) into expired from x;

  with r as (
    select id, tutor_id from public.guest_bookings
     where status = 'matched' and claim_expires_at <= p_now
     for update
  ), u as (
    update public.guest_bookings g
       set status = 'requested', tutor_id = null, matched_at = null, claim_expires_at = null,
           released_count = g.released_count + 1
      from r where g.id = r.id
    returning g.id, r.tutor_id
  ), log as (
    insert into public.booking_claims (booking_id, tutor_id, action)
    select id, tutor_id, 'released' from u
  ) select coalesce(jsonb_agg(jsonb_build_object('id', id, 'tutor_id', tutor_id)), '[]'::jsonb) into released from u;

  update public.guest_bookings g
     set status = 'completed'
    from public.sessions s
   where s.id = g.session_id and g.status = 'scheduled' and s.status = 'completed';

  return jsonb_build_object('expired', expired, 'released', released);
end;
$$;
revoke all on function public.guest_expire(timestamptz) from public, anon, authenticated;

-- ---- View as (016) on the new tables ----------------------------------------

do $$
declare
  t text;
begin
  foreach t in array array['dropin_settings', 'guest_bookings', 'booking_claims', 'stripe_events'] loop
    execute format('drop policy if exists %I on public.%I', t || '_view_as_ro_i', t);
    execute format('create policy %I on public.%I as restrictive for insert to authenticated with check (not public.is_viewing_as())', t || '_view_as_ro_i', t);
    execute format('drop policy if exists %I on public.%I', t || '_view_as_ro_u', t);
    execute format('create policy %I on public.%I as restrictive for update to authenticated using (not public.is_viewing_as()) with check (not public.is_viewing_as())', t || '_view_as_ro_u', t);
    execute format('drop policy if exists %I on public.%I', t || '_view_as_ro_d', t);
    execute format('create policy %I on public.%I as restrictive for delete to authenticated using (not public.is_viewing_as())', t || '_view_as_ro_d', t);
    execute format('drop trigger if exists zz_view_as_readonly on public.%I', t);
    execute format('create trigger zz_view_as_readonly before insert or update or delete on public.%I for each statement execute function public.view_as_readonly()', t);
  end loop;
end;
$$;

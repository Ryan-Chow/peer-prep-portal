-- 016: admin "View as" — read-only impersonation.
--
-- The impersonate Edge Function mints a 30-minute JWT whose sub is the
-- target's id and which carries an impersonated_by claim. Reads then go
-- through every policy exactly as that person's would. Writes are refused
-- twice over:
--
--   * a RESTRICTIVE <table>_view_as_ro_{i,u,d} policy on every RLS table, and
--   * a BEFORE statement trigger zz_view_as_readonly on every table, because
--     SECURITY DEFINER functions (submit_answer, add_error_log_entry, …) run as
--     the owner and skip RLS, but not triggers.
--
-- Both raise 42501, which PostgREST returns as 403. A table added later needs
-- both: re-run the DO block at the bottom of this file.
--
-- Re-runnable.

-- The claim, read straight from the request rather than through auth.jwt(),
-- so it is false for the service role, cron jobs and the SQL editor.
create or replace function public.is_viewing_as()
returns boolean
language sql
stable
set search_path = ''
as $$
  select coalesce(
    nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'impersonated_by',
    ''
  ) <> '';
$$;

grant execute on function public.is_viewing_as() to anon, authenticated, service_role;

create or replace function public.view_as_readonly()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if public.is_viewing_as() then
    raise exception 'Read-only in view-as mode.' using errcode = '42501';
  end if;
  return null;
end;
$$;

-- One row per token issued. Only the service role writes (the impersonate
-- function); admins read it on the Development page.
create table if not exists public.impersonation_log (
  id          uuid primary key default gen_random_uuid(),
  admin_id    uuid references public.profiles (id) on delete set null,
  target_id   uuid references public.profiles (id) on delete set null,
  admin_name  text,
  target_name text,
  target_role text,
  started_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  ended_at    timestamptz
);

create index if not exists impersonation_log_started_idx on public.impersonation_log (started_at desc);

alter table public.impersonation_log enable row level security;

drop policy if exists impersonation_log_admin_read on public.impersonation_log;
create policy impersonation_log_admin_read on public.impersonation_log
  for select to authenticated
  using (public.get_my_role() = 'admin');

drop policy if exists impersonation_log_active_only on public.impersonation_log;
create policy impersonation_log_active_only on public.impersonation_log
  as restrictive for all to authenticated
  using (public.am_active())
  with check (public.am_active());

revoke insert, update, delete on public.impersonation_log from anon, authenticated;
grant select on public.impersonation_log to authenticated;

-- Every table in public: the read-only policies where RLS is on, and the
-- trigger everywhere.
do $$
declare
  t record;
begin
  for t in
    select c.relname, c.relrowsecurity
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p')
  loop
    if t.relrowsecurity then
      execute format('drop policy if exists %I on public.%I', t.relname || '_view_as_ro_i', t.relname);
      execute format('create policy %I on public.%I as restrictive for insert to authenticated with check (not public.is_viewing_as())',
        t.relname || '_view_as_ro_i', t.relname);
      execute format('drop policy if exists %I on public.%I', t.relname || '_view_as_ro_u', t.relname);
      execute format('create policy %I on public.%I as restrictive for update to authenticated using (not public.is_viewing_as()) with check (not public.is_viewing_as())',
        t.relname || '_view_as_ro_u', t.relname);
      execute format('drop policy if exists %I on public.%I', t.relname || '_view_as_ro_d', t.relname);
      execute format('create policy %I on public.%I as restrictive for delete to authenticated using (not public.is_viewing_as())',
        t.relname || '_view_as_ro_d', t.relname);
    end if;
    execute format('drop trigger if exists zz_view_as_readonly on public.%I', t.relname);
    execute format('create trigger zz_view_as_readonly before insert or update or delete on public.%I for each statement execute function public.view_as_readonly()',
      t.relname);
  end loop;
end;
$$;

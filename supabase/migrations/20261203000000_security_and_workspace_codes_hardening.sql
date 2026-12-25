-- Self-contained migration: creates workspace_codes (if not already created),
-- adds sequential Public Workspace IDs (WS-00001, WS-00002, ...),
-- enforces non-expiring per-user access codes, and hardens RLS + validation RPC.

-- 1. Sequence for clean sequential Public Workspace IDs
create sequence if not exists public.workspace_public_id_seq start 1;

-- 2. Create table if it does not exist yet
create table if not exists public.workspace_codes (
  id uuid primary key default gen_random_uuid(),
  manager_id uuid not null references auth.users(id) on delete cascade,
  code text not null unique,
  qr_code text,
  public_workspace_id text unique,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.workspace_codes
  add column if not exists public_workspace_id text unique,
  add column if not exists qr_code text;

-- Indexes
create index if not exists idx_workspace_codes_code on public.workspace_codes(code);
create index if not exists idx_workspace_codes_manager on public.workspace_codes(manager_id);

-- Rebuild this compatibility index safely. Older installations may contain
-- duplicate active codes, or may already have the later multiple-active-codes
-- migration applied. The follow-up migration will remove this index if needed.
drop index if exists public.idx_workspace_codes_active_manager;
do $$
begin
  if exists (
    select 1
    from public.workspace_codes
    where is_active = true
    group by manager_id
    having count(*) > 1
  ) then
    create index idx_workspace_codes_active_manager
      on public.workspace_codes(manager_id)
      where is_active = true;
  else
    create unique index idx_workspace_codes_active_manager
      on public.workspace_codes(manager_id)
      where is_active = true;
  end if;
end;
$$;

create or replace function public.format_public_workspace_id(sequence_number bigint)
returns text
language sql
immutable
strict
parallel safe
as $$
  select 'WS-' || case
    when sequence_number < 100000 then lpad(sequence_number::text, 5, '0')
    else sequence_number::text
  end;
$$;

revoke all on function public.format_public_workspace_id(bigint) from public, anon, authenticated;

-- Backfill existing rows sequentially if any
do $$
declare
  rec record;
  next_num bigint;
begin
  for rec in
    select id
    from public.workspace_codes
    where public_workspace_id is null
    order by created_at asc
  loop
    next_num := nextval('public.workspace_public_id_seq');
    update public.workspace_codes
    set public_workspace_id = public.format_public_workspace_id(next_num)
    where id = rec.id;
  end loop;
end;
$$;

-- 3. Trigger function to auto-assign sequential public_workspace_id on insert if omitted
create or replace function public.assign_public_workspace_id()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  existing_public_id text;
  next_num bigint;
begin
  if new.public_workspace_id is null then
    select wc.public_workspace_id
    into existing_public_id
    from public.workspace_codes as wc
    where wc.manager_id = new.manager_id
      and wc.public_workspace_id is not null
    order by wc.created_at asc
    limit 1;

    if existing_public_id is not null then
      new.public_workspace_id := existing_public_id;
    else
      next_num := nextval('public.workspace_public_id_seq');
      new.public_workspace_id := public.format_public_workspace_id(next_num);
    end if;
  end if;
  return new;
end;
$$;

revoke all on function public.assign_public_workspace_id() from public, anon, authenticated;

drop trigger if exists workspace_codes_assign_public_id on public.workspace_codes;
create trigger workspace_codes_assign_public_id
  before insert on public.workspace_codes
  for each row
  execute function public.assign_public_workspace_id();

-- 4. Auto-update updated_at timestamp with hardened search_path
create or replace function public.update_workspace_codes_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists workspace_codes_updated_at on public.workspace_codes;
create trigger workspace_codes_updated_at
  before update on public.workspace_codes
  for each row
  execute function public.update_workspace_codes_updated_at();

-- 5. Hardened Row Level Security (managers only see/manage their own rows; no cross-user enumeration)
alter table public.workspace_codes enable row level security;

drop policy if exists "Authenticated users can look up codes by code value" on public.workspace_codes;
drop policy if exists "Managers can view own codes" on public.workspace_codes;
drop policy if exists "Managers can create own codes" on public.workspace_codes;
drop policy if exists "Managers can update own codes" on public.workspace_codes;

create policy "Managers can view own codes"
  on public.workspace_codes for select
  to authenticated
  using ((select auth.uid()) = manager_id);

create policy "Managers can create own codes"
  on public.workspace_codes for insert
  to authenticated
  with check ((select auth.uid()) = manager_id);

create policy "Managers can update own codes"
  on public.workspace_codes for update
  to authenticated
  using ((select auth.uid()) = manager_id)
  with check ((select auth.uid()) = manager_id);

revoke all on public.workspace_codes from anon, authenticated;
grant select, insert, update on public.workspace_codes to authenticated;
grant all on public.workspace_codes to service_role;

-- 6. Secure exact-match lookup RPC for server-side validation
create or replace function public.validate_workspace_code(p_code text)
returns table (
  manager_id uuid,
  public_workspace_id text,
  is_active boolean
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  normalized text;
  cleaned text;
  formatted text;
begin
  normalized := upper(btrim(coalesce(p_code, '')));
  cleaned := regexp_replace(normalized, '[^A-Z0-9]', '', 'g');
  if length(cleaned) = 8 then
    formatted := substr(cleaned, 1, 4) || '-' || substr(cleaned, 5, 4);
  else
    formatted := normalized;
  end if;

  return query
  select wc.manager_id, wc.public_workspace_id, wc.is_active
  from public.workspace_codes as wc
  where wc.is_active = true
  and (wc.code = normalized or wc.code = formatted)
  order by wc.created_at desc
  limit 1;
end;
$$;

revoke all on function public.validate_workspace_code(text) from public, anon, authenticated;
grant execute on function public.validate_workspace_code(text) to service_role;

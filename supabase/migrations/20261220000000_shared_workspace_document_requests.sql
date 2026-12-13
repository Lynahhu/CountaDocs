alter table public.profiles
  drop constraint if exists profiles_role_check;

alter table public.profiles
  add constraint profiles_role_check
  check (role in ('manager', 'accountant', 'client'));

create table if not exists public.workspace_document_requests (
  id uuid primary key default gen_random_uuid(),
  manager_id uuid not null references public.managers(user_id) on delete cascade,
  document_type text not null,
  label text not null,
  description text,
  status text not null default 'pending'
    check (status in ('pending', 'submitted', 'approved', 'rejected')),
  sort_order integer not null default 0,
  is_enabled boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (manager_id, document_type)
);

create index if not exists workspace_document_requests_manager_enabled_idx
  on public.workspace_document_requests (manager_id, is_enabled, sort_order);

alter table public.accountant_private_documents
  add column if not exists request_id uuid references public.workspace_document_requests(id) on delete set null,
  add column if not exists submission_status text not null default 'pending'
    check (submission_status in ('pending', 'submitted', 'approved', 'rejected'));

alter table public.client_documents
  add column if not exists manager_id uuid references public.managers(user_id) on delete set null,
  add column if not exists request_id uuid references public.workspace_document_requests(id) on delete set null,
  add column if not exists submission_status text not null default 'submitted'
    check (submission_status in ('pending', 'submitted', 'approved', 'rejected'));

create index if not exists accountant_private_documents_request_idx
  on public.accountant_private_documents (request_id, submission_status);
create index if not exists client_documents_request_idx
  on public.client_documents (request_id, submission_status);

insert into public.workspace_document_requests (
  manager_id,
  document_type,
  label,
  description,
  status,
  sort_order,
  is_enabled
)
select
  type.manager_id,
  type.value,
  type.label,
  type.description,
  'pending',
  row_number() over (partition by type.manager_id order by type.created_at) - 1,
  type.is_enabled
from public.workspace_document_types as type
on conflict (manager_id, document_type) do update
set label = excluded.label,
    description = excluded.description,
    is_enabled = excluded.is_enabled,
    updated_at = now();

insert into public.workspace_document_requests (
  manager_id,
  document_type,
  label,
  description,
  status,
  sort_order,
  is_enabled
)
select
  manager.user_id,
  option.document_type,
  option.label,
  option.description,
  'pending',
  option.sort_order,
  true
from public.managers as manager
cross join (
  values
    ('bank_statements', 'Bank Statements', 'Monthly bank account statements and transaction summaries.', 0),
    ('invoices', 'Invoices', 'Sales invoices, supplier bills, and credit notes.', 1),
    ('tax_forms', 'Tax Forms', 'Tax declarations, filings, and official tax notices.', 2),
    ('payroll', 'Payroll', 'Employee payslips, timesheets, and social contributions.', 3),
    ('receipts', 'Receipts', 'Expense receipts, proof of payment, and petty cash.', 4)
) as option(document_type, label, description, sort_order)
on conflict (manager_id, document_type) do nothing;

alter table public.workspace_document_requests enable row level security;
revoke all on public.workspace_document_requests from public, anon, authenticated;
grant select on public.workspace_document_requests to authenticated;
grant all on public.workspace_document_requests to service_role;

drop policy if exists "Workspace members view document requests" on public.workspace_document_requests;
create policy "Workspace members view document requests"
  on public.workspace_document_requests
  for select
  to authenticated
  using (
    exists (
      select 1
      from public.managers as manager
      where manager.user_id = workspace_document_requests.manager_id
        and (
          manager.user_id = (select auth.uid())
          or exists (
            select 1
            from public.workspace_members as member
            where member.manager_id = workspace_document_requests.manager_id
              and member.user_id = (select auth.uid())
          )
          or exists (
            select 1
            from public.client_members as member
            join public.clients as client on client.id = member.client_id
            where member.user_id = (select auth.uid())
              and client.manager_id = workspace_document_requests.manager_id
          )
        )
    )
  );

do $$
begin
  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'workspace_document_requests'
  ) then
    alter publication supabase_realtime add table public.workspace_document_requests;
  end if;
end;
$$;

create or replace function public.redeem_workspace_accountant_access(p_code text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  normalized text;
  cleaned text;
  formatted text;
  manager_id uuid;
  account_email text;
begin
  normalized := upper(btrim(coalesce(p_code, '')));
  cleaned := regexp_replace(normalized, '[^A-Z0-9]', '', 'g');
  formatted := case
    when length(cleaned) = 8 then substr(cleaned, 1, 4) || '-' || substr(cleaned, 5, 4)
    else normalized
  end;

  select wc.manager_id into manager_id
  from public.workspace_codes as wc
  where wc.is_active = true
    and (wc.code = normalized or wc.code = formatted)
  order by wc.created_at desc
  limit 1;

  if manager_id is null then
    raise exception 'Invalid workspace access code';
  end if;

  select lower(auth_user.email)
  into account_email
  from auth.users as auth_user
  where auth_user.id = (select auth.uid());

  if account_email is null then
    raise exception 'Verified authentication is required';
  end if;

  insert into public.profiles (id, email, role, full_name)
  select (select auth.uid()), account_email, 'accountant', ''
  on conflict (id) do update
  set email = excluded.email,
      role = case
        when public.profiles.role = 'manager' then 'manager'
        else 'accountant'
      end,
      updated_at = now();

  insert into public.workspace_members (manager_id, user_id, role)
  values (manager_id, (select auth.uid()), 'accountant')
  on conflict (manager_id, user_id) do update
  set role = 'accountant',
      joined_at = public.workspace_members.joined_at;

  return manager_id;
end;
$$;

revoke all on function public.redeem_workspace_accountant_access(text) from public, anon;
grant execute on function public.redeem_workspace_accountant_access(text) to authenticated, service_role;

create or replace function public.redeem_workspace_client_access(p_code text)
returns table(manager_id uuid, client_id uuid)
language plpgsql
security definer
set search_path = ''
as $$
declare
  normalized text;
  cleaned text;
  formatted text;
  workspace_manager_id uuid;
  account_email text;
begin
  normalized := upper(btrim(coalesce(p_code, '')));
  cleaned := regexp_replace(normalized, '[^A-Z0-9]', '', 'g');
  formatted := case
    when length(cleaned) = 8 then substr(cleaned, 1, 4) || '-' || substr(cleaned, 5, 4)
    else normalized
  end;

  select wc.manager_id into workspace_manager_id
  from public.workspace_codes as wc
  where wc.is_active = true
    and (wc.code = normalized or wc.code = formatted)
  order by wc.created_at desc
  limit 1;

  if workspace_manager_id is null then
    raise exception 'Invalid workspace access code';
  end if;

  select lower(auth_user.email)
  into account_email
  from auth.users as auth_user
  where auth_user.id = (select auth.uid());

  if account_email is null then
    raise exception 'Verified authentication is required';
  end if;

  insert into public.profiles (id, email, role, full_name)
  select (select auth.uid()), account_email, 'client', ''
  on conflict (id) do update
  set email = excluded.email,
      role = case
        when public.profiles.role = 'manager' or public.profiles.role = 'accountant'
          then public.profiles.role
        else 'client'
      end,
      updated_at = now();

  insert into public.client_members (client_id, user_id)
  select client.id, (select auth.uid())
  from public.clients as client
  where client.manager_id = workspace_manager_id
    and lower(btrim(client.email)) = account_email
  on conflict (client_id, user_id) do nothing;

  return query
  select workspace_manager_id, client.id
  from public.clients as client
  join public.client_members as member on member.client_id = client.id
  where client.manager_id = workspace_manager_id
    and member.user_id = (select auth.uid());
end;
$$;

revoke all on function public.redeem_workspace_client_access(text) from public, anon;
grant execute on function public.redeem_workspace_client_access(text) to authenticated, service_role;

create or replace function public.validate_client_document_submission()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  workspace_manager_id uuid;
begin
  select client.manager_id
  into workspace_manager_id
  from public.clients as client
  where client.id = new.client_id;

  if workspace_manager_id is null then
    raise exception 'Client workspace not found';
  end if;
  if new.uploaded_by <> (select auth.uid()) then
    raise exception 'Only the authenticated client may upload this document';
  end if;
  if new.manager_id is null then
    new.manager_id := workspace_manager_id;
  elsif new.manager_id <> workspace_manager_id then
    raise exception 'Document belongs to another workspace';
  end if;
  if new.request_id is not null and not exists (
    select 1
    from public.workspace_document_requests as request
    where request.id = new.request_id
      and request.manager_id = workspace_manager_id
      and request.is_enabled = true
  ) then
    raise exception 'Document request is not in this workspace';
  end if;
  new.submission_status := 'submitted';
  return new;
end;
$$;

revoke all on function public.validate_client_document_submission() from public, anon, authenticated;

drop trigger if exists validate_client_document_submission on public.client_documents;
create trigger validate_client_document_submission
  before insert on public.client_documents
  for each row execute function public.validate_client_document_submission();

update public.accountant_private_documents as document
set request_id = request.id,
    submission_status = 'submitted'
from public.workspace_document_requests as request
where request.manager_id = document.manager_id
  and request.document_type = document.document_type
  and document.request_id is null;

update public.client_documents as document
set manager_id = (
      select client.manager_id
      from public.clients as client
      where client.id = document.client_id
    ),
    submission_status = 'submitted'
where document.request_id is null;

create or replace function public.mark_shared_document_request_submitted()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.request_id is not null then
    update public.workspace_document_requests
    set status = 'submitted',
        updated_at = now()
    where id = new.request_id;
  end if;
  return new;
end;
$$;

revoke all on function public.mark_shared_document_request_submitted() from public, anon, authenticated;

drop trigger if exists mark_accountant_request_submitted on public.accountant_private_documents;
create trigger mark_accountant_request_submitted
  after insert on public.accountant_private_documents
  for each row execute function public.mark_shared_document_request_submitted();

drop trigger if exists mark_client_request_submitted on public.client_documents;
create trigger mark_client_request_submitted
  after insert on public.client_documents
  for each row execute function public.mark_shared_document_request_submitted();

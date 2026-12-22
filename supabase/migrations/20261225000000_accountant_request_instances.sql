create table if not exists public.accountant_workspace_credentials (
  accountant_id uuid primary key references auth.users(id) on delete cascade,
  access_code text not null unique
    check (access_code ~ '^[A-Z2-9]{4}-[A-Z2-9]{4}$'),
  qr_code text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.accountant_workspace_credentials enable row level security;
revoke all on public.accountant_workspace_credentials from public, anon, authenticated;
grant all on public.accountant_workspace_credentials to service_role;

create unique index if not exists clients_manager_id_id_uidx
  on public.clients (manager_id, id);

create table if not exists public.accountant_document_requests (
  id uuid primary key default gen_random_uuid(),
  manager_id uuid not null references public.managers(user_id) on delete cascade,
  accountant_id uuid not null references auth.users(id) on delete cascade,
  client_id integer,
  document_type text not null,
  label text not null check (char_length(btrim(label)) between 1 and 120),
  description text,
  deadline_at timestamptz,
  status text not null default 'pending'
    check (status in ('pending', 'submitted', 'cancelled')),
  submitted_at timestamptz,
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint accountant_document_requests_member_fkey
    foreign key (manager_id, accountant_id)
    references public.workspace_members (manager_id, user_id)
    on delete cascade,
  constraint accountant_document_requests_client_scope_fkey
    foreign key (manager_id, client_id)
    references public.clients (manager_id, id)
    on delete set null (client_id),
  constraint accountant_document_requests_id_scope_key
    unique (id, manager_id, accountant_id)
);

create index if not exists accountant_document_requests_accountant_idx
  on public.accountant_document_requests (manager_id, accountant_id, created_at desc);
create index if not exists accountant_document_requests_status_deadline_idx
  on public.accountant_document_requests (manager_id, status, deadline_at);

alter table public.accountant_private_documents
  add column if not exists accountant_request_id uuid;

alter table public.accountant_private_documents
  drop constraint if exists accountant_private_documents_document_type_check;
alter table public.accountant_private_documents
  add constraint accountant_private_documents_document_type_format_check
  check (
    length(document_type) between 1 and 80
    and document_type ~ '^[a-z0-9]+(_[a-z0-9]+)*$'
  );

alter table public.accountant_private_documents
  add constraint accountant_private_documents_accountant_request_fkey
  foreign key (accountant_request_id, manager_id, accountant_id)
  references public.accountant_document_requests (id, manager_id, accountant_id)
  on delete restrict;

create index if not exists accountant_private_documents_accountant_request_idx
  on public.accountant_private_documents (accountant_request_id, created_at desc);

create or replace function public.validate_accountant_document_request()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  expected_document_type text;
  request_status text;
begin
  if new.accountant_request_id is not null then
    select request.document_type, request.status
    into expected_document_type, request_status
    from public.accountant_document_requests as request
    where request.id = new.accountant_request_id
      and request.manager_id = new.manager_id
      and request.accountant_id = new.accountant_id;

    if not found then
      raise exception using
        errcode = '23503',
        message = 'The Accountant document request does not match the submission owner';
    end if;
    if expected_document_type <> new.document_type then
      raise exception using
        errcode = '23514',
        message = 'The submitted document type does not match its request';
    end if;
    if request_status = 'cancelled' then
      raise exception using
        errcode = '23514',
        message = 'A cancelled Accountant document request cannot be submitted';
    end if;
  end if;
  return new;
end;
$$;

revoke all on function public.validate_accountant_document_request() from public, anon, authenticated;

drop trigger if exists accountant_private_documents_validate_exact_request
  on public.accountant_private_documents;
create trigger accountant_private_documents_validate_exact_request
  before insert on public.accountant_private_documents
  for each row execute function public.validate_accountant_document_request();

insert into public.accountant_document_requests (
  manager_id,
  accountant_id,
  document_type,
  label,
  description,
  created_by
)
select
  assignment.manager_id,
  assignment.accountant_id,
  assignment.document_type,
  coalesce(
    nullif(btrim(type.label), ''),
    nullif(btrim(shared_request.label), ''),
    initcap(replace(assignment.document_type, '_', ' '))
  ),
  coalesce(type.description, shared_request.description),
  assignment.assigned_by
from public.accountant_document_request_assignments as assignment
left join public.workspace_document_types as type
  on type.manager_id = assignment.manager_id
  and type.value = assignment.document_type
left join public.workspace_document_requests as shared_request
  on shared_request.manager_id = assignment.manager_id
  and shared_request.document_type = assignment.document_type;

update public.accountant_private_documents as document
set accountant_request_id = request.id
from public.accountant_document_requests as request
where document.accountant_request_id is null
  and document.manager_id = request.manager_id
  and document.accountant_id = request.accountant_id
  and document.document_type = request.document_type;

update public.accountant_document_requests as request
set status = 'submitted',
    submitted_at = submissions.first_submitted_at,
    updated_at = submissions.first_submitted_at
from (
  select accountant_request_id, min(created_at) as first_submitted_at
  from public.accountant_private_documents
  where accountant_request_id is not null
  group by accountant_request_id
) as submissions
where request.id = submissions.accountant_request_id;

create or replace function public.mark_accountant_document_request_submitted()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.accountant_request_id is not null then
    update public.accountant_document_requests
    set status = 'submitted',
        submitted_at = coalesce(submitted_at, new.created_at),
        updated_at = now()
    where id = new.accountant_request_id
      and manager_id = new.manager_id
      and accountant_id = new.accountant_id
      and status in ('pending', 'submitted');
  end if;
  return new;
end;
$$;

revoke all on function public.mark_accountant_document_request_submitted() from public, anon, authenticated;

drop trigger if exists accountant_private_documents_mark_exact_request_submitted
  on public.accountant_private_documents;
create trigger accountant_private_documents_mark_exact_request_submitted
  after insert on public.accountant_private_documents
  for each row execute function public.mark_accountant_document_request_submitted();

alter table public.accountant_document_requests enable row level security;
revoke all on public.accountant_document_requests from public, anon, authenticated;
grant select on public.accountant_document_requests to authenticated;
grant all on public.accountant_document_requests to service_role;

drop policy if exists "Managers and assigned accountants view exact requests"
  on public.accountant_document_requests;
create policy "Managers and assigned accountants view exact requests"
  on public.accountant_document_requests
  for select
  to authenticated
  using (manager_id = (select auth.uid()) or accountant_id = (select auth.uid()));

grant select on public.accountant_private_documents to authenticated;
drop policy if exists "Managers and accountants view private document metadata"
  on public.accountant_private_documents;
create policy "Managers and accountants view private document metadata"
  on public.accountant_private_documents
  for select
  to authenticated
  using (manager_id = (select auth.uid()) or accountant_id = (select auth.uid()));

do $$
begin
  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'accountant_document_requests'
  ) then
    alter publication supabase_realtime add table public.accountant_document_requests;
  end if;
end;
$$;

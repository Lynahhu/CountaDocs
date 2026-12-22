create table if not exists public.accountant_document_request_assignments (
  id uuid primary key default gen_random_uuid(),
  manager_id uuid not null,
  accountant_id uuid not null,
  document_type text not null,
  assigned_by uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  unique (manager_id, accountant_id, document_type),
  foreign key (manager_id, accountant_id)
    references public.workspace_members (manager_id, user_id)
    on delete cascade
);

create index if not exists accountant_document_request_assignments_accountant_idx
  on public.accountant_document_request_assignments (manager_id, accountant_id);

alter table public.accountant_document_request_assignments enable row level security;
revoke all on public.accountant_document_request_assignments from public, anon, authenticated;
grant all on public.accountant_document_request_assignments to service_role;

create table if not exists public.workspace_document_type_catalogs (
  manager_id uuid primary key references public.managers(user_id) on delete cascade,
  legacy_imported boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.workspace_document_types (
  manager_id uuid not null references public.managers(user_id) on delete cascade,
  value text not null check (
    length(value) between 1 and 80
    and value ~ '^[a-z0-9]+(_[a-z0-9]+)*$'
  ),
  label text not null check (length(btrim(label)) between 1 and 40),
  description text check (description is null or length(description) <= 120),
  color text not null check (color in ('teal', 'blue', 'violet', 'amber')),
  is_default boolean not null default false,
  is_enabled boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (manager_id, value)
);

create unique index if not exists workspace_document_types_manager_label_idx
  on public.workspace_document_types (manager_id, lower(label));

create index if not exists workspace_document_types_manager_enabled_idx
  on public.workspace_document_types (manager_id, is_enabled, created_at);

alter table public.workspace_document_type_catalogs enable row level security;
alter table public.workspace_document_types enable row level security;
revoke all on public.workspace_document_type_catalogs from public, anon, authenticated;
revoke all on public.workspace_document_types from public, anon, authenticated;
grant all on public.workspace_document_type_catalogs to service_role;
grant all on public.workspace_document_types to service_role;

alter table public.accountant_private_documents
  drop constraint if exists accountant_private_documents_document_type_check;

alter table public.accountant_private_documents
  add constraint accountant_private_documents_document_type_check
  check (
    length(document_type) between 1 and 80
    and document_type ~ '^[a-z0-9]+(_[a-z0-9]+)*$'
  );

create table if not exists public.shared_links (
  code text primary key check (code ~ '^[A-Za-z0-9_-]{22}$'),
  storage_bucket text not null check (
    storage_bucket in ('client-documents', 'accountant-private-documents')
  ),
  file_path text not null,
  document_name text not null,
  created_by uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '7 days')
);

create index if not exists shared_links_expires_at_idx
  on public.shared_links (expires_at);

alter table public.shared_links enable row level security;
revoke all on public.shared_links from public, anon, authenticated;
grant all on public.shared_links to service_role;

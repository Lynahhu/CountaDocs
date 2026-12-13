create table if not exists public.accountant_private_documents (
  id uuid primary key default gen_random_uuid(),
  accountant_id uuid not null references auth.users(id) on delete cascade,
  document_type text not null check (
    document_type in ('bank_statements', 'invoices', 'tax_forms', 'payroll', 'receipts', 'other')
  ),
  storage_path text not null unique,
  file_name text not null,
  mime_type text not null,
  size_bytes bigint not null check (size_bytes > 0 and size_bytes <= 20971520),
  created_at timestamptz not null default now()
);

create index if not exists accountant_private_documents_owner_created_idx
  on public.accountant_private_documents (accountant_id, created_at desc);

alter table public.accountant_private_documents enable row level security;
revoke all on public.accountant_private_documents from public, anon, authenticated;
grant all on public.accountant_private_documents to service_role;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'accountant-private-documents',
  'accountant-private-documents',
  false,
  20971520,
  array[
    'application/pdf', 'image/jpeg', 'image/png', 'image/webp',
    'image/heic', 'text/csv', 'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ]
)
on conflict (id) do update
set public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

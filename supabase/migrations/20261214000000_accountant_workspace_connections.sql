-- Store permanent manager-generated invitation codes & QR codes and connect accountant documents to client requests.

alter table public.manager_accountant_invitations
  add column if not exists access_code text,
  add column if not exists qr_code text;

alter table public.workspace_members
  add column if not exists joined_access_code text,
  add column if not exists joined_qr_code text;

alter table public.accountant_private_documents
  add column if not exists manager_id uuid references auth.users(id) on delete set null,
  add column if not exists client_id text;

create index if not exists accountant_private_documents_manager_client_idx
  on public.accountant_private_documents (manager_id, client_id);

do $$
declare
  tbl text;
begin
  foreach tbl in array array[
    'workspace_document_types',
    'clients',
    'client_documents',
    'accountant_private_documents'
  ] loop
    if not exists (
      select 1
      from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = tbl
    ) then
      execute format('alter publication supabase_realtime add table public.%I', tbl);
    end if;
  end loop;
end;
$$;

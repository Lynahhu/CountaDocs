create or replace function public.reopen_accountant_document_request_after_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.accountant_request_id is not null then
    perform 1
    from public.accountant_document_requests as request
    where request.id = old.accountant_request_id
      and request.manager_id = old.manager_id
      and request.accountant_id = old.accountant_id
    for update;

    update public.accountant_document_requests as request
    set status = 'pending',
        submitted_at = null,
        updated_at = now()
    where request.id = old.accountant_request_id
      and request.manager_id = old.manager_id
      and request.accountant_id = old.accountant_id
      and request.status = 'submitted'
      and not exists (
        select 1
        from public.accountant_private_documents as document
        where document.accountant_request_id = old.accountant_request_id
          and document.manager_id = old.manager_id
          and document.accountant_id = old.accountant_id
      );
  end if;

  return old;
end;
$$;

revoke all on function public.reopen_accountant_document_request_after_delete() from public, anon, authenticated;

drop trigger if exists accountant_private_documents_reopen_empty_request
  on public.accountant_private_documents;
create trigger accountant_private_documents_reopen_empty_request
  after delete on public.accountant_private_documents
  for each row execute function public.reopen_accountant_document_request_after_delete();

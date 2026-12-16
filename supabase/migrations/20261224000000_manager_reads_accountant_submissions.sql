update public.accountant_private_documents as document
set manager_id = membership.manager_id
from public.workspace_members as membership
where document.manager_id is null
  and document.accountant_id = membership.user_id;

update public.accountant_private_documents as document
set request_id = request.id,
    submission_status = 'submitted'
from public.workspace_document_requests as request
where document.manager_id = request.manager_id
  and document.document_type = request.document_type
  and document.request_id is null;

update public.workspace_document_requests as request
set status = 'submitted',
    updated_at = now()
where request.status = 'pending'
  and exists (
    select 1
    from public.accountant_private_documents as document
    where document.request_id = request.id
      and document.submission_status = 'submitted'
  );

grant select on public.accountant_private_documents to authenticated;

drop policy if exists "Workspace members read accountant document metadata" on public.accountant_private_documents;
create policy "Workspace members read accountant document metadata"
  on public.accountant_private_documents
  for select
  to authenticated
  using (
    manager_id = auth.uid()
    or accountant_id = auth.uid()
  );

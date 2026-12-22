update public.workspace_document_types
set is_enabled = false,
    updated_at = now()
where value = 'other';

update public.workspace_document_types
set is_enabled = false,
    updated_at = now()
where lower(btrim(label)) = 'other';

alter table public.workspace_document_types
  add constraint workspace_document_types_other_disabled_check
  check ((value <> 'other' and lower(btrim(label)) <> 'other') or is_enabled = false);

update public.workspace_document_requests
set is_enabled = false,
    updated_at = now()
where document_type = 'other';

update public.workspace_document_requests
set is_enabled = false,
    updated_at = now()
where lower(btrim(label)) = 'other';

alter table public.workspace_document_requests
  add constraint workspace_document_requests_other_disabled_check
  check ((document_type <> 'other' and lower(btrim(label)) <> 'other') or is_enabled = false);

delete from public.accountant_document_request_assignments
where document_type = 'other';

delete from public.accountant_document_request_assignments as assignment
where assignment.document_type in (
  select type.value
  from public.workspace_document_types as type
  where lower(btrim(type.label)) = 'other'
);

alter table public.accountant_document_request_assignments
  add constraint accountant_document_request_assignments_no_other_check
  check (document_type <> 'other');

update public.accountant_document_requests
set status = 'cancelled',
    updated_at = now()
where document_type = 'other'
  and status = 'pending';

update public.accountant_document_requests
set status = 'cancelled',
    updated_at = now()
where lower(btrim(label)) = 'other'
  and status = 'pending';

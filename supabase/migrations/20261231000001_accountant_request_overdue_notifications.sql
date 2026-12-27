alter table public.accountant_document_requests
  add column if not exists overdue_notified_at timestamptz;

create index if not exists accountant_document_requests_overdue_pending_idx
  on public.accountant_document_requests (deadline_at)
  where overdue_notified_at is null
    and status <> 'cancelled';

create or replace function public.create_overdue_accountant_request_notifications(
  p_now timestamptz,
  p_limit integer default 50
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  created_count integer := 0;
begin
  with due_requests as materialized (
    select request.id
    from public.accountant_document_requests as request
    where request.deadline_at < p_now
      and request.overdue_notified_at is null
      and request.status <> 'cancelled'
      and (
        select count(*)
        from public.accountant_private_documents as document
        where document.accountant_request_id = request.id
          and document.manager_id = request.manager_id
          and document.accountant_id = request.accountant_id
      ) < request.required_document_count
    order by request.deadline_at
    for update of request skip locked
    limit least(greatest(coalesce(p_limit, 50), 1), 50)
  ),
  marked_requests as (
    update public.accountant_document_requests as request
    set overdue_notified_at = p_now
    from due_requests
    where request.id = due_requests.id
      and request.overdue_notified_at is null
    returning
      request.id,
      request.manager_id,
      request.accountant_id,
      request.label,
      request.deadline_at,
      request.required_document_count
  ),
  created_notifications as (
    insert into public.workspace_notifications (
      manager_id,
      recipient_id,
      sender_id,
      type,
      title,
      message,
      target_url
    )
    select
      request.manager_id,
      request.accountant_id,
      request.manager_id,
      'reminder',
      'Overdue documents',
      'Your documents for ' || request.label
        || ' were due on '
        || replace(
          to_char(request.deadline_at at time zone 'UTC', 'DD Mon YYYY, HH24:MI'),
          ', ',
          ',' || chr(160)
        )
        || '. Please upload the remaining '
        || greatest(
          request.required_document_count - (
            select count(*)::integer
            from public.accountant_private_documents as document
            where document.accountant_request_id = request.id
              and document.manager_id = request.manager_id
              and document.accountant_id = request.accountant_id
          ),
          0
        )::text
        || ' document(s).',
      '/accountant?workspaceId=' || request.manager_id::text || '&view=documents'
    from marked_requests as request
    returning id
  )
  select count(*)::integer
  into created_count
  from created_notifications;

  return created_count;
end;
$$;

revoke all on function public.create_overdue_accountant_request_notifications(timestamptz, integer)
  from public, anon, authenticated;
grant execute on function public.create_overdue_accountant_request_notifications(timestamptz, integer)
  to service_role;

notify pgrst, 'reload schema';

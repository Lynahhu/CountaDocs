alter table public.workspace_notifications
  add column if not exists web_push_status text,
  add column if not exists web_push_attempt_count integer not null default 0,
  add column if not exists web_push_claimed_at timestamptz,
  add column if not exists web_push_next_attempt_at timestamptz,
  add column if not exists web_push_last_error text;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'workspace_notifications_web_push_status_check'
      and conrelid = 'public.workspace_notifications'::regclass
  ) then
    alter table public.workspace_notifications
      add constraint workspace_notifications_web_push_status_check
      check (web_push_status is null or web_push_status in ('pending', 'processing', 'sent', 'skipped'));
  end if;
end;
$$;

create index if not exists workspace_notifications_web_push_pending_idx
  on public.workspace_notifications (web_push_next_attempt_at, created_at)
  where web_push_status in ('pending', 'processing');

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
      target_url,
      web_push_status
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
      '/accountant?workspaceId=' || request.manager_id::text || '&view=documents',
      'pending'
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

create or replace function public.claim_accountant_overdue_workspace_push_notifications(
  p_now timestamptz,
  p_limit integer default 10
)
returns table (
  id uuid,
  manager_id uuid,
  recipient_id uuid,
  title text,
  message text,
  type text,
  target_url text,
  attempt_count integer
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  return query
  with candidates as materialized (
    select notification.id
    from public.workspace_notifications as notification
    where (
      notification.web_push_status = 'pending'
      and coalesce(notification.web_push_next_attempt_at, p_now) <= p_now
    ) or (
      notification.web_push_status = 'processing'
      and notification.web_push_claimed_at < p_now - interval '5 minutes'
    )
    order by notification.created_at
    for update of notification skip locked
    limit least(greatest(coalesce(p_limit, 10), 1), 10)
  ),
  claimed_notifications as (
    update public.workspace_notifications as notification
    set web_push_status = 'processing',
        web_push_attempt_count = notification.web_push_attempt_count + 1,
        web_push_claimed_at = p_now,
        web_push_next_attempt_at = null
    from candidates
    where notification.id = candidates.id
    returning
      notification.id,
      notification.manager_id,
      notification.recipient_id,
      notification.title,
      notification.message,
      notification.type,
      notification.target_url,
      notification.web_push_attempt_count
  )
  select
    claimed.id,
    claimed.manager_id,
    claimed.recipient_id,
    claimed.title,
    claimed.message,
    claimed.type,
    claimed.target_url,
    claimed.web_push_attempt_count
  from claimed_notifications as claimed;
end;
$$;

revoke all on function public.claim_accountant_overdue_workspace_push_notifications(timestamptz, integer)
  from public, anon, authenticated;
grant execute on function public.claim_accountant_overdue_workspace_push_notifications(timestamptz, integer)
  to service_role;

notify pgrst, 'reload schema';

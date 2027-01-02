alter table public.workspace_notifications
  add column if not exists accountant_request_id uuid
    references public.accountant_document_requests(id) on delete set null;

alter table public.workspace_push_subscriptions
  add column if not exists role text;

update public.workspace_push_subscriptions
set role = case when user_id = manager_id then 'manager' else 'accountant' end
where role is null;

alter table public.workspace_push_subscriptions
  alter column role set not null,
  alter column role set default 'accountant';

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'workspace_push_subscriptions_role_check'
      and conrelid = 'public.workspace_push_subscriptions'::regclass
  ) then
    alter table public.workspace_push_subscriptions
      add constraint workspace_push_subscriptions_role_check
      check (role in ('manager', 'accountant'));
  end if;
end;
$$;

create or replace function public.set_workspace_push_subscription_role()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.role := case when new.user_id = new.manager_id then 'manager' else 'accountant' end;
  return new;
end;
$$;

drop trigger if exists set_workspace_push_subscription_role
  on public.workspace_push_subscriptions;
create trigger set_workspace_push_subscription_role
  before insert or update of manager_id, user_id, role
  on public.workspace_push_subscriptions
  for each row execute function public.set_workspace_push_subscription_role();

create index if not exists workspace_notifications_accountant_request_idx
  on public.workspace_notifications (accountant_request_id, recipient_id, type);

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
      accountant_request_id,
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
      request.id,
      'reminder',
      'Overdue: ' || request.label,
      'Documents are past due ('
        || to_char(request.deadline_at at time zone 'UTC', 'DD Mon YYYY')
        || '). Please upload them as soon as possible.',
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

with legacy_overdue as (
  select
    notification.id,
    notification.manager_id,
    notification.recipient_id,
    (regexp_match(
      notification.message,
      '^Your documents for (.+) were due on (.+)\. Please upload the remaining [0-9]+ document\(s\)\.$'
    ))[1] as request_label,
    (regexp_match(
      notification.message,
      '^Your documents for (.+) were due on (.+)\. Please upload the remaining [0-9]+ document\(s\)\.$'
    ))[2] as deadline_text
  from public.workspace_notifications as notification
  where notification.type = 'reminder'
    and notification.title = 'Overdue documents'
    and notification.message ~ '^Your documents for (.+) were due on (.+)\. Please upload the remaining [0-9]+ document\(s\)\.$'
),
matched_overdue as (
  select
    legacy.id,
    legacy.request_label,
    legacy.deadline_text,
    request.id as request_id
  from legacy_overdue as legacy
  left join lateral (
    select request.id
    from public.accountant_document_requests as request
    where request.manager_id = legacy.manager_id
      and request.accountant_id = legacy.recipient_id
      and request.label = legacy.request_label
    order by request.deadline_at desc, request.created_at desc
    limit 1
  ) as request on true
)
update public.workspace_notifications as notification
set accountant_request_id = coalesce(notification.accountant_request_id, matched.request_id),
    title = 'Overdue: ' || matched.request_label,
    message = 'Documents are past due (' || matched.deadline_text
      || '). Please upload them as soon as possible.'
from matched_overdue as matched
where notification.id = matched.id;

update public.workspace_notifications as notification
set accountant_request_id = (
  select request.id
  from public.accountant_document_requests as request
  where request.manager_id = notification.manager_id
    and request.accountant_id = notification.sender_id
    and notification.title = 'Overdue: ' || request.label
    and notification.message like '%'
      || to_char(request.deadline_at at time zone 'UTC', 'DD Mon YYYY')
      || ').'
  order by request.deadline_at desc, request.created_at desc
  limit 1
)
where notification.accountant_request_id is null
  and notification.type = 'reminder'
  and notification.recipient_id = notification.manager_id
  and notification.message ~ '\(due '
  and exists (
    select 1
    from public.accountant_document_requests as request
    where request.manager_id = notification.manager_id
      and request.accountant_id = notification.sender_id
      and notification.title = 'Overdue: ' || request.label
      and notification.message like '%'
        || to_char(request.deadline_at at time zone 'UTC', 'DD Mon YYYY')
        || ').'
  );

drop function if exists public.claim_accountant_overdue_workspace_push_notifications(timestamptz, integer);

create function public.claim_accountant_overdue_workspace_push_notifications(
  p_now timestamptz,
  p_limit integer default 10
)
returns table (
  id uuid,
  manager_id uuid,
  recipient_id uuid,
  accountant_request_id uuid,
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
      notification.accountant_request_id,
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
    claimed.accountant_request_id,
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

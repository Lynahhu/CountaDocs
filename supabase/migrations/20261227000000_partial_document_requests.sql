alter table public.accountant_document_requests
  add column if not exists required_document_count integer not null default 1
    check (required_document_count between 1 and 100);

update public.accountant_document_requests
set required_document_count = case btrim(label)
  when 'Monthly bookkeeping' then 8
  when 'Year-end tax preparation' then 12
  when 'Monthly payroll' then 5
  when 'New client onboarding' then 7
  else 1
end;

alter table public.workspace_notifications
  add column if not exists target_url text;

create or replace function public.client_request_required_document_count(p_document_set text)
returns integer
language sql
immutable
set search_path = ''
as $$
  select case btrim(coalesce(p_document_set, ''))
    when 'Monthly bookkeeping' then 8
    when 'Year-end tax preparation' then 12
    when 'Monthly payroll' then 5
    when 'New client onboarding' then 7
    else 1
  end;
$$;

revoke all on function public.client_request_required_document_count(text) from public, anon, authenticated;
grant execute on function public.client_request_required_document_count(text) to service_role;

update public.clients as client
set deadline_notification_status = 'pending',
    deadline_notification_claimed_at = null,
    deadline_notification_next_attempt_at = null,
    deadline_notification_last_error = null
where client.deadline_at <= now()
  and client.deadline_notification_status = 'skipped'
  and (
    select count(*)
    from public.client_documents as document
    where document.client_id = client.id
  ) < public.client_request_required_document_count(client.document_set);

update public.clients as client
set deadline_24h_reminder_status = 'pending',
    deadline_24h_reminder_claimed_at = null,
    deadline_24h_reminder_next_attempt_at = null,
    deadline_24h_reminder_last_error = null
where client.deadline_at > now()
  and client.deadline_at - interval '24 hours' <= now()
  and client.deadline_24h_reminder_status = 'skipped'
  and (
    select count(*)
    from public.client_documents as document
    where document.client_id = client.id
  ) < public.client_request_required_document_count(client.document_set);

update public.accountant_document_requests as request
set status = case
      when request.status = 'cancelled' then 'cancelled'
      when (
        select count(*)
        from public.accountant_private_documents as document
        where document.accountant_request_id = request.id
      ) >= request.required_document_count then 'submitted'
      else 'pending'
    end,
    submitted_at = case
      when request.status <> 'cancelled'
        and (
          select count(*)
          from public.accountant_private_documents as document
          where document.accountant_request_id = request.id
        ) >= request.required_document_count
      then (
        select document.created_at
        from public.accountant_private_documents as document
        where document.accountant_request_id = request.id
        order by document.created_at asc
        offset request.required_document_count - 1
        limit 1
      )
      else null
    end,
    updated_at = now();

create or replace function public.mark_accountant_document_request_submitted()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  required_count integer;
  request_status text;
  uploaded_count bigint;
begin
  if new.accountant_request_id is not null then
    select request.required_document_count, request.status
    into required_count, request_status
    from public.accountant_document_requests as request
    where request.id = new.accountant_request_id
      and request.manager_id = new.manager_id
      and request.accountant_id = new.accountant_id
    for update;

    if found and request_status <> 'cancelled' then
      select count(*)
      into uploaded_count
      from public.accountant_private_documents as document
      where document.accountant_request_id = new.accountant_request_id
        and document.manager_id = new.manager_id
        and document.accountant_id = new.accountant_id;

      update public.accountant_document_requests
      set status = case when uploaded_count >= required_count then 'submitted' else 'pending' end,
          submitted_at = case
            when uploaded_count >= required_count then coalesce(submitted_at, new.created_at)
            else null
          end,
          updated_at = now()
      where id = new.accountant_request_id
        and manager_id = new.manager_id
        and accountant_id = new.accountant_id;
    end if;
  end if;
  return new;
end;
$$;

revoke all on function public.mark_accountant_document_request_submitted() from public, anon, authenticated;

create or replace function public.claim_due_client_deadlines(p_now timestamptz, p_limit integer default 50)
returns table (
  client_id text,
  manager_id uuid,
  deadline_at timestamptz,
  attempt_count integer,
  notification_id uuid
)
language sql
security definer
set search_path = ''
as $$
  with due_clients as materialized (
    select client.id
    from public.clients as client
    where client.deadline_at <= p_now
      and (
        (
          client.deadline_notification_status = 'pending'
          and (
            client.deadline_notification_next_attempt_at is null
            or client.deadline_notification_next_attempt_at <= p_now
          )
        )
        or (
          client.deadline_notification_status = 'processing'
          and client.deadline_notification_claimed_at < p_now - interval '10 minutes'
        )
      )
      and (
        select count(*)
        from public.client_documents as document
        where document.client_id = client.id
      ) < public.client_request_required_document_count(client.document_set)
    order by client.deadline_at
    for update of client skip locked
    limit least(greatest(p_limit, 1), 50)
  )
  update public.clients as client
  set deadline_notification_status = 'processing',
      deadline_notification_attempt_count = client.deadline_notification_attempt_count + 1,
      deadline_notification_next_attempt_at = null,
      deadline_notification_claimed_at = p_now,
      deadline_notification_last_error = null
  from due_clients
  where client.id = due_clients.id
  returning
    client.id::text,
    client.manager_id,
    client.deadline_at,
    client.deadline_notification_attempt_count,
    client.deadline_notification_id;
$$;

revoke all on function public.claim_due_client_deadlines(timestamptz, integer) from public, anon, authenticated;
grant execute on function public.claim_due_client_deadlines(timestamptz, integer) to service_role;

create or replace function public.claim_due_client_deadline_reminders(p_now timestamptz, p_limit integer default 50)
returns table (
  client_id text,
  manager_id uuid,
  deadline_at timestamptz,
  deadline_timezone text,
  attempt_count integer,
  notification_id uuid
)
language sql
security definer
set search_path = ''
as $$
  with due_reminders as materialized (
    select client.id
    from public.clients as client
    where client.deadline_at is not null
      and client.deadline_at > p_now
      and client.deadline_at - interval '24 hours' <= p_now
      and (
        (
          client.deadline_24h_reminder_status = 'pending'
          and (
            client.deadline_24h_reminder_next_attempt_at is null
            or client.deadline_24h_reminder_next_attempt_at <= p_now
          )
        )
        or (
          client.deadline_24h_reminder_status = 'processing'
          and client.deadline_24h_reminder_claimed_at < p_now - interval '10 minutes'
        )
      )
      and (
        select count(*)
        from public.client_documents as document
        where document.client_id = client.id
      ) < public.client_request_required_document_count(client.document_set)
    order by client.deadline_at
    for update of client skip locked
    limit least(greatest(p_limit, 1), 50)
  )
  update public.clients as client
  set deadline_24h_reminder_status = 'processing',
      deadline_24h_reminder_attempt_count = client.deadline_24h_reminder_attempt_count + 1,
      deadline_24h_reminder_next_attempt_at = null,
      deadline_24h_reminder_claimed_at = p_now,
      deadline_24h_reminder_last_error = null
  from due_reminders
  where client.id = due_reminders.id
  returning
    client.id::text,
    client.manager_id,
    client.deadline_at,
    client.deadline_timezone,
    client.deadline_24h_reminder_attempt_count,
    client.deadline_24h_reminder_notification_id;
$$;

revoke all on function public.claim_due_client_deadline_reminders(timestamptz, integer) from public, anon, authenticated;
grant execute on function public.claim_due_client_deadline_reminders(timestamptz, integer) to service_role;

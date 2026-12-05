alter table public.clients
  add column if not exists deadline_timezone text,
  add column if not exists deadline_24h_reminder_status text,
  add column if not exists deadline_24h_reminder_attempt_count integer not null default 0,
  add column if not exists deadline_24h_reminder_next_attempt_at timestamptz,
  add column if not exists deadline_24h_reminder_claimed_at timestamptz,
  add column if not exists deadline_24h_reminder_sent_at timestamptz,
  add column if not exists deadline_24h_reminder_last_error text,
  add column if not exists deadline_24h_reminder_notification_id uuid references public.client_notifications(id) on delete set null;

alter table public.clients
  drop constraint if exists clients_deadline_24h_reminder_status_check,
  add constraint clients_deadline_24h_reminder_status_check
    check (
      deadline_24h_reminder_status is null
      or deadline_24h_reminder_status in ('pending', 'processing', 'sent', 'failed', 'skipped')
    ),
  drop constraint if exists clients_deadline_24h_reminder_attempt_count_check,
  add constraint clients_deadline_24h_reminder_attempt_count_check
    check (deadline_24h_reminder_attempt_count >= 0);

create index if not exists clients_due_deadline_24h_reminders_idx
  on public.clients (deadline_at, deadline_24h_reminder_next_attempt_at)
  where deadline_24h_reminder_status in ('pending', 'processing');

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
      and not exists (
        select 1
        from public.client_documents as document
        where document.client_id = client.id
      )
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

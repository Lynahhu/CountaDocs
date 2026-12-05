alter table public.clients
  add column if not exists deadline_at timestamptz,
  add column if not exists deadline_notification_status text,
  add column if not exists deadline_notification_attempt_count integer not null default 0,
  add column if not exists deadline_notification_next_attempt_at timestamptz,
  add column if not exists deadline_notification_claimed_at timestamptz,
  add column if not exists deadline_notification_sent_at timestamptz,
  add column if not exists deadline_notification_last_error text,
  add column if not exists deadline_notification_id uuid references public.client_notifications(id) on delete set null;

alter table public.clients
  drop constraint if exists clients_deadline_notification_status_check,
  add constraint clients_deadline_notification_status_check
    check (
      deadline_notification_status is null
      or deadline_notification_status in ('pending', 'processing', 'sent', 'failed', 'skipped')
    ),
  drop constraint if exists clients_deadline_notification_attempt_count_check,
  add constraint clients_deadline_notification_attempt_count_check
    check (deadline_notification_attempt_count >= 0);

create index if not exists clients_due_deadline_notifications_idx
  on public.clients (deadline_at, deadline_notification_next_attempt_at)
  where deadline_notification_status in ('pending', 'processing');

do $$
begin
  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'clients'
  ) then
    alter publication supabase_realtime add table public.clients;
  end if;
end;
$$;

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

create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;

select cron.unschedule(jobid)
from cron.job
where jobname = 'dispatch-scheduled-client-reminders';

select cron.unschedule(jobid)
from cron.job
where jobname = 'dispatch-client-deadline-notifications';

select cron.schedule(
  'dispatch-client-deadline-notifications',
  '* * * * *',
  $schedule$
    select case
      when secrets.project_url is not null
        and secrets.api_secret is not null
        and secrets.cron_secret is not null
      then net.http_post(
        url := rtrim(secrets.project_url, '/') || '/functions/v1/send-client-deadline-notifications',
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'apikey', secrets.api_secret,
          'x-client-deadline-cron-secret', secrets.cron_secret
        ),
        body := '{}'::jsonb
      )
      else null
    end
    from (
      select
        max(decrypted_secret) filter (where name = 'client_deadline_project_url') as project_url,
        max(decrypted_secret) filter (where name = 'client_deadline_api_secret') as api_secret,
        max(decrypted_secret) filter (where name = 'client_deadline_cron_secret') as cron_secret
      from vault.decrypted_secrets
    ) as secrets;
  $schedule$
);

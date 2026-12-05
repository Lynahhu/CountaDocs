alter table public.client_reminders
  add column if not exists status text,
  add column if not exists attempt_count integer not null default 0,
  add column if not exists next_attempt_at timestamptz,
  add column if not exists locked_at timestamptz,
  add column if not exists sent_at timestamptz,
  add column if not exists completed_at timestamptz,
  add column if not exists last_error text,
  add column if not exists notification_id uuid references public.client_notifications(id) on delete set null,
  add column if not exists expo_tickets jsonb not null default '[]'::jsonb,
  add column if not exists push_target_count integer not null default 0,
  add column if not exists push_accepted_count integer not null default 0;

update public.client_reminders
set status = 'legacy_saved',
    last_error = 'Saved before scheduled push delivery was enabled; this reminder was not sent.'
where status is null;

alter table public.client_reminders
  alter column status set default 'pending',
  alter column status set not null;

alter table public.client_reminders
  drop constraint if exists client_reminders_status_check,
  add constraint client_reminders_status_check
    check (status in (
      'legacy_saved',
      'pending',
      'processing',
      'awaiting_receipts',
      'sent',
      'partial',
      'failed',
      'cancelled'
    )),
  drop constraint if exists client_reminders_attempt_count_check,
  add constraint client_reminders_attempt_count_check check (attempt_count >= 0),
  drop constraint if exists client_reminders_push_target_count_check,
  add constraint client_reminders_push_target_count_check check (push_target_count >= 0),
  drop constraint if exists client_reminders_push_accepted_count_check,
  add constraint client_reminders_push_accepted_count_check check (push_accepted_count >= 0),
  drop constraint if exists client_reminders_message_check,
  add constraint client_reminders_message_check
    check (char_length(btrim(message)) between 1 and 500) not valid;

create index if not exists client_reminders_due_idx
  on public.client_reminders (scheduled_at, next_attempt_at)
  where status in ('pending', 'processing');

create index if not exists client_reminders_receipts_idx
  on public.client_reminders (sent_at)
  where status = 'awaiting_receipts';

create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;

select cron.unschedule(jobid)
from cron.job
where jobname = 'dispatch-scheduled-client-reminders';

select cron.schedule(
  'dispatch-scheduled-client-reminders',
  '* * * * *',
  $schedule$
    select case
      when secrets.project_url is not null
        and secrets.api_secret is not null
        and secrets.cron_secret is not null
      then net.http_post(
        url := rtrim(secrets.project_url, '/') || '/functions/v1/send-scheduled-client-reminders',
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'apikey', secrets.api_secret,
          'x-client-reminder-cron-secret', secrets.cron_secret
        ),
        body := '{}'::jsonb
      )
      else null
    end
    from (
      select
        max(decrypted_secret) filter (where name = 'client_reminder_project_url') as project_url,
        max(decrypted_secret) filter (where name = 'client_reminder_api_secret') as api_secret,
        max(decrypted_secret) filter (where name = 'client_reminder_cron_secret') as cron_secret
      from vault.decrypted_secrets
    ) as secrets;
  $schedule$
);

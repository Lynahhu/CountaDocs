alter table public.workspace_subscriptions
  add column if not exists is_trial boolean not null default false;

create unique index if not exists workspace_subscriptions_single_trial_email_idx
  on public.workspace_subscriptions (lower(email))
  where is_trial and email is not null;

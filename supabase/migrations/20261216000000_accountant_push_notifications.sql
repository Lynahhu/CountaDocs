alter table public.workspace_notifications
  drop constraint if exists workspace_notifications_type_check;

alter table public.workspace_notifications
  add constraint workspace_notifications_type_check
  check (type in ('message', 'nudge', 'reminder', 'update', 'file'));

create table if not exists public.workspace_push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  manager_id uuid not null references public.managers(user_id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  endpoint text not null check (length(endpoint) between 1 and 2048),
  p256dh text not null,
  auth text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (endpoint, manager_id)
);

create index if not exists workspace_push_subscriptions_user_manager_idx
  on public.workspace_push_subscriptions (user_id, manager_id);

alter table public.workspace_push_subscriptions enable row level security;
revoke all on public.workspace_push_subscriptions from public, anon, authenticated;
grant all on public.workspace_push_subscriptions to service_role;

notify pgrst, 'reload schema';

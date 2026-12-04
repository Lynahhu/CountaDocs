create table if not exists public.workspace_subscriptions (
  checkout_id text primary key,
  email text not null,
  plan text not null check (plan in ('starter', 'pro')),
  billing_cycle text not null check (billing_cycle in ('monthly', 'yearly')),
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);

create index if not exists idx_workspace_subscriptions_email_active_expiry
  on public.workspace_subscriptions (email, is_active, expires_at desc, created_at desc);

alter table public.workspace_subscriptions enable row level security;

drop policy if exists "Users can view subscriptions matching their email" on public.workspace_subscriptions;
create policy "Users can view subscriptions matching their email"
  on public.workspace_subscriptions
  for select
  to authenticated
  using (lower(email) = lower(coalesce((select auth.jwt() ->> 'email'), '')));

revoke all on public.workspace_subscriptions from anon, authenticated;
grant select on public.workspace_subscriptions to authenticated;
grant all on public.workspace_subscriptions to service_role;

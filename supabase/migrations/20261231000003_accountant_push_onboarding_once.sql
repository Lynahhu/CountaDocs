alter table public.workspace_members
  add column if not exists push_onboarding_seen_at timestamptz default now();

alter table public.workspace_members
  alter column push_onboarding_seen_at drop default;

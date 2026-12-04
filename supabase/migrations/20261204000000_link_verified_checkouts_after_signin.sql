alter table public.workspace_subscriptions
  alter column email drop not null,
  add column if not exists claim_token_hash text;

alter table public.workspace_subscriptions
  drop constraint if exists workspace_subscriptions_email_or_claim_token_check;

alter table public.workspace_subscriptions
  add constraint workspace_subscriptions_email_or_claim_token_check
  check (email is not null or claim_token_hash is not null);

alter table public.workspace_subscriptions
  drop constraint if exists workspace_subscriptions_claim_token_hash_format_check;

alter table public.workspace_subscriptions
  add constraint workspace_subscriptions_claim_token_hash_format_check
  check (claim_token_hash is null or claim_token_hash ~ '^[0-9a-f]{64}$');

create unique index if not exists idx_workspace_subscriptions_claim_token_hash
  on public.workspace_subscriptions (claim_token_hash)
  where claim_token_hash is not null;

revoke all on public.workspace_subscriptions from anon, authenticated;
grant select (email, plan, is_active, created_at, expires_at)
  on public.workspace_subscriptions to authenticated;
grant all on public.workspace_subscriptions to service_role;

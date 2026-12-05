create table if not exists public.client_reminders (
  id uuid primary key default gen_random_uuid(),
  manager_id uuid not null references auth.users(id) on delete cascade,
  client_id text not null,
  scheduled_at timestamptz not null,
  message text not null check (char_length(btrim(message)) between 1 and 2000),
  created_at timestamptz not null default now()
);

create index if not exists client_reminders_manager_client_scheduled_idx
  on public.client_reminders (manager_id, client_id, scheduled_at);

alter table public.client_reminders enable row level security;
revoke all on table public.client_reminders from public, anon, authenticated;
grant all on table public.client_reminders to service_role;

create or replace function public.delete_client_reminders_for_client()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.client_reminders
  where manager_id = old.manager_id
    and client_id = old.id::text;
  return old;
end;
$$;

revoke all on function public.delete_client_reminders_for_client() from public, anon, authenticated;

drop trigger if exists delete_client_reminders_after_client_delete on public.clients;
create trigger delete_client_reminders_after_client_delete
  after delete on public.clients
  for each row execute function public.delete_client_reminders_for_client();

-- Ensure every manager workspace has one shared conversation record and both
-- manager and accountants share read/insert/update access in workspace_messages.

insert into public.workspace_conversations (manager_id)
select manager.user_id
from public.managers as manager
on conflict (manager_id) do nothing;

create or replace function public.is_workspace_member(p_manager_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select (select auth.uid()) is not null
    and p_manager_id is not null
    and (
      p_manager_id = (select auth.uid())
      or exists (
        select 1
        from public.workspace_members as member
        where member.manager_id = p_manager_id
          and member.user_id = (select auth.uid())
      )
    );
$$;

revoke all on function public.is_workspace_member(uuid) from public, anon;
grant execute on function public.is_workspace_member(uuid) to authenticated, service_role;

create or replace function public.validate_workspace_message_sender()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  conversation_manager_id uuid;
begin
  select conversation.manager_id
    into conversation_manager_id
  from public.workspace_conversations as conversation
  where conversation.id = new.conversation_id;

  if conversation_manager_id is null or conversation_manager_id <> new.manager_id then
    raise exception 'The conversation does not belong to this workspace';
  end if;

  if new.sender_id = conversation_manager_id then
    -- Preserve explicit 'manager' or 'accountant' attribution when the same
    -- verified account opens both Manager and Accountant workspaces.
    if coalesce(new.sender_role, '') = 'accountant' then
      new.sender_role = 'accountant';
    else
      new.sender_role = 'manager';
    end if;
  elsif exists (
    select 1
    from public.workspace_members as member
    where member.manager_id = conversation_manager_id
      and member.user_id = new.sender_id
  ) then
    new.sender_role = 'accountant';
  else
    raise exception 'The message sender is not a workspace member';
  end if;

  return new;
end;
$$;

revoke all on function public.validate_workspace_message_sender() from public, anon, authenticated;

grant select on public.workspace_conversations to authenticated;
grant select, insert, update on public.workspace_messages to authenticated;

drop policy if exists "Workspace members view team conversation" on public.workspace_conversations;
create policy "Workspace members view team conversation"
  on public.workspace_conversations
  for select
  to authenticated
  using ((select public.is_workspace_member(manager_id)));

drop policy if exists "Workspace members read team messages" on public.workspace_messages;
create policy "Workspace members read team messages"
  on public.workspace_messages
  for select
  to authenticated
  using ((select public.is_workspace_member(manager_id)));

drop policy if exists "Workspace members send team messages" on public.workspace_messages;
create policy "Workspace members send team messages"
  on public.workspace_messages
  for insert
  to authenticated
  with check (
    sender_id = (select auth.uid())
    and (select public.is_workspace_member(manager_id))
  );

drop policy if exists "Workspace members edit own team messages" on public.workspace_messages;
create policy "Workspace members edit own team messages"
  on public.workspace_messages
  for update
  to authenticated
  using (
    sender_id = (select auth.uid())
    and (select public.is_workspace_member(manager_id))
  )
  with check (
    sender_id = (select auth.uid())
    and (select public.is_workspace_member(manager_id))
  );

alter table public.workspace_conversations replica identity full;
alter table public.workspace_messages replica identity full;
alter table public.workspace_notifications replica identity full;
alter table public.conversations replica identity full;
alter table public.client_messages replica identity full;

drop policy if exists "Workspace accountants read matching client conversations" on public.conversations;
create policy "Workspace accountants read matching client conversations"
  on public.conversations
  for select
  to authenticated
  using (
    (select public.is_workspace_member(manager_id))
    and exists (
      select 1
      from public.clients as client
      where client.id = conversations.client_id
        and client.manager_id = conversations.manager_id
        and (
          conversations.manager_id = (select auth.uid())
          or lower(btrim(coalesce(client.email, ''))) = lower(btrim(coalesce((select auth.jwt() ->> 'email'), '')))
        )
    )
  );

drop policy if exists "Workspace accountants read matching client messages" on public.client_messages;
create policy "Workspace accountants read matching client messages"
  on public.client_messages
  for select
  to authenticated
  using (
    exists (
      select 1
      from public.conversations as conversation
      join public.clients as client on client.id = conversation.client_id
      where conversation.id = client_messages.conversation_id
        and conversation.client_id = client_messages.client_id
        and (select public.is_workspace_member(conversation.manager_id))
        and (
          conversation.manager_id = (select auth.uid())
          or lower(btrim(coalesce(client.email, ''))) = lower(btrim(coalesce((select auth.jwt() ->> 'email'), '')))
        )
    )
  );

do $$
declare
  table_name text;
begin
  foreach table_name in array array[
    'workspace_conversations',
    'workspace_messages',
    'workspace_message_reads',
    'workspace_notifications',
    'conversations',
    'client_messages'
  ] loop
    if not exists (
      select 1
      from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = table_name
    ) then
      execute format('alter publication supabase_realtime add table public.%I', table_name);
    end if;
  end loop;
end;
$$;

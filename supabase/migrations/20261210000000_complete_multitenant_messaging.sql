-- Explicit manager and conversation records preserve multitenant boundaries
-- while reusing the existing client and client_messages tables.

create table if not exists public.managers (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references auth.users(id) on delete cascade,
  name text not null default '',
  created_at timestamptz not null default now()
);

insert into public.managers (user_id, name)
select distinct
  client.manager_id,
  coalesce(auth_user.raw_user_meta_data ->> 'name', '')
from public.clients as client
join auth.users as auth_user on auth_user.id = client.manager_id
on conflict (user_id) do nothing;

insert into public.managers (user_id, name)
select distinct
  code.manager_id,
  coalesce(auth_user.raw_user_meta_data ->> 'name', '')
from public.workspace_codes as code
join auth.users as auth_user on auth_user.id = code.manager_id
on conflict (user_id) do nothing;

insert into public.managers (user_id, name)
select auth_user.id, coalesce(auth_user.raw_user_meta_data ->> 'name', '')
from public.manager_email_allowlist as allowlist
join auth.users as auth_user on lower(auth_user.email) = allowlist.email
on conflict (user_id) do nothing;

alter table public.managers enable row level security;
revoke all on public.managers from public, anon, authenticated;
grant select on public.managers to authenticated;
grant all on public.managers to service_role;

drop policy if exists "Managers view their manager record" on public.managers;
create policy "Managers view their manager record"
  on public.managers
  for select
  to authenticated
  using (user_id = (select auth.uid()));

create or replace function public.ensure_manager_record()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (
    select 1
    from public.manager_email_allowlist as allowlist
    where allowlist.email = lower(coalesce(new.email, ''))
  ) then
    insert into public.managers (user_id, name)
    values (
      new.id,
      coalesce(new.raw_user_meta_data ->> 'name', '')
    )
    on conflict (user_id) do update
      set name = case
        when public.managers.name = '' then excluded.name
        else public.managers.name
      end;
  end if;
  return new;
end;
$$;

revoke all on function public.ensure_manager_record() from public, anon, authenticated;
drop trigger if exists auth_users_ensure_manager_record on auth.users;
create trigger auth_users_ensure_manager_record
  after insert on auth.users
  for each row execute function public.ensure_manager_record();

create or replace function public.ensure_manager_for_allowlisted_email()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.managers (user_id, name)
  select auth_user.id, coalesce(auth_user.raw_user_meta_data ->> 'name', '')
  from auth.users as auth_user
  where lower(auth_user.email) = new.email
  on conflict (user_id) do nothing;
  return new;
end;
$$;

revoke all on function public.ensure_manager_for_allowlisted_email() from public, anon, authenticated;
drop trigger if exists manager_allowlist_ensure_manager_record on public.manager_email_allowlist;
create trigger manager_allowlist_ensure_manager_record
  after insert on public.manager_email_allowlist
  for each row execute function public.ensure_manager_for_allowlisted_email();

do $$
declare
  client_id_type text;
begin
  if to_regclass('public.conversations') is null then
    select format_type(attribute.atttypid, attribute.atttypmod)
    into client_id_type
    from pg_attribute as attribute
    where attribute.attrelid = 'public.clients'::regclass
      and attribute.attname = 'id'
      and not attribute.attisdropped;

    if client_id_type is null then
      raise exception 'Could not determine public.clients.id type';
    end if;

    execute format(
      'create table public.conversations (
        id uuid primary key default gen_random_uuid(),
        manager_id uuid not null references public.managers(user_id) on delete cascade,
        client_id %s not null unique references public.clients(id) on delete cascade,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now()
      )',
      client_id_type
    );
  end if;
end;
$$;

insert into public.conversations (manager_id, client_id, created_at)
select client.manager_id, client.id, client.created_at
from public.clients as client
on conflict (client_id) do update
  set manager_id = excluded.manager_id;

update public.conversations as conversation
set updated_at = coalesce(
  (select max(message.created_at)
   from public.client_messages as message
   where message.client_id = conversation.client_id),
  conversation.created_at
);

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'clients_manager_record_fkey'
      and conrelid = 'public.clients'::regclass
  ) then
    alter table public.clients
      add constraint clients_manager_record_fkey
      foreign key (manager_id)
      references public.managers(user_id)
      on delete cascade;
  end if;
end;
$$;

create or replace function public.ensure_manager_before_client_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.managers (user_id, name)
  select auth_user.id, coalesce(auth_user.raw_user_meta_data ->> 'name', '')
  from auth.users as auth_user
  where auth_user.id = new.manager_id
  on conflict (user_id) do nothing;
  return new;
end;
$$;

revoke all on function public.ensure_manager_before_client_insert() from public, anon, authenticated;
drop trigger if exists clients_ensure_manager_record on public.clients;
create trigger clients_ensure_manager_record
  before insert on public.clients
  for each row execute function public.ensure_manager_before_client_insert();

create or replace function public.create_conversation_for_client()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.conversations (manager_id, client_id)
  values (new.manager_id, new.id)
  on conflict (client_id) do nothing;
  return new;
end;
$$;

revoke all on function public.create_conversation_for_client() from public, anon, authenticated;
drop trigger if exists clients_create_conversation on public.clients;
create trigger clients_create_conversation
  after insert on public.clients
  for each row execute function public.create_conversation_for_client();

create index if not exists conversations_manager_updated_idx
  on public.conversations (manager_id, updated_at desc);

alter table public.conversations enable row level security;
revoke all on public.conversations from public, anon, authenticated;
grant select on public.conversations to authenticated;
grant all on public.conversations to service_role;

drop policy if exists "Managers view own conversations" on public.conversations;
create policy "Managers view own conversations"
  on public.conversations
  for select
  to authenticated
  using (
    manager_id = (select auth.uid())
    and (select public.is_authorized_manager())
  );

drop policy if exists "Clients view own conversations" on public.conversations;
create policy "Clients view own conversations"
  on public.conversations
  for select
  to authenticated
  using (
    exists (
      select 1
      from public.client_members as member
      where member.client_id = conversations.client_id
        and member.user_id = (select auth.uid())
    )
  );

alter table public.client_messages
  add column if not exists conversation_id uuid references public.conversations(id) on delete cascade,
  add column if not exists sender_type text,
  add column if not exists content text,
  add column if not exists is_read boolean not null default false;

drop trigger if exists client_messages_enforce_update_permissions on public.client_messages;

update public.client_messages as message
set conversation_id = conversation.id
from public.conversations as conversation
where conversation.client_id = message.client_id
  and message.conversation_id is null;

update public.client_messages
set sender_type = case
  when sender_role = 'manager' or sender_role = 'accountant' then 'manager'
  else 'client'
end
where sender_type is null;

update public.client_messages
set content = body
where content is null;

update public.client_messages
set is_read = case
  when sender_role = 'manager' or sender_role = 'accountant' then client_read_at is not null
  else manager_read_at is not null
end;

alter table public.client_messages
  alter column conversation_id set not null,
  alter column sender_type set not null,
  alter column content set not null;

alter table public.client_messages
  drop constraint if exists client_messages_sender_type_check,
  add constraint client_messages_sender_type_check
  check (sender_type in ('manager', 'client'));

create index if not exists client_messages_conversation_created_idx
  on public.client_messages (conversation_id, created_at);

create or replace function public.sync_client_message_compatibility()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  conversation_record record;
begin
  if new.conversation_id is null then
    select *
    into conversation_record
    from public.conversations
    where client_id = new.client_id;

    if conversation_record.id is null then
      raise exception 'No conversation exists for this client';
    end if;
    new.conversation_id = conversation_record.id;
  end if;

  if not exists (
    select 1
    from public.conversations as conversation
    where conversation.id = new.conversation_id
      and conversation.client_id = new.client_id
  ) then
    raise exception 'Message conversation does not match its client';
  end if;

  if new.sender_type is null and new.sender_role is not null then
    new.sender_type = case
      when new.sender_role = 'manager' or new.sender_role = 'accountant' then 'manager'
      else 'client'
    end;
  elsif new.sender_role is null and new.sender_type is not null then
    new.sender_role = new.sender_type;
  end if;

  if new.sender_type in ('manager', 'accountant') then
    new.sender_type = 'manager';
  end if;

  if new.sender_role in ('manager', 'accountant') then
    new.sender_role = 'manager';
  end if;

  if new.sender_type is null or new.sender_type not in ('manager', 'client') then
    raise exception 'Invalid message sender type';
  end if;
  if new.sender_role is distinct from new.sender_type then
    raise exception 'Message sender role does not match sender type';
  end if;

  if new.body is null and new.content is not null then
    new.body = new.content;
  elsif new.content is null and new.body is not null then
    new.content = new.body;
  elsif new.body is not null and new.content is not null and btrim(new.body) <> btrim(new.content) then
    new.body = new.content;
  end if;

  if new.body is null or char_length(btrim(new.body)) < 1 or char_length(new.body) > 4000 then
    raise exception 'Message content must contain between 1 and 4,000 characters';
  end if;

  new.body = btrim(new.body);
  new.content = new.body;

  if new.sender_type = 'manager' then
    new.is_read = new.client_read_at is not null;
  else
    new.is_read = new.manager_read_at is not null;
  end if;

  return new;
end;
$$;

revoke all on function public.sync_client_message_compatibility() from public, anon, authenticated;
drop trigger if exists client_messages_sync_compatibility on public.client_messages;
create trigger client_messages_sync_compatibility
  before insert or update on public.client_messages
  for each row execute function public.sync_client_message_compatibility();

create or replace function public.touch_conversation_on_message()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if TG_OP = 'DELETE' then
    update public.conversations
    set updated_at = now()
    where id = old.conversation_id;
    return old;
  end if;

  update public.conversations
  set updated_at = now()
  where id = new.conversation_id;
  return new;
end;
$$;

revoke all on function public.touch_conversation_on_message() from public, anon, authenticated;
drop trigger if exists client_messages_touch_conversation on public.client_messages;
create trigger client_messages_touch_conversation
  after insert or update or delete on public.client_messages
  for each row execute function public.touch_conversation_on_message();

-- A user may belong to one manager workspace at a time.
create or replace function public.enforce_client_membership_manager_boundary()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  new_manager_id uuid;
begin
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(new.user_id::text, 0)
  );

  select client.manager_id
  into new_manager_id
  from public.clients as client
  where client.id = new.client_id;

  if new_manager_id is null then
    raise exception 'Client workspace not found';
  end if;

  if exists (
    select 1
    from public.client_members as existing_member
    join public.clients as existing_client on existing_client.id = existing_member.client_id
    where existing_member.user_id = new.user_id
      and existing_client.manager_id is distinct from new_manager_id
  ) then
    raise exception 'Client account is already associated with another manager';
  end if;

  return new;
end;
$$;

revoke all on function public.enforce_client_membership_manager_boundary() from public, anon, authenticated;
drop trigger if exists client_members_enforce_manager_boundary on public.client_members;
create trigger client_members_enforce_manager_boundary
  before insert or update on public.client_members
  for each row execute function public.enforce_client_membership_manager_boundary();

-- Prevent reassignment of a client to another manager through normal application access.
create or replace function public.enforce_client_manager_immutability()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.manager_id is distinct from old.manager_id then
    raise exception 'Client reassignment is not enabled';
  end if;
  return new;
end;
$$;

revoke all on function public.enforce_client_manager_immutability() from public, anon, authenticated;
drop trigger if exists clients_enforce_manager_immutability on public.clients;
create trigger clients_enforce_manager_immutability
  before update of manager_id on public.clients
  for each row execute function public.enforce_client_manager_immutability();

create or replace function public.enforce_client_message_update_permissions()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if (select auth.role()) = 'service_role' then
    return new;
  end if;

  if new.conversation_id is distinct from old.conversation_id
    or new.client_id is distinct from old.client_id
    or new.sender_id is distinct from old.sender_id
    or new.sender_role is distinct from old.sender_role
    or new.sender_type is distinct from old.sender_type
  then
    raise exception 'Message ownership fields cannot be changed';
  end if;

  if new.pinned_at is distinct from old.pinned_at then
    if not (select public.is_authorized_manager())
      or not exists (
        select 1
        from public.conversations as conversation
        where conversation.id = new.conversation_id
          and conversation.manager_id = (select auth.uid())
      )
    then
      raise exception 'Only the owning manager can update message pins';
    end if;
  end if;

  if new.reply_to_message_id is distinct from old.reply_to_message_id
    or new.forwarded_from_message_id is distinct from old.forwarded_from_message_id
  then
    if new.sender_type <> 'manager'
      or new.sender_id <> (select auth.uid())
      or not (select public.is_authorized_manager())
      or not exists (
        select 1
        from public.conversations as conversation
        where conversation.id = new.conversation_id
          and conversation.manager_id = (select auth.uid())
      )
    then
      raise exception 'Only the owning manager can update message actions';
    end if;
  end if;

  if new.body is distinct from old.body or new.content is distinct from old.content then
    if new.sender_type <> 'manager'
      or new.sender_id <> (select auth.uid())
      or not (select public.is_authorized_manager())
      or not exists (
        select 1
        from public.conversations as conversation
        where conversation.id = new.conversation_id
          and conversation.manager_id = (select auth.uid())
      )
    then
      raise exception 'Only the owning manager can edit message content';
    end if;
  end if;

  if new.manager_read_at is distinct from old.manager_read_at then
    if new.manager_read_at is null
      or new.sender_type <> 'client'
      or not exists (
        select 1
        from public.conversations as conversation
        where conversation.id = new.conversation_id
          and conversation.manager_id = (select auth.uid())
      )
      or not (select public.is_authorized_manager())
    then
      raise exception 'Only the owning manager can mark client messages as read';
    end if;
  end if;

  if new.client_read_at is distinct from old.client_read_at then
    if new.client_read_at is null
      or new.sender_type <> 'manager'
      or not exists (
        select 1
        from public.client_members as member
        where member.client_id = new.client_id
          and member.user_id = (select auth.uid())
      )
    then
      raise exception 'Only the linked client can mark manager messages as read';
    end if;
  end if;

  return new;
end;
$$;

revoke all on function public.enforce_client_message_update_permissions() from public, anon, authenticated;
drop trigger if exists client_messages_enforce_update_permissions on public.client_messages;
create trigger client_messages_enforce_update_permissions
  before update on public.client_messages
  for each row execute function public.enforce_client_message_update_permissions();

revoke all on public.client_messages from public, anon, authenticated;
grant select on public.client_messages to authenticated;
grant insert (
  conversation_id,
  client_id,
  sender_id,
  sender_role,
  sender_type,
  body,
  content,
  reply_to_message_id,
  forwarded_from_message_id
) on public.client_messages to authenticated;
grant update (
  body,
  content,
  manager_read_at,
  client_read_at,
  is_read,
  pinned_at,
  reply_to_message_id,
  forwarded_from_message_id
) on public.client_messages to authenticated;
grant delete on public.client_messages to authenticated;
grant all on public.client_messages to service_role;
alter table public.client_messages enable row level security;

drop policy if exists "members and managers read messages" on public.client_messages;
drop policy if exists "managers send messages" on public.client_messages;
drop policy if exists "members send messages" on public.client_messages;
drop policy if exists "Allow authenticated users full access to client_messages" on public.client_messages;
drop policy if exists "Workspace members view client messages" on public.client_messages;
create policy "Workspace members view client messages"
  on public.client_messages
  for select
  to authenticated
  using (
    exists (
      select 1
      from public.conversations as conversation
      where conversation.id = client_messages.conversation_id
        and conversation.manager_id = (select auth.uid())
        and (select public.is_authorized_manager())
    )
    or exists (
      select 1
      from public.client_members as member
      where member.client_id = client_messages.client_id
        and member.user_id = (select auth.uid())
    )
  );

drop policy if exists "Workspace members send client messages" on public.client_messages;
create policy "Workspace members send client messages"
  on public.client_messages
  for insert
  to authenticated
  with check (
    sender_id = (select auth.uid())
    and exists (
      select 1
      from public.conversations as conversation
      where conversation.client_id = client_messages.client_id
        and (
          client_messages.conversation_id is null
          or conversation.id = client_messages.conversation_id
        )
        and (
          (
            client_messages.sender_type = 'manager'
            and conversation.manager_id = (select auth.uid())
            and (select public.is_authorized_manager())
          )
          or (
            client_messages.sender_type = 'client'
            and exists (
              select 1
              from public.client_members as member
              where member.client_id = conversation.client_id
                and member.user_id = (select auth.uid())
            )
          )
        )
    )
  );

drop policy if exists "Workspace members update client message read status" on public.client_messages;
create policy "Workspace members update client message read status"
  on public.client_messages
  for update
  to authenticated
  using (
    exists (
      select 1
      from public.conversations as conversation
      where conversation.id = client_messages.conversation_id
        and (
          (
            conversation.manager_id = (select auth.uid())
            and (select public.is_authorized_manager())
          )
          or exists (
            select 1
            from public.client_members as member
            where member.client_id = conversation.client_id
              and member.user_id = (select auth.uid())
          )
        )
    )
  )
  with check (
    exists (
      select 1
      from public.conversations as conversation
      where conversation.id = client_messages.conversation_id
        and (
          (
            conversation.manager_id = (select auth.uid())
            and (select public.is_authorized_manager())
          )
          or exists (
            select 1
            from public.client_members as member
            where member.client_id = conversation.client_id
              and member.user_id = (select auth.uid())
          )
        )
    )
  );

drop policy if exists "Managers edit their own client messages" on public.client_messages;
create policy "Managers edit their own client messages"
  on public.client_messages
  for update
  to authenticated
  using (
    sender_id = (select auth.uid())
    and sender_type = 'manager'
    and exists (
      select 1
      from public.conversations as conversation
      where conversation.id = client_messages.conversation_id
        and conversation.manager_id = (select auth.uid())
        and (select public.is_authorized_manager())
    )
  )
  with check (
    sender_id = (select auth.uid())
    and sender_type = 'manager'
    and exists (
      select 1
      from public.conversations as conversation
      where conversation.id = client_messages.conversation_id
        and conversation.manager_id = (select auth.uid())
        and (select public.is_authorized_manager())
    )
  );

drop policy if exists "Managers delete their own client messages" on public.client_messages;
create policy "Managers delete their own client messages"
  on public.client_messages
  for delete
  to authenticated
  using (
    sender_id = (select auth.uid())
    and sender_type = 'manager'
    and exists (
      select 1
      from public.conversations as conversation
      where conversation.id = client_messages.conversation_id
        and conversation.manager_id = (select auth.uid())
        and (select public.is_authorized_manager())
    )
  );

create or replace function public.mark_conversation_messages_read(p_conversation_id uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  conversation_record record;
  updated_count integer;
begin
  select *
  into conversation_record
  from public.conversations
  where id = p_conversation_id;

  if conversation_record.id is null then
    raise exception 'Conversation not found';
  end if;

  if conversation_record.manager_id = (select auth.uid()) then
    if not (select public.is_authorized_manager()) then
      raise exception 'Not authorized to read this conversation';
    end if;
    update public.client_messages
    set manager_read_at = coalesce(manager_read_at, now()),
        is_read = case when sender_type = 'client' then true else is_read end
    where conversation_id = conversation_record.id
      and sender_type = 'client'
      and manager_read_at is null;
  elsif exists (
    select 1
    from public.client_members as member
    where member.client_id = conversation_record.client_id
      and member.user_id = (select auth.uid())
  ) then
    update public.client_messages
    set client_read_at = coalesce(client_read_at, now()),
        is_read = case when sender_type = 'manager' then true else is_read end
    where conversation_id = conversation_record.id
      and sender_type = 'manager'
      and client_read_at is null;
  else
    raise exception 'Not authorized to read this conversation';
  end if;

  get diagnostics updated_count = row_count;
  return updated_count;
end;
$$;

revoke all on function public.mark_conversation_messages_read(uuid) from public, anon;
grant execute on function public.mark_conversation_messages_read(uuid) to authenticated;

create or replace function public.claim_client_memberships()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  linked_count integer;
  existing_manager_id uuid;
  matching_manager_id uuid;
  target_manager_id uuid;
  matching_manager_count integer;
  existing_manager_count integer;
begin
  if auth.uid() is null then
    raise exception 'Sign in before linking a client account.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended((select auth.uid())::text, 0)
  );

  if not exists (
    select 1
    from auth.users as auth_user
    where auth_user.id = (select auth.uid())
      and auth_user.email_confirmed_at is not null
  ) then
    raise exception 'Confirm your email before linking a client account.';
  end if;

  select count(distinct existing_client.manager_id), min(existing_client.manager_id::text)::uuid
  into matching_manager_count, matching_manager_id
  from public.clients as existing_client
  join auth.users as auth_user
    on auth_user.id = (select auth.uid())
   and lower(auth_user.email) = lower(existing_client.email);

  if matching_manager_count > 1 then
    raise exception 'This email is assigned to clients in multiple manager workspaces';
  end if;

  select count(distinct existing_client.manager_id), min(existing_client.manager_id::text)::uuid
  into existing_manager_count, existing_manager_id
  from public.client_members as existing_member
  join public.clients as existing_client on existing_client.id = existing_member.client_id
  where existing_member.user_id = (select auth.uid());

  if existing_manager_count > 1 then
    raise exception 'Client account is already associated with multiple managers';
  end if;

  if existing_manager_id is not null
    and matching_manager_id is not null
    and existing_manager_id <> matching_manager_id then
    raise exception 'Client account is already associated with another manager';
  end if;

  target_manager_id := coalesce(existing_manager_id, matching_manager_id);

  insert into public.client_members (client_id, user_id)
  select client.id, (select auth.uid())
  from public.clients as client
  join auth.users as auth_user
    on auth_user.id = (select auth.uid())
   and lower(auth_user.email) = lower(client.email)
  where client.manager_id = target_manager_id
  order by client.created_at, client.id
  on conflict (client_id, user_id) do nothing;

  get diagnostics linked_count = row_count;
  return linked_count;
end;
$$;

revoke all on function public.claim_client_memberships() from public, anon;
grant execute on function public.claim_client_memberships() to authenticated;

do $$
begin
  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'conversations'
  ) then
    alter publication supabase_realtime add table public.conversations;
  end if;

  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'client_messages'
  ) then
    alter publication supabase_realtime add table public.client_messages;
  end if;
end;
$$;

notify pgrst, 'reload schema';

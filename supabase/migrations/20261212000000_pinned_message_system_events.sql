do $$
declare
  client_id_type text;
begin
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
    'create table if not exists public.conversation_system_events (
      id uuid primary key default gen_random_uuid(),
      conversation_id uuid not null references public.conversations(id) on delete cascade,
      client_id %s not null references public.clients(id) on delete cascade,
      message_id uuid not null references public.client_messages(id) on delete cascade,
      event_type text not null check (event_type in (''message_pinned'', ''message_unpinned'')),
      actor_id uuid not null references auth.users(id) on delete cascade,
      actor_role text not null check (actor_role in (''manager'', ''client'')),
      actor_name text not null,
      created_at timestamptz not null default now()
    )',
    client_id_type
  );
end;
$$;

create index if not exists conversation_system_events_timeline_idx
  on public.conversation_system_events (conversation_id, created_at, id);

alter table public.conversation_system_events enable row level security;
revoke all on public.conversation_system_events from public, anon, authenticated;
grant select on public.conversation_system_events to authenticated;
grant all on public.conversation_system_events to service_role;

drop policy if exists "Conversation participants read pin events" on public.conversation_system_events;
create policy "Conversation participants read pin events"
  on public.conversation_system_events
  for select
  to authenticated
  using (
    exists (
      select 1
      from public.conversations as conversation
      where conversation.id = conversation_system_events.conversation_id
        and conversation.manager_id = (select auth.uid())
        and (select public.is_authorized_manager())
    )
    or exists (
      select 1
      from public.client_members as member
      where member.client_id = conversation_system_events.client_id
        and member.user_id = (select auth.uid())
    )
  );

create or replace function public.record_client_message_pin_event()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  event_actor_id uuid;
  event_actor_role text;
  event_actor_name text;
  event_record_id uuid;
begin
  if new.pinned_at is not distinct from old.pinned_at then
    return new;
  end if;

  if old.pinned_at is not null
    and new.pinned_at is null
    and coalesce(current_setting('app.pin_event_suppress_unpin', true), '') = 'true'
  then
    return new;
  end if;

  event_actor_id := auth.uid();
  if event_actor_id is null then
    event_actor_id := nullif(current_setting('app.pin_event_actor_id', true), '')::uuid;
  end if;
  if event_actor_id is null then
    return new;
  end if;

  select case
      when conversation.manager_id = event_actor_id then 'manager'
      when exists (
        select 1
        from public.client_members as member
        where member.client_id = new.client_id
          and member.user_id = event_actor_id
      ) then 'client'
      else null
    end
    into event_actor_role
    from public.conversations as conversation
   where conversation.id = new.conversation_id;

  if event_actor_role is null then
    return new;
  end if;

  if auth.uid() is null then
    event_actor_name := nullif(btrim(current_setting('app.pin_event_actor_name', true)), '');
  end if;

  if event_actor_name is null then
    select case
        when event_actor_role = 'manager' then coalesce(
          nullif(btrim(manager.name), ''),
          nullif(btrim(auth_user.raw_user_meta_data ->> 'full_name'), ''),
          nullif(btrim(auth_user.raw_user_meta_data ->> 'name'), ''),
          nullif(split_part(coalesce(auth_user.email, ''), '@', 1), '')
        )
        else coalesce(
          nullif(btrim(client.name), ''),
          nullif(btrim(auth_user.raw_user_meta_data ->> 'full_name'), ''),
          nullif(btrim(auth_user.raw_user_meta_data ->> 'name'), ''),
          nullif(split_part(coalesce(auth_user.email, ''), '@', 1), '')
        )
      end
      into event_actor_name
      from auth.users as auth_user
      left join public.managers as manager on manager.user_id = auth_user.id
      left join public.clients as client
        on client.id = new.client_id
       and event_actor_role = 'client'
     where auth_user.id = event_actor_id;
  end if;

  event_actor_name := coalesce(nullif(btrim(event_actor_name), ''), 'A participant');

  insert into public.conversation_system_events (
    conversation_id,
    client_id,
    message_id,
    event_type,
    actor_id,
    actor_role,
    actor_name,
    created_at
  )
  values (
    new.conversation_id,
    new.client_id,
    new.id,
    case when new.pinned_at is null then 'message_unpinned' else 'message_pinned' end,
    event_actor_id,
    event_actor_role,
    event_actor_name,
    pg_catalog.clock_timestamp()
  )
  returning id into event_record_id;

  perform set_config('app.pin_event_id', event_record_id::text, true);
  return new;
end;
$$;

revoke all on function public.record_client_message_pin_event() from public, anon, authenticated;
drop trigger if exists client_messages_record_pin_event on public.client_messages;
create trigger client_messages_record_pin_event
  after update of pinned_at on public.client_messages
  for each row execute function public.record_client_message_pin_event();

create or replace function public.set_client_message_pinned_with_event(
  p_conversation_id uuid,
  p_message_id uuid,
  p_pinned boolean,
  p_replace_oldest boolean,
  p_actor_id uuid,
  p_actor_name text
)
returns table(
  message_id uuid,
  pinned_at timestamptz,
  replaced_message_id uuid,
  system_event jsonb
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_pinned_at timestamptz;
  pinned_count bigint;
  oldest_pin_id uuid;
  event_record_id uuid;
  event_record jsonb;
begin
  if p_actor_id is null
    or not exists (
      select 1
      from public.conversations as conversation
      where conversation.id = p_conversation_id
        and conversation.manager_id = p_actor_id
    )
  then
    raise exception using
      errcode = '42501',
      message = 'The actor does not own this conversation.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_conversation_id::text, 0)
  );

  select message.pinned_at
    into current_pinned_at
    from public.client_messages as message
   where message.id = p_message_id
     and message.conversation_id = p_conversation_id
   for update;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'The message does not belong to this conversation.';
  end if;

  perform set_config('app.pin_event_actor_id', p_actor_id::text, true);
  perform set_config('app.pin_event_actor_name', coalesce(nullif(btrim(p_actor_name), ''), 'A participant'), true);
  perform set_config('app.pin_event_id', '', true);
  perform set_config('app.pin_event_suppress_unpin', '', true);

  if (p_pinned and current_pinned_at is not null)
    or (not p_pinned and current_pinned_at is null)
  then
    return query select p_message_id, current_pinned_at, null::uuid, null::jsonb;
    return;
  end if;

  if p_pinned then
    select count(*)
      into pinned_count
      from public.client_messages as message
     where message.conversation_id = p_conversation_id
       and message.pinned_at is not null;

    if pinned_count > 3 then
      raise exception using
        errcode = '23514',
        message = 'This conversation already has more than 3 pinned messages.';
    end if;

    if pinned_count = 3 then
      if not p_replace_oldest then
        raise exception using
          errcode = '23514',
          message = 'A conversation can have at most 3 pinned messages.';
      end if;

      select message.id
        into oldest_pin_id
        from public.client_messages as message
       where message.conversation_id = p_conversation_id
         and message.pinned_at is not null
       order by message.pinned_at asc, message.id asc
       limit 1
       for update;

      perform set_config('app.pin_event_suppress_unpin', 'true', true);
      update public.client_messages
         set pinned_at = null
       where id = oldest_pin_id
         and conversation_id = p_conversation_id;
      perform set_config('app.pin_event_suppress_unpin', '', true);
    end if;

    update public.client_messages
       set pinned_at = pg_catalog.clock_timestamp()
     where id = p_message_id
       and conversation_id = p_conversation_id
    returning client_messages.pinned_at into current_pinned_at;
  else
    update public.client_messages
       set pinned_at = null
     where id = p_message_id
       and conversation_id = p_conversation_id;
    current_pinned_at := null;
  end if;

  event_record_id := nullif(current_setting('app.pin_event_id', true), '')::uuid;
  if event_record_id is not null then
    select pg_catalog.jsonb_build_object(
      'id', event.id,
      'conversation_id', event.conversation_id,
      'client_id', event.client_id,
      'message_id', event.message_id,
      'event_type', event.event_type,
      'actor_id', event.actor_id,
      'actor_role', event.actor_role,
      'actor_name', event.actor_name,
      'created_at', event.created_at
    )
      into event_record
      from public.conversation_system_events as event
     where event.id = event_record_id;
  end if;

  return query select p_message_id, current_pinned_at, oldest_pin_id, event_record;
end;
$$;

revoke all on function public.set_client_message_pinned_with_event(uuid, uuid, boolean, boolean, uuid, text)
  from public, anon, authenticated;
grant execute on function public.set_client_message_pinned_with_event(uuid, uuid, boolean, boolean, uuid, text)
  to service_role;

do $$
begin
  if exists (
    select 1
    from pg_publication
    where pubname = 'supabase_realtime'
  ) and not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'conversation_system_events'
  ) then
    alter publication supabase_realtime add table public.conversation_system_events;
  end if;
end;
$$;

notify pgrst, 'reload schema';

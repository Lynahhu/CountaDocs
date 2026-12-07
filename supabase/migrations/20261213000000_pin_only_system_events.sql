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

  if new.pinned_at is null then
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
    'message_pinned',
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

notify pgrst, 'reload schema';

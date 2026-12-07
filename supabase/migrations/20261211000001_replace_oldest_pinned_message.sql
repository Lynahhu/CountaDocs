create or replace function public.replace_oldest_client_message_pin(
  p_conversation_id uuid,
  p_message_id uuid
)
returns table(replaced_message_id uuid, pinned_at timestamptz)
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_pinned_at timestamptz;
  pinned_count bigint;
  oldest_pin_id uuid;
begin
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_conversation_id::text, 0)
  );

  select message.pinned_at
    into current_pinned_at
    from public.client_messages message
   where message.id = p_message_id
     and message.conversation_id = p_conversation_id
   for update;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'The message does not belong to this conversation.';
  end if;

  if current_pinned_at is not null then
    return query select null::uuid, current_pinned_at;
    return;
  end if;

  select count(*)
    into pinned_count
    from public.client_messages message
   where message.conversation_id = p_conversation_id
     and message.pinned_at is not null;

  if pinned_count > 3 then
    raise exception using
      errcode = '23514',
      message = 'This conversation already has more than 3 pinned messages.';
  end if;

  if pinned_count = 3 then
    select message.id
      into oldest_pin_id
      from public.client_messages message
     where message.conversation_id = p_conversation_id
       and message.pinned_at is not null
     order by message.pinned_at asc, message.id asc
     limit 1
     for update;

    update public.client_messages
       set pinned_at = null
     where id = oldest_pin_id
       and conversation_id = p_conversation_id;
  end if;

  update public.client_messages
     set pinned_at = pg_catalog.clock_timestamp()
   where id = p_message_id
     and conversation_id = p_conversation_id
  returning client_messages.pinned_at into current_pinned_at;

  return query select oldest_pin_id, current_pinned_at;
end;
$$;

revoke all on function public.replace_oldest_client_message_pin(uuid, uuid) from public, anon, authenticated;
grant execute on function public.replace_oldest_client_message_pin(uuid, uuid) to service_role;

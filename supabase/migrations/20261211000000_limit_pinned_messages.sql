create or replace function public.enforce_conversation_pin_limit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  existing_pin_count integer;
begin
  if new.pinned_at is null then
    return new;
  end if;

  if tg_op = 'UPDATE' then
    if new.pinned_at is not distinct from old.pinned_at
      and new.conversation_id is not distinct from old.conversation_id then
      return new;
    end if;
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(new.conversation_id::text, 0)
  );

  select count(*)
    into existing_pin_count
    from public.client_messages pinned_message
   where pinned_message.conversation_id = new.conversation_id
     and pinned_message.pinned_at is not null
     and pinned_message.id <> new.id;

  if existing_pin_count >= 3 then
    raise exception using
      errcode = '23514',
      message = 'A conversation can have at most 3 pinned messages.';
  end if;

  return new;
end;
$$;

revoke all on function public.enforce_conversation_pin_limit() from public, anon, authenticated;

drop trigger if exists client_messages_enforce_pin_limit on public.client_messages;
create trigger client_messages_enforce_pin_limit
  before insert or update of pinned_at, conversation_id
  on public.client_messages
  for each row
  execute function public.enforce_conversation_pin_limit();

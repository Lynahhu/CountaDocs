alter table public.workspace_messages
  add column if not exists pinned_at timestamptz;

create or replace function public.toggle_workspace_message_pin(p_message_id uuid, p_pinned boolean, p_replace_oldest boolean default false)
returns timestamptz
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_manager_id uuid;
  v_pinned_at timestamptz;
  v_pinned_count integer;
  v_oldest_message_id uuid;
begin
  select message.manager_id
    into v_manager_id
  from public.workspace_messages as message
  where message.id = p_message_id;

  if v_manager_id is null or not public.is_workspace_member(v_manager_id) then
    raise exception 'not authorized';
  end if;

  if p_pinned then
    select count(*) into v_pinned_count
    from public.workspace_messages
    where manager_id = v_manager_id
      and pinned_at is not null;

    if v_pinned_count >= 3 and not exists (
      select 1 from public.workspace_messages
      where id = p_message_id and pinned_at is not null
    ) then
      if not p_replace_oldest then
        raise exception 'PIN_LIMIT_REACHED';
      end if;
      select id into v_oldest_message_id
      from public.workspace_messages
      where manager_id = v_manager_id and pinned_at is not null
      order by pinned_at asc, created_at asc
      limit 1;
      update public.workspace_messages set pinned_at = null where id = v_oldest_message_id;
    end if;
  end if;

  update public.workspace_messages
  set pinned_at = case when p_pinned then coalesce(pinned_at, pg_catalog.clock_timestamp()) else null end
  where id = p_message_id
  returning pinned_at into v_pinned_at;

  return v_pinned_at;
end;
$$;

revoke all on function public.toggle_workspace_message_pin(uuid, boolean, boolean) from public, anon;
grant execute on function public.toggle_workspace_message_pin(uuid, boolean, boolean) to authenticated, service_role;
drop function if exists public.toggle_workspace_message_pin(uuid, boolean);

notify pgrst, 'reload schema';

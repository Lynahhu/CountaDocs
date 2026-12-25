alter table public.workspace_messages
  add column if not exists pinned_at timestamptz;

create or replace function public.toggle_workspace_message_pin(p_message_id uuid, p_pinned boolean)
returns timestamptz
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_manager_id uuid;
  v_pinned_at timestamptz;
begin
  select message.manager_id
    into v_manager_id
  from public.workspace_messages as message
  where message.id = p_message_id;

  if v_manager_id is null or not public.is_workspace_member(v_manager_id) then
    raise exception 'not authorized';
  end if;

  update public.workspace_messages
  set pinned_at = case when p_pinned then coalesce(pinned_at, pg_catalog.clock_timestamp()) else null end
  where id = p_message_id
  returning pinned_at into v_pinned_at;

  return v_pinned_at;
end;
$$;

revoke all on function public.toggle_workspace_message_pin(uuid, boolean) from public, anon;
grant execute on function public.toggle_workspace_message_pin(uuid, boolean) to authenticated, service_role;

notify pgrst, 'reload schema';

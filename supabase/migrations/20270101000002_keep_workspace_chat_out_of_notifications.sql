create or replace function public.create_workspace_message_side_effects()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.workspace_message_reads (message_id, user_id)
  values (new.id, new.sender_id)
  on conflict (message_id, user_id) do nothing;

  update public.workspace_conversations
  set updated_at = new.created_at
  where id = new.conversation_id;

  return new;
end;
$$;

revoke all on function public.create_workspace_message_side_effects() from public, anon, authenticated;

delete from public.workspace_notifications
where type = 'message';

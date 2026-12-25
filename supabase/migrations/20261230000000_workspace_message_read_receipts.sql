-- Workspace message read receipts are already stored in
-- workspace_message_reads.read_at. Allow participants in the same workspace
-- to receive receipt changes so senders can update blue-check state live.

alter table public.workspace_message_reads replica identity full;

drop policy if exists "Workspace members read team message receipts" on public.workspace_message_reads;
create policy "Workspace members read team message receipts"
  on public.workspace_message_reads
  for select
  to authenticated
  using (
    exists (
      select 1
      from public.workspace_messages as message
      where message.id = workspace_message_reads.message_id
        and (select public.is_workspace_member(message.manager_id))
    )
  );

drop policy if exists "Workspace members insert own message receipts" on public.workspace_message_reads;
create policy "Workspace members insert own message receipts"
  on public.workspace_message_reads
  for insert
  to authenticated
  with check (
    user_id = (select auth.uid())
    and exists (
      select 1
      from public.workspace_messages as message
      where message.id = workspace_message_reads.message_id
        and (select public.is_workspace_member(message.manager_id))
    )
  );

drop policy if exists "Workspace members update own message receipts" on public.workspace_message_reads;
create policy "Workspace members update own message receipts"
  on public.workspace_message_reads
  for update
  to authenticated
  using (
    user_id = (select auth.uid())
    and exists (
      select 1
      from public.workspace_messages as message
      where message.id = workspace_message_reads.message_id
        and (select public.is_workspace_member(message.manager_id))
    )
  )
  with check (
    user_id = (select auth.uid())
    and exists (
      select 1
      from public.workspace_messages as message
      where message.id = workspace_message_reads.message_id
        and (select public.is_workspace_member(message.manager_id))
    )
  );

grant select, insert, update on public.workspace_message_reads to authenticated;

do $$
begin
  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'workspace_message_reads'
  ) then
    alter publication supabase_realtime add table public.workspace_message_reads;
  end if;
end;
$$;

notify pgrst, 'reload schema';

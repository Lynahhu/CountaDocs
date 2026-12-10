create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  full_name text not null default '',
  role text not null check (role in ('manager', 'accountant')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

insert into public.profiles (id, full_name, role)
select manager.user_id, manager.name, 'manager'
from public.managers as manager
on conflict (id) do nothing;

alter table public.profiles enable row level security;
revoke all on public.profiles from public, anon, authenticated;
grant all on public.profiles to service_role;

create table if not exists public.workspace_members (
  manager_id uuid not null references public.managers(user_id) on delete cascade,
  user_id uuid not null unique references auth.users(id) on delete cascade,
  role text not null default 'accountant' check (role = 'accountant'),
  joined_at timestamptz not null default now(),
  primary key (manager_id, user_id)
);

create index if not exists workspace_members_manager_joined_idx
  on public.workspace_members (manager_id, joined_at);

alter table public.workspace_members enable row level security;
revoke all on public.workspace_members from public, anon, authenticated;
grant select on public.workspace_members to authenticated;
grant all on public.workspace_members to service_role;

drop policy if exists "Workspace members view own membership" on public.workspace_members;
create policy "Workspace members view own membership"
  on public.workspace_members
  for select
  to authenticated
  using (
    user_id = (select auth.uid())
    or (
      manager_id = (select auth.uid())
      and (select public.is_authorized_manager())
    )
  );

create table if not exists public.manager_accountant_invitations (
  id uuid primary key default gen_random_uuid(),
  manager_id uuid not null references public.managers(user_id) on delete cascade,
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz not null,
  max_uses integer not null default 10 check (max_uses > 0),
  uses_count integer not null default 0 check (uses_count >= 0 and uses_count <= max_uses),
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists manager_accountant_invitations_manager_created_idx
  on public.manager_accountant_invitations (manager_id, created_at desc);

alter table public.manager_accountant_invitations enable row level security;
revoke all on public.manager_accountant_invitations from public, anon, authenticated;
grant all on public.manager_accountant_invitations to service_role;

create or replace function public.register_manager_account(
  p_user_id uuid,
  p_email text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  account_email text;
  verified_at timestamptz;
  account_name text;
  account_role text;
begin
  if p_user_id is null then
    raise exception 'A verified user account is required';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_user_id::text, 0)
  );

  select lower(auth_user.email), auth_user.email_confirmed_at,
    coalesce(
      nullif(btrim(auth_user.raw_user_meta_data ->> 'full_name'), ''),
      nullif(btrim(auth_user.raw_user_meta_data ->> 'name'), ''),
      ''
    )
  into account_email, verified_at, account_name
  from auth.users as auth_user
  where auth_user.id = p_user_id;

  if account_email is null
    or verified_at is null
    or account_email <> lower(btrim(p_email)) then
    raise exception 'A verified matching email account is required';
  end if;

  if exists (
    select 1 from public.workspace_members as member
    where member.user_id = p_user_id
  ) then
    raise exception 'Accountants cannot create manager workspaces';
  end if;

  select profile.role into account_role
  from public.profiles as profile
  where profile.id = p_user_id;
  if account_role = 'accountant' then
    raise exception 'Accountants cannot create manager workspaces';
  end if;

  insert into public.manager_email_allowlist (email)
  values (account_email)
  on conflict (email) do nothing;

  insert into public.profiles (id, full_name, role)
  values (p_user_id, account_name, 'manager')
  on conflict (id) do update
  set full_name = case
        when public.profiles.full_name = '' then excluded.full_name
        else public.profiles.full_name
      end,
      role = 'manager',
      updated_at = now();

  return true;
end;
$$;

revoke all on function public.register_manager_account(uuid, text) from public, anon, authenticated;
grant execute on function public.register_manager_account(uuid, text) to service_role;

create or replace function public.register_accountant_account(
  p_user_id uuid,
  p_email text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  account_email text;
  verified_at timestamptz;
  account_name text;
  account_role text;
begin
  if p_user_id is null then
    raise exception 'A verified user account is required';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_user_id::text, 0)
  );

  select lower(auth_user.email), auth_user.email_confirmed_at,
    coalesce(
      nullif(btrim(auth_user.raw_user_meta_data ->> 'full_name'), ''),
      nullif(btrim(auth_user.raw_user_meta_data ->> 'name'), ''),
      ''
    )
  into account_email, verified_at, account_name
  from auth.users as auth_user
  where auth_user.id = p_user_id;

  if account_email is null
    or verified_at is null
    or account_email <> lower(btrim(p_email)) then
    raise exception 'A verified matching email account is required';
  end if;

  if exists (
    select 1 from public.managers as manager
    where manager.user_id = p_user_id
  ) or exists (
    select 1 from public.manager_email_allowlist as allowlist
    where allowlist.email = account_email
  ) then
    raise exception 'Manager accounts cannot register as accountants';
  end if;

  select profile.role into account_role
  from public.profiles as profile
  where profile.id = p_user_id;
  if account_role is not null and account_role <> 'accountant' then
    raise exception 'This account is already registered as a manager';
  end if;

  insert into public.profiles (id, full_name, role)
  values (p_user_id, account_name, 'accountant')
  on conflict (id) do update
  set role = 'accountant',
      updated_at = now();

  return true;
end;
$$;

revoke all on function public.register_accountant_account(uuid, text) from public, anon, authenticated;
grant execute on function public.register_accountant_account(uuid, text) to service_role;

create or replace function public.is_workspace_member(p_manager_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select (select auth.uid()) is not null
    and (
      (
        p_manager_id = (select auth.uid())
        and (select public.is_authorized_manager())
      )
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

create table if not exists public.workspace_conversations (
  id uuid primary key default gen_random_uuid(),
  manager_id uuid not null unique references public.managers(user_id) on delete cascade,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

insert into public.workspace_conversations (manager_id)
select user_id from public.managers
on conflict (manager_id) do nothing;

create or replace function public.ensure_workspace_conversation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.workspace_conversations (manager_id)
  values (new.user_id)
  on conflict (manager_id) do nothing;
  return new;
end;
$$;

revoke all on function public.ensure_workspace_conversation() from public, anon, authenticated;
drop trigger if exists managers_ensure_workspace_conversation on public.managers;
create trigger managers_ensure_workspace_conversation
  after insert on public.managers
  for each row execute function public.ensure_workspace_conversation();

alter table public.workspace_conversations enable row level security;
revoke all on public.workspace_conversations from public, anon, authenticated;
grant select on public.workspace_conversations to authenticated;
grant all on public.workspace_conversations to service_role;

drop policy if exists "Workspace members view team conversation" on public.workspace_conversations;
create policy "Workspace members view team conversation"
  on public.workspace_conversations
  for select
  to authenticated
  using ((select public.is_workspace_member(manager_id)));

create table if not exists public.workspace_messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.workspace_conversations(id) on delete cascade,
  manager_id uuid not null references public.managers(user_id) on delete cascade,
  sender_id uuid not null references auth.users(id) on delete cascade,
  sender_role text not null check (sender_role in ('manager', 'accountant')),
  content text not null check (char_length(btrim(content)) between 1 and 4000),
  created_at timestamptz not null default now()
);

create index if not exists workspace_messages_conversation_created_idx
  on public.workspace_messages (conversation_id, created_at);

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
    new.sender_role = 'manager';
  elsif exists (
    select 1 from public.workspace_members as member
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
drop trigger if exists workspace_messages_validate_sender on public.workspace_messages;
create trigger workspace_messages_validate_sender
  before insert on public.workspace_messages
  for each row execute function public.validate_workspace_message_sender();

create table if not exists public.workspace_message_reads (
  message_id uuid not null references public.workspace_messages(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  read_at timestamptz not null default now(),
  primary key (message_id, user_id)
);

create index if not exists workspace_message_reads_user_idx
  on public.workspace_message_reads (user_id, read_at desc);

create table if not exists public.workspace_notifications (
  id uuid primary key default gen_random_uuid(),
  manager_id uuid not null references public.managers(user_id) on delete cascade,
  recipient_id uuid not null references auth.users(id) on delete cascade,
  sender_id uuid not null references auth.users(id) on delete cascade,
  type text not null check (type in ('message', 'nudge', 'file')),
  title text not null,
  message text not null,
  related_message_id uuid references public.workspace_messages(id) on delete cascade,
  related_file_id uuid,
  is_read boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists workspace_notifications_recipient_created_idx
  on public.workspace_notifications (recipient_id, created_at desc);

create or replace function public.create_workspace_message_side_effects()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  sender_name text;
begin
  insert into public.workspace_message_reads (message_id, user_id)
  values (new.id, new.sender_id)
  on conflict (message_id, user_id) do nothing;

  update public.workspace_conversations
  set updated_at = new.created_at
  where id = new.conversation_id;

  select nullif(btrim(profile.full_name), '')
    into sender_name
  from public.profiles as profile
  where profile.id = new.sender_id;
  sender_name := coalesce(sender_name, 'A workspace member');

  insert into public.workspace_notifications (
    manager_id, recipient_id, sender_id, type, title, message, related_message_id
  )
  select new.manager_id, participant.user_id, new.sender_id, 'message',
    'New workspace message',
    sender_name || ' sent a message: ' || left(new.content, 180),
    new.id
  from (
    select new.manager_id as user_id
    union
    select member.user_id
    from public.workspace_members as member
    where member.manager_id = new.manager_id
  ) as participant
  where participant.user_id <> new.sender_id;

  return new;
end;
$$;

revoke all on function public.create_workspace_message_side_effects() from public, anon, authenticated;
drop trigger if exists workspace_messages_create_side_effects on public.workspace_messages;
create trigger workspace_messages_create_side_effects
  after insert on public.workspace_messages
  for each row execute function public.create_workspace_message_side_effects();

create table if not exists public.workspace_files (
  id uuid primary key default gen_random_uuid(),
  manager_id uuid not null references public.managers(user_id) on delete cascade,
  uploaded_by uuid not null references auth.users(id) on delete cascade,
  storage_path text not null unique,
  file_name text not null,
  mime_type text not null,
  size_bytes bigint not null check (size_bytes > 0 and size_bytes <= 20971520),
  created_at timestamptz not null default now()
);

create index if not exists workspace_files_manager_created_idx
  on public.workspace_files (manager_id, created_at desc);

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'workspace_notifications_related_file_id_fkey'
      and conrelid = 'public.workspace_notifications'::regclass
  ) then
    alter table public.workspace_notifications
      add constraint workspace_notifications_related_file_id_fkey
      foreign key (related_file_id) references public.workspace_files(id) on delete cascade;
  end if;
end;
$$;

create or replace function public.notify_workspace_of_file_upload()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  uploader_name text;
begin
  if new.uploaded_by = new.manager_id then
    return new;
  end if;

  select nullif(btrim(profile.full_name), '')
    into uploader_name
  from public.profiles as profile
  where profile.id = new.uploaded_by;

  insert into public.workspace_notifications (
    manager_id, recipient_id, sender_id, type, title, message, related_file_id
  )
  values (
    new.manager_id, new.manager_id, new.uploaded_by, 'file',
    'Workspace document uploaded',
    coalesce(uploader_name, 'An accountant') || ' uploaded ' || new.file_name,
    new.id
  );
  return new;
end;
$$;

revoke all on function public.notify_workspace_of_file_upload() from public, anon, authenticated;
drop trigger if exists workspace_files_notify_manager on public.workspace_files;
create trigger workspace_files_notify_manager
  after insert on public.workspace_files
  for each row execute function public.notify_workspace_of_file_upload();

alter table public.workspace_messages enable row level security;
alter table public.workspace_message_reads enable row level security;
alter table public.workspace_notifications enable row level security;
alter table public.workspace_files enable row level security;

revoke all on public.workspace_messages, public.workspace_message_reads,
  public.workspace_notifications, public.workspace_files from public, anon, authenticated;
grant select, insert on public.workspace_messages to authenticated;
grant select, insert on public.workspace_message_reads to authenticated;
grant select on public.workspace_notifications, public.workspace_files to authenticated;
grant all on public.workspace_messages, public.workspace_message_reads,
  public.workspace_notifications, public.workspace_files to service_role;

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

drop policy if exists "Workspace members read their own message receipts" on public.workspace_message_reads;
create policy "Workspace members read their own message receipts"
  on public.workspace_message_reads
  for select
  to authenticated
  using (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.workspace_messages as message
      where message.id = workspace_message_reads.message_id
        and (select public.is_workspace_member(message.manager_id))
    )
  );

drop policy if exists "Workspace members record their own message receipts" on public.workspace_message_reads;
create policy "Workspace members record their own message receipts"
  on public.workspace_message_reads
  for insert
  to authenticated
  with check (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.workspace_messages as message
      where message.id = workspace_message_reads.message_id
        and (select public.is_workspace_member(message.manager_id))
    )
  );

drop policy if exists "Users read their own workspace notifications" on public.workspace_notifications;
create policy "Users read their own workspace notifications"
  on public.workspace_notifications
  for select
  to authenticated
  using (recipient_id = (select auth.uid()));

drop policy if exists "Users update read state on their own notifications" on public.workspace_notifications;
create policy "Users update read state on their own notifications"
  on public.workspace_notifications
  for update
  to authenticated
  using (recipient_id = (select auth.uid()))
  with check (recipient_id = (select auth.uid()));

drop policy if exists "Workspace members read shared files" on public.workspace_files;
create policy "Workspace members read shared files"
  on public.workspace_files
  for select
  to authenticated
  using ((select public.is_workspace_member(manager_id)));

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'accountant-workspace-files',
  'accountant-workspace-files',
  false,
  20971520,
  array[
    'application/pdf', 'image/jpeg', 'image/png', 'image/webp',
    'image/heic', 'text/csv', 'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ]
)
on conflict (id) do update
set public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "Workspace members upload team files" on storage.objects;
create policy "Workspace members upload team files"
  on storage.objects
  for insert
  to authenticated
  with check (
    bucket_id = 'accountant-workspace-files'
    and (select public.is_workspace_member(
      case
        when split_part(name, '/', 1) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          then split_part(name, '/', 1)::uuid
        else null
      end
    ))
  );

drop policy if exists "Workspace members read team files" on storage.objects;
create policy "Workspace members read team files"
  on storage.objects
  for select
  to authenticated
  using (
    bucket_id = 'accountant-workspace-files'
    and (select public.is_workspace_member(
      case
        when split_part(name, '/', 1) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          then split_part(name, '/', 1)::uuid
        else null
      end
    ))
  );

create or replace function public.redeem_manager_accountant_invitation(
  p_user_id uuid,
  p_token_hash text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  invitation public.manager_accountant_invitations%rowtype;
  existing_manager_id uuid;
  account_email text;
  email_confirmed_at timestamptz;
  account_role text;
begin
  if p_user_id is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'Invitation is invalid or expired';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_user_id::text, 0)
  );

  select lower(auth_user.email), auth_user.email_confirmed_at
    into account_email, email_confirmed_at
  from auth.users as auth_user
  where auth_user.id = p_user_id;

  if account_email is null or email_confirmed_at is null then
    raise exception 'Verify your email before joining a workspace';
  end if;

  select * into invitation
  from public.manager_accountant_invitations
  where token_hash = p_token_hash
  for update;

  if invitation.id is null then
    raise exception 'Invitation is invalid or expired';
  end if;

  select member.manager_id into existing_manager_id
  from public.workspace_members as member
  where member.user_id = p_user_id;

  if existing_manager_id is not null then
    if existing_manager_id = invitation.manager_id then
      return existing_manager_id;
    end if;
    raise exception 'This accountant account already belongs to another workspace';
  end if;

  if exists (
    select 1 from public.managers as manager
    where manager.user_id = p_user_id
  ) or exists (
    select 1 from public.manager_email_allowlist as allowlist
    where allowlist.email = account_email
  ) then
    raise exception 'Manager accounts cannot join as accountants';
  end if;

  select profile.role into account_role
  from public.profiles as profile
  where profile.id = p_user_id;
  if account_role is not null and account_role <> 'accountant' then
    raise exception 'This account is not eligible to join as an accountant';
  end if;

  if invitation.revoked_at is not null
    or invitation.expires_at <= now()
    or invitation.uses_count >= invitation.max_uses then
    raise exception 'Invitation is invalid, expired, or fully used';
  end if;

  insert into public.profiles (id, full_name, role)
  select p_user_id,
    coalesce(
      nullif(btrim(auth_user.raw_user_meta_data ->> 'full_name'), ''),
      nullif(btrim(auth_user.raw_user_meta_data ->> 'name'), ''),
      ''
    ),
    'accountant'
  from auth.users as auth_user
  where auth_user.id = p_user_id
  on conflict (id) do update
  set role = 'accountant',
      updated_at = now();

  insert into public.workspace_members (manager_id, user_id, role)
  values (invitation.manager_id, p_user_id, 'accountant');

  update public.manager_accountant_invitations
  set uses_count = uses_count + 1
  where id = invitation.id;

  return invitation.manager_id;
end;
$$;

revoke all on function public.redeem_manager_accountant_invitation(uuid, text) from public, anon, authenticated;
grant execute on function public.redeem_manager_accountant_invitation(uuid, text) to service_role;

do $$
declare
  table_name text;
begin
  foreach table_name in array array[
    'workspace_members',
    'workspace_conversations',
    'workspace_messages',
    'workspace_message_reads',
    'workspace_notifications',
    'workspace_files'
  ]
  loop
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

notify pgrst, 'reload schema';
